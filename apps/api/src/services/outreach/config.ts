// Outreach — the server switches and tuning knobs (all runtime: apps/api/.env + `pm2 restart api`).
//
//   OUTREACH_DISCOVERY_ENABLED=0     stops the background reader (profiles, posts, watchlist, site scans)
//   OUTREACH_BRANDED_CONTENT_ENABLED=1  also asks Meta's branded content search (DARK: live-probe first)
//   OUTREACH_SMTP_USER / _PASS       the DEDICATED outreach mailbox. Emails never go out without
//                                    it, and it never falls back to SMTP_USER (hr@ sends every
//                                    password reset; cold email must not put that account at risk).
//   OUTREACH_EMAIL_ENABLED=0         kill switch for sending (approved emails just wait)
//   OUTREACH_AI_ENABLED=0            no AI-written variations (templates still work)
// Every number is range-checked: a typo falls back to the default instead of becoming NaN.

const int = (name: string, def: number, min: number, max: number): number => {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : def;
};
const env = (name: string): string => (process.env[name] ?? "").trim();

export const outreachConfig = {
  discoveryEnabled: () => env("OUTREACH_DISCOVERY_ENABLED") !== "0",
  siteScanEnabled: () => env("OUTREACH_SITE_SCAN_ENABLED") !== "0",
  brandedContentEnabled: () => env("OUTREACH_BRANDED_CONTENT_ENABLED") === "1",
  /** Graph calls per rolling hour for everything Outreach reads (the Meta budget is shared). */
  maxCallsPerHour: () => int("OUTREACH_MAX_CALLS_PER_HOUR", 120, 5, 2000),
  jobsPerTick: () => int("OUTREACH_JOBS_PER_TICK", 5, 1, 30),
  watchPerTick: () => int("OUTREACH_WATCH_PER_TICK", 2, 0, 10),
  /** How far back the FIRST scan of a watched account looks. */
  watchLookbackDays: () => int("OUTREACH_WATCH_LOOKBACK_DAYS", 14, 1, 90),
  watchMaxLeadsPerScan: () => int("OUTREACH_WATCH_MAX_LEADS", 10, 1, 25),
  tickMs: () => int("OUTREACH_TICK_MS", 60_000, 10_000, 3_600_000),
  bootDelayMs: () => int("OUTREACH_BOOT_DELAY_MS", 6 * 60_000, 0, 3_600_000),

  smtp: () => ({
    host: env("OUTREACH_SMTP_HOST") || "smtp.gmail.com",
    port: int("OUTREACH_SMTP_PORT", 587, 1, 65535),
    secure: env("OUTREACH_SMTP_SECURE") === "true",
    user: env("OUTREACH_SMTP_USER"),
    pass: env("OUTREACH_SMTP_PASS"),
  }),
  emailConfigured: () => Boolean(env("OUTREACH_SMTP_USER") && env("OUTREACH_SMTP_PASS")) && env("OUTREACH_EMAIL_ENABLED") !== "0",
  /** The address emails come from (the mailbox itself unless an alias is set). */
  fromAddress: (): string | null => env("OUTREACH_FROM_EMAIL") || env("OUTREACH_SMTP_USER") || null,
  /** A ceiling no setting can raise: a new mailbox sending hundreds of cold emails gets blocked. */
  hardDailyCap: () => int("OUTREACH_EMAIL_HARD_DAILY_CAP", 100, 1, 500),

  aiConfigured: () => Boolean(env("ANTHROPIC_API_KEY")) && env("OUTREACH_AI_ENABLED") !== "0",
  aiModel: () => env("OUTREACH_AI_MODEL") || "claude-opus-5-5",
  aiEffort: (): "low" | "medium" | "high" => {
    const e = env("OUTREACH_AI_EFFORT");
    return e === "low" || e === "high" ? e : "medium";
  },
};
