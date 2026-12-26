import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  classifyGraph,
  isTransientGraphFailure,
  marketplaceGraphPaused,
  noteGraphAnswer,
  bdCanCall,
  bdNoteCall,
  ytBlocked,
  ytNoteUnits,
  ytMarkQuotaSpent,
  ytUnitsLeft,
  youtubeQuotaRefusal,
  nextPacificMidnight,
  __resetGraphGovernorForTesting,
} from "../src/services/campaign/graph-governor";
import type { OauthGraphResult } from "../src/services/meta-oauth/oauth-graph";

// The shared brakes of the creator-marketplace jobs (typical views, post results).

const ok = (over: Partial<OauthGraphResult> = {}): OauthGraphResult => ({ ok: true, rateLimited: false, authInvalid: false, status: 200, usage: null, ...over });
const fail = (over: Partial<OauthGraphResult> = {}): OauthGraphResult => ({ ok: false, rateLimited: false, authInvalid: false, status: 400, usage: null, ...over });
const T0 = Date.UTC(2026, 11, 14, 6, 0, 0); // 14 Dec 2026, 06:00 UTC = 22:00 the day before in Los Angeles

beforeEach(() => __resetGraphGovernorForTesting());
afterEach(() => vi.unstubAllEnvs());

describe("classifyGraph", () => {
  it("tells the throttles apart and scopes them", () => {
    expect(classifyGraph(ok())).toBeNull();
    expect(classifyGraph(fail({ errorCode: 4, rateLimited: true }))).toBe("app_throttle");
    expect(classifyGraph(fail({ errorCode: 17, rateLimited: true }))).toBe("token_throttle");
    expect(classifyGraph(fail({ errorCode: 32 }))).toBe("account_throttle");
    expect(classifyGraph(fail({ errorCode: 613 }))).toBe("account_throttle");
    // Business-use-case throttles say "too many calls", not "rate limit".
    expect(classifyGraph(fail({ errorCode: 80002 }))).toBe("account_throttle");
    expect(classifyGraph(fail({ errorCode: 80001 }))).toBe("account_throttle");
    expect(classifyGraph(fail({ rateLimited: true, status: 429 }))).toBe("app_throttle");
  });

  it("knows the failures that are about the page or the token", () => {
    expect(classifyGraph(fail({ errorCode: 190, authInvalid: true }))).toBe("auth");
    expect(classifyGraph(fail({ errorCode: 190, errorSubcode: 492, authInvalid: true }))).toBe("permission");
    expect(classifyGraph(fail({ errorCode: 10 }))).toBe("permission");
    expect(classifyGraph(fail({ errorCode: 200 }))).toBe("permission");
    expect(classifyGraph(fail({ errorCode: 100 }))).toBe("not_found");
    expect(classifyGraph(fail({ status: 0, error: "aborted" }))).toBe("unreachable");
    expect(classifyGraph(fail({ status: 0, error: "call budget exhausted" }))).toBe("budget");
    expect(classifyGraph(fail({ errorCode: 368 }))).toBe("error");
  });

  it("reads Meta's 'retry later' answers (HTTP 5xx, codes 1 and 2) as a server hiccup, not a fact about the page", () => {
    expect(classifyGraph(fail({ errorCode: 2, status: 500, error: "An unexpected error has occurred. Please retry your request later." }))).toBe("server");
    expect(classifyGraph(fail({ errorCode: 1, error: "An unknown error occurred" }))).toBe("server");
    expect(classifyGraph(fail({ status: 502 }))).toBe("server"); // a gateway error with no JSON
    expect(classifyGraph(fail({ status: 503, errorCode: 2 }))).toBe("server");
    expect(isTransientGraphFailure("server")).toBe(true);
    // A permission refusal stays one, even with a 5xx status.
    expect(classifyGraph(fail({ status: 500, errorCode: 10 }))).toBe("permission");
  });

  it("marks only allowance and network failures as transient (never stamped on a page)", () => {
    for (const k of ["app_throttle", "token_throttle", "account_throttle", "budget", "unreachable", "server"] as const) expect(isTransientGraphFailure(k)).toBe(true);
    for (const k of ["auth", "permission", "not_found", "error", null] as const) expect(isTransientGraphFailure(k)).toBe(false);
  });
});

describe("app-wide pause", () => {
  it("pauses both jobs on an app limit or app usage at 75%, for at least 15 minutes", () => {
    noteGraphAnswer(ok({ usage: { source: "buc", callCountPct: 90, usagePct: 90, regainMinutes: null } }), T0);
    expect(marketplaceGraphPaused(T0)).toBe(false); // one account's usage is not the app's
    noteGraphAnswer(ok({ usage: { source: "app", callCountPct: 76, usagePct: 76, regainMinutes: null } }), T0);
    expect(marketplaceGraphPaused(T0 + 14 * 60_000)).toBe(true);
    expect(marketplaceGraphPaused(T0 + 16 * 60_000)).toBe(false);
    noteGraphAnswer(fail({ errorCode: 4, rateLimited: true, usage: { source: "app", callCountPct: 100, usagePct: 100, regainMinutes: 40 } }), T0);
    expect(marketplaceGraphPaused(T0 + 39 * 60_000)).toBe(true);
  });
});

describe("business discovery governor", () => {
  it("caps calls per hour and per day", () => {
    vi.stubEnv("MARKETPLACE_BD_HOURLY", "3");
    vi.stubEnv("MARKETPLACE_BD_DAILY", "5");
    for (let i = 0; i < 3; i++) {
      expect(bdCanCall(T0).ok).toBe(true);
      bdNoteCall(ok(), T0);
    }
    expect(bdCanCall(T0)).toEqual({ ok: false, reason: "hourly cap reached" });
    const later = T0 + 61 * 60_000;
    expect(bdCanCall(later).ok).toBe(true);
    bdNoteCall(ok(), later);
    bdNoteCall(ok(), later);
    expect(bdCanCall(later + 61 * 60_000)).toEqual({ ok: false, reason: "daily cap reached" });
    expect(bdCanCall(T0 + 25 * 3600_000).ok).toBe(true);
  });

  it("backs off for 30+ minutes at 50% usage or on a throttle", () => {
    bdNoteCall(ok({ usage: { source: "buc", callCountPct: 50, usagePct: 51, regainMinutes: null } }), T0);
    expect(bdCanCall(T0 + 29 * 60_000).ok).toBe(false);
    expect(bdCanCall(T0 + 31 * 60_000).ok).toBe(true);
    bdNoteCall(fail({ errorCode: 613 }), T0);
    expect(bdCanCall(T0 + 10 * 60_000).ok).toBe(false);
  });
});

describe("YouTube quota", () => {
  it("stops until the next Pacific midnight once Google says the quota is spent", () => {
    const midnight = nextPacificMidnight(T0);
    // 22:00 in LA → about 2 h 5 min ahead.
    expect(midnight - T0).toBe(2 * 3600_000 + 5 * 60_000);
    expect(ytBlocked(T0)).toBe(false);
    ytMarkQuotaSpent(T0);
    expect(ytBlocked(T0 + 3600_000)).toBe(true);
    expect(ytUnitsLeft(T0 + 3600_000)).toBe(0);
    expect(ytBlocked(midnight + 1)).toBe(false);
  });

  it("keeps the marketplace jobs under their own daily ceiling", () => {
    vi.stubEnv("MARKETPLACE_YT_DAILY_UNITS", "10");
    ytNoteUnits(7, T0);
    expect(ytUnitsLeft(T0)).toBe(3);
    ytNoteUnits(3, T0);
    expect(ytBlocked(T0)).toBe(true);
    // A new Pacific day starts fresh.
    expect(ytBlocked(T0 + 3 * 3600_000)).toBe(false);
  });

  it("reads a quota refusal from the body, whatever the status", () => {
    expect(youtubeQuotaRefusal({ error: { errors: [{ reason: "quotaExceeded" }] } })).toBe(true);
    expect(youtubeQuotaRefusal({ error: { errors: [{ reason: "dailyLimitExceeded" }] } })).toBe(true);
    expect(youtubeQuotaRefusal({ error: { errors: [{ reason: "keyInvalid" }] } })).toBe(false);
    expect(youtubeQuotaRefusal({ items: [] })).toBe(false);
    expect(youtubeQuotaRefusal(null)).toBe(false);
  });
});
