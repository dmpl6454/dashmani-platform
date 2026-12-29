/**
 * WhatsApp alert for channels with no post for 1 h 45 min (posting-alert.ts), driven through
 * the real posting-watch tick against the test DB. Meta (oauthGraphFetch) and WhatsApp
 * (wa.sendJson) are mocked; every instant is an explicit IST time.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { prisma } from "@dashmani/db";

vi.mock("../src/services/meta-oauth/oauth-graph", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/services/meta-oauth/oauth-graph")>();
  return { ...orig, oauthGraphFetch: vi.fn() };
});
vi.mock("../src/services/creator/creator-whatsapp.service", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/services/creator/creator-whatsapp.service")>();
  return { ...orig, wa: { ...orig.wa, sendJson: vi.fn() } };
});

import { oauthGraphFetch, type OauthGraphResult } from "../src/services/meta-oauth/oauth-graph";
import { wa } from "../src/services/creator/creator-whatsapp.service";
import { encryptToken } from "../src/utils/token-crypto";
import {
  invalidatePostingWatchCache,
  postingAlertsSettled,
  resetPostingWatchStateForTests,
  runPostingWatchTick,
} from "../src/services/meta-oauth/posting-watch.service";
import { alertId, isSundayIST, istClock, resetAlertPeopleForTests, whatsappTo } from "../src/services/meta-oauth/posting-alert";
import "./setup";

const mockedFetch = vi.mocked(oauthGraphFetch);
const mockedSend = vi.mocked(wa.sendJson);
const ist = (hhmm: string, day = "2026-10-05"): Date => new Date(`${day}T${hhmm}:00.000+05:30`);
const graphTime = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "+0000");
const FB_PATH = "1001/published_posts";

let lastPost: Date;
let failFeed = false;
const tick = async (at: Date) => {
  const r = await runPostingWatchTick({ now: at, skipConfigCheck: true });
  await postingAlertsSettled();
  return r;
};

function feed(): OauthGraphResult {
  if (failFeed) return { ok: false, rateLimited: false, authInvalid: false, status: 500, usage: null, error: "boom" };
  return {
    ok: true, rateLimited: false, authInvalid: false, status: 200, usage: null,
    data: { data: [{ id: "p1", created_time: graphTime(lastPost), permalink_url: "https://facebook.com/1001/posts/p1" }] },
  };
}

const EXTRA = ["POSTING_ALERT_SKIP_EMAILS", "POSTING_ALERT_SKIP_TEAMS", "POSTING_ALERT_WHATSAPP_EVERY_DAYS"];
const ENV = {
  POSTING_ALERT_ENABLED: "1",
  WHATSAPP_ENABLED: "1",
  WHATSAPP_PHONE_NUMBER_ID: "pn-1",
  WHATSAPP_ACCESS_TOKEN: "tok",
  WHATSAPP_APP_SECRET: "sec",
  WHATSAPP_VERIFY_TOKEN: "ver",
  WHATSAPP_POSTING_ALERT_TEMPLATE: "posting_work_alert",
};

describe("posting alert — pure helpers", () => {
  it("builds a WhatsApp number from Indian phone formats, refuses the rest", () => {
    expect(whatsappTo("98765 43210")).toBe("919876543210");
    expect(whatsappTo("+91 98765-43210")).toBe("919876543210");
    expect(whatsappTo("12345")).toBeNull();
    expect(whatsappTo(null)).toBeNull();
  });
  it("gives one stable id per person, channel and gap", () => {
    const a = alertId("u1", "c1", 1000);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(alertId("u1", "c1", 1000)).toBe(a);
    expect(alertId("u1", "c1", 2000)).not.toBe(a);
    expect(alertId("u2", "c1", 1000)).not.toBe(a);
  });
  it("knows an IST Sunday", () => {
    expect(isSundayIST(ist("00:10", "2026-10-04").getTime())).toBe(true); // Sun 00:10 IST = Sat in UTC
    expect(isSundayIST(ist("23:59", "2026-10-03").getTime())).toBe(false);
    expect(isSundayIST(ist("07:00", "2026-10-05").getTime())).toBe(false);
  });
  it("prints IST clock time", () => {
    expect(istClock(ist("14:05").getTime())).toBe("2:05 PM");
    expect(istClock(ist("07:00").getTime())).toBe("7:00 AM");
  });
});

describe("posting alert — through the posting-watch tick", () => {
  let asha: { id: string };
  let ravi: { id: string };
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const k of Object.keys(ENV)) { saved[k] = process.env[k]; process.env[k] = (ENV as any)[k]; }
    for (const k of EXTRA) { saved[k] = process.env[k]; delete process.env[k]; }
    resetPostingWatchStateForTests();
    resetAlertPeopleForTests();
    invalidatePostingWatchCache();
    failFeed = false;
    lastPost = ist("10:00");
    mockedFetch.mockReset();
    mockedFetch.mockImplementation(async (path) => (String(path) === FB_PATH ? feed() : { ok: false, rateLimited: false, authInvalid: false, status: 0, usage: null, error: "unexpected" }));
    mockedSend.mockReset();
    mockedSend.mockResolvedValue("wamid-1");

    const admin = await prisma.user.create({ data: { name: "Admin", email: "pa-admin@zz.test", passwordHash: "x", status: "ACTIVE" } });
    asha = await prisma.user.create({ data: { name: "Asha", email: "pa-asha@zz.test", passwordHash: "x", status: "ACTIVE", phone: "98765 43210" } });
    ravi = await prisma.user.create({ data: { name: "Ravi", email: "pa-ravi@zz.test", passwordHash: "x", status: "ACTIVE" } });
    const fbP = await prisma.platform.create({ data: { name: "Facebook", slug: "facebook" } });
    const acc = await prisma.socialAccount.create({ data: { handle: "Bollywood Chronicle", displayName: "Bollywood Chronicle", platformId: fbP.id, status: "ACTIVE" } });
    await prisma.accountAssignment.create({ data: { accountId: acc.id, employeeId: asha.id, assignedBy: admin.id } });
    await prisma.accountAssignment.create({ data: { accountId: acc.id, employeeId: ravi.id, assignedBy: admin.id } });
    const conn = await prisma.metaConnection.create({ data: { metaUserId: "mu-pa-1", connectedById: admin.id, status: "ACTIVE", userTokenEnc: encryptToken("user-token") } });
    await prisma.metaAsset.create({
      data: { connectionId: conn.id, kind: "FACEBOOK_PAGE", metaId: "1001", name: "Bollywood Chronicle", followerCount: 900, socialAccountId: acc.id, pageTokenEnc: encryptToken("page-token-1001") },
    });
  });

  afterEach(() => {
    for (const k of [...Object.keys(ENV), ...EXTRA]) { if (saved[k] == null) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  const alerts = () => prisma.notification.findMany({ where: { metadata: { path: ["kind"], equals: "posting_alert" } }, orderBy: { userId: "asc" } });

  it("checks at 1 h 45 min and sends ONE WhatsApp to the assigned employee with a number", async () => {
    await tick(ist("10:30")); // first sight of the Page: the watch learns its newest post (10:00)
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedSend).not.toHaveBeenCalled();
    mockedFetch.mockClear();
    await tick(ist("11:00")); // nothing due before the alert deadline
    expect(mockedFetch).not.toHaveBeenCalled();

    await tick(ist("11:46")); // 10:00 + 1h45 + the confirm minute
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedSend).toHaveBeenCalledTimes(1);
    const msg = mockedSend.mock.calls[0][0] as any;
    expect(msg.to).toBe("919876543210");
    expect(msg.template.name).toBe("posting_work_alert");
    expect(msg.template.components[0].parameters.map((p: any) => p.text)).toEqual(["Asha", "Bollywood Chronicle", "10:00 AM"]);

    // Ravi has no number: bell row only, no WhatsApp.
    const rows = await alerts();
    expect(rows.map((r) => [r.userId, (r.metadata as any).whatsapp]).sort()).toEqual([[asha.id, "sending"], [ravi.id, "no_number"]].sort());

    // Still silent at the 2 h dashboard check and after: no second message for the same gap.
    await tick(ist("12:01"));
    await tick(ist("12:05"));
    expect(mockedSend).toHaveBeenCalledTimes(1);
    expect(await alerts()).toHaveLength(2);
  });

  it("a channel that posted is never alerted", async () => {
    lastPost = ist("11:30"); // Meta shows a newer post at the 11:46 check
    await tick(ist("11:46"));
    expect(mockedSend).not.toHaveBeenCalled();
    expect(await alerts()).toHaveLength(0);
  });

  it("one WhatsApp per person per 15 days: later gaps are bell-only, day 15 sends again", async () => {
    await tick(ist("11:46"));
    expect(mockedSend).toHaveBeenCalledTimes(1);

    lastPost = ist("12:30"); // a new gap the same day: bell row, no WhatsApp
    await tick(ist("12:31"));
    await tick(ist("14:16"));
    expect(mockedSend).toHaveBeenCalledTimes(1);
    const ashaRows = (await alerts()).filter((r) => r.userId === asha.id).map((r) => (r.metadata as any).whatsapp).sort();
    expect(ashaRows).toEqual(["recent", "sending"]);

    const day = async (d: string) => {
      lastPost = ist("10:00", d);
      await tick(ist("10:30", d));
      await tick(ist("11:46", d));
    };
    await day("2026-10-19"); // 14 days later: still bell-only
    expect(mockedSend).toHaveBeenCalledTimes(1);
    await day("2026-10-20"); // 15 days after the first: WhatsApp again
    expect(mockedSend).toHaveBeenCalledTimes(2);
    expect((mockedSend.mock.calls[1][0] as any).template.components[0].parameters[2].text).toBe("10:00 AM");
  });

  it("two silent channels at once still send only one WhatsApp per person", async () => {
    const admin = await prisma.user.findFirstOrThrow({ where: { email: "pa-admin@zz.test" } });
    const fbP = await prisma.platform.findFirstOrThrow({ where: { slug: "facebook" } });
    const acc2 = await prisma.socialAccount.create({ data: { handle: "Second Page", displayName: "Second Page", platformId: fbP.id, status: "ACTIVE" } });
    await prisma.accountAssignment.create({ data: { accountId: acc2.id, employeeId: asha.id, assignedBy: admin.id } });
    const conn = await prisma.metaConnection.findFirstOrThrow({ where: { metaUserId: "mu-pa-1" } });
    await prisma.metaAsset.create({
      data: { connectionId: conn.id, kind: "FACEBOOK_PAGE", metaId: "1002", name: "Second Page", followerCount: 10, socialAccountId: acc2.id, pageTokenEnc: encryptToken("page-token-1002") },
    });
    mockedFetch.mockImplementation(async (path) => (["1001/published_posts", "1002/published_posts"].includes(String(path)) ? feed() : { ok: false, rateLimited: false, authInvalid: false, status: 0, usage: null, error: "unexpected" }));
    invalidatePostingWatchCache();
    await tick(ist("10:30"));
    await tick(ist("11:46"));
    expect(mockedSend).toHaveBeenCalledTimes(1);
    const ashaRows = (await alerts()).filter((r) => r.userId === asha.id).map((r) => (r.metadata as any).whatsapp).sort();
    expect(ashaRows).toEqual(["recent", "sending"]);
  });

  it("nothing outside 07:00–23:00 IST", async () => {
    lastPost = ist("21:00");
    await tick(ist("23:30"));
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(mockedSend).not.toHaveBeenCalled();
  });

  it("a Meta read failure is never an alert", async () => {
    failFeed = true;
    await tick(ist("11:46"));
    expect(mockedSend).not.toHaveBeenCalled();
    expect(await alerts()).toHaveLength(0);
  });

  it("a transient WhatsApp failure is retried later; a permanent one is not", async () => {
    process.env.POSTING_ALERT_WHATSAPP_EVERY_DAYS = "0"; // no 15-day limit: this is about retries
    mockedSend.mockRejectedValueOnce(Object.assign(new Error("HTTP 500"), { permanent: false }));
    await tick(ist("11:46"));
    expect((await alerts()).map((r) => r.userId)).toEqual([ravi.id]); // Asha's record dropped for a retry
    await tick(ist("12:01")); // next check that writes
    expect(mockedSend).toHaveBeenCalledTimes(2);
    expect((await alerts()).length).toBe(2);

    // Permanent (e.g. not on WhatsApp): kept as failed, never retried.
    mockedSend.mockReset();
    mockedSend.mockRejectedValue(Object.assign(new Error("not on WhatsApp"), { permanent: true }));
    lastPost = ist("12:30");
    await tick(ist("12:31"));
    await tick(ist("14:16"));
    await tick(ist("14:19"));
    expect(mockedSend).toHaveBeenCalledTimes(1);
    const failed = (await alerts()).filter((r) => (r.metadata as any).whatsapp === "failed");
    expect(failed.map((r) => r.userId)).toEqual([asha.id]);
  });

  it("a 4xx refusal through the real WhatsApp client is not retried, even a code booking requests retry", async () => {
    process.env.POSTING_ALERT_WHATSAPP_EVERY_DAYS = "0";
    const real = (await vi.importActual<typeof import("../src/services/creator/creator-whatsapp.service")>("../src/services/creator/creator-whatsapp.service")).wa.sendJson;
    mockedSend.mockImplementation(real);
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ error: { code: 131000, message: "Something went wrong" } }), { status: 400, headers: { "content-type": "application/json" } });
    }));
    try {
      await tick(ist("11:46"));
      await tick(ist("12:01"));
      await tick(ist("12:16"));
      expect(calls.filter((u) => u.includes("/messages"))).toHaveLength(1);
      const failed = (await alerts()).filter((r) => (r.metadata as any).whatsapp === "failed");
      expect(failed.map((r) => r.userId)).toEqual([asha.id]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("switched off (the default): no early check, no message — the watch behaves as before", async () => {
    delete process.env.POSTING_ALERT_ENABLED;
    await tick(ist("10:30")); // learns the newest post
    mockedFetch.mockClear();
    await tick(ist("11:46"));
    expect(mockedFetch).not.toHaveBeenCalled(); // the dashboard's own check is at 12:01
    expect(mockedSend).not.toHaveBeenCalled();
    await tick(ist("12:01"));
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedSend).not.toHaveBeenCalled();
    expect(await alerts()).toHaveLength(0);
  });
  it("Sunday: nobody is alerted and no extra check is made", async () => {
    const sun = (t: string) => ist(t, "2026-10-04");
    lastPost = sun("10:00");
    await tick(sun("10:30")); // learns the newest post
    mockedFetch.mockClear();
    await tick(sun("11:46"));
    expect(mockedFetch).not.toHaveBeenCalled(); // only the dashboard's own 12:01 check runs
    await tick(sun("12:01"));
    await tick(sun("15:00"));
    expect(mockedSend).not.toHaveBeenCalled();
    expect(await alerts()).toHaveLength(0);
  });

  it("a channel whose every assignee is skipped gets no extra check and no alert", async () => {
    process.env.POSTING_ALERT_SKIP_EMAILS = "pa-asha@zz.test,PA-RAVI@zz.test";
    await tick(ist("10:30"));
    mockedFetch.mockClear();
    await tick(ist("11:46"));
    expect(mockedFetch).not.toHaveBeenCalled(); // only the dashboard's own 12:01 check
    await tick(ist("12:01"));
    expect(mockedSend).not.toHaveBeenCalled();
    expect(await alerts()).toHaveLength(0);
  });

  it("the Moviefied team (org chart, by default) is never alerted; others still are", async () => {
    const team = await prisma.orgUnit.create({ data: { name: "moviefied", type: "TEAM" } }); // case-insensitive
    await prisma.teamMembership.create({ data: { userId: asha.id, orgUnitId: team.id } });
    await tick(ist("10:30"));
    await tick(ist("11:46"));
    expect(mockedSend).not.toHaveBeenCalled();
    expect((await alerts()).map((r) => r.userId)).toEqual([ravi.id]);

    // Primary team counts too, and the list is re-read (memo reset here; 5 min in prod).
    await prisma.user.update({ where: { id: ravi.id }, data: { orgUnitId: team.id } });
    resetAlertPeopleForTests();
    lastPost = ist("12:30");
    await tick(ist("12:31"));
    await tick(ist("14:16"));
    expect((await alerts()).map((r) => r.userId)).toEqual([ravi.id]); // no new row for either

    // POSTING_ALERT_SKIP_TEAMS="" turns the team rule off.
    process.env.POSTING_ALERT_SKIP_TEAMS = "";
    lastPost = ist("15:00");
    await tick(ist("15:01"));
    await tick(ist("16:46"));
    expect(mockedSend).toHaveBeenCalledTimes(1);
  });

  it("a skipped person is never alerted; the others still are", async () => {
    process.env.POSTING_ALERT_SKIP_EMAILS = "nobody@zz.test, pa-asha@zz.test";
    await tick(ist("10:30"));
    await tick(ist("11:46"));
    await tick(ist("13:00"));
    expect(mockedSend).not.toHaveBeenCalled();
    expect((await alerts()).map((r) => r.userId)).toEqual([ravi.id]);
  });
});

