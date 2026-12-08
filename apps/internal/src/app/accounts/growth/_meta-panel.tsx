"use client";

/**
 * Connected Meta channels — the primary Account Growth surface.
 *
 * ⚠️ THIS IS A CHANNEL MONITOR, NOT A POST FEED. An earlier version led with a
 * flat list of individual posts across 120 channels, which answered a question
 * nobody asked ("what was posted?") instead of the one they did ("how is each
 * channel doing?"). Posts are now a per-channel drill-down only.
 *
 * ⚠️ A metric Meta does not publish renders as an em-dash, never 0 — and the
 * footnote names which ones those are per platform, so a dash is never mistaken
 * for missing data or a real zero.
 */

import { Fragment, useEffect, useMemo, useState } from "react";
import {
  RefreshCw, Link2, Unlink, AlertTriangle, ExternalLink, Loader2, ChevronDown, ChevronRight,
  Eye, EyeOff, Download, Clock,
} from "lucide-react";
import {
  useMetaConnections, useMetaChannels, useMetaPosts,
  startMetaConnect, triggerMetaDiscovery, triggerMetaSync, disconnectMeta, setAssetsSelectedBulk,
  fmtMetric, fmtMoney, fmtWatchTime, useMetaDemographics, CHANNEL_WINDOWS, windowSuffix, type MetaChannel, type MetaConnection, type ChannelWindowKey,
} from "@/lib/hooks/use-meta";
import { FollowerTrend } from "./_follower-trend";
// ⚠️ By path, never the @dashmani/shared barrel (scripts/ci/guards.sh, no-shared-barrel-growth).
import {
  checkRange, currentAndPreviousMonth, lastCompletedDay, lastTwelveMonths, monthRange,
  presetYears, rangeLabel, yearRange, type DayRange,
} from "@dashmani/shared/src/growth/periods";

/** Per-browser preference for masking revenue while presenting. */
const REVENUE_HIDDEN_KEY = "meta-growth:hide-revenue";

/** A plain signed integer or decimal — the only shape a spreadsheet must read as a number. */
const NUMERIC = /^-?\d+(\.\d+)?$/;

/**
 * One CSV field, RFC-4180 quoted and guarded against formula injection.
 *
 * ⚠️ The leading-apostrophe guard is not cosmetic: a channel literally named
 * "=WEBSERVICE(...)" would EXECUTE when the file is opened in Excel or Sheets, and
 * we do not control channel names — Meta does.
 *
 * ⚠️ BUT IT MUST NOT TOUCH NUMBERS, and the first version did. `-` is a formula
 * trigger, so every NEGATIVE follower change came out as `'-3273`: text, not a
 * number. It could not be summed, sorted or charted, and the apostrophe was
 * visible in the sheet. A number can never be a formula, so numerics are written
 * bare and only genuine text is guarded.
 */
function csvCell(v: unknown): string {
  let str = v == null ? "" : String(v);
  if (!NUMERIC.test(str) && /^[=+\-@\t\r]/.test(str)) str = "'" + str;
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

/** Money as a plain decimal for spreadsheets — never "$1.2k", which cannot be summed. */
function csvMoney(cents: number | null | undefined): string {
  return cents === null || cents === undefined ? "" : (cents / 100).toFixed(2);
}

function StatusChip({ status, daysLeft }: { status: string; daysLeft: number | null }) {
  const map: Record<string, { cls: string; label: string; title: string }> = {
    ACTIVE: { cls: "text-ds-teal border-ds-teal/30 bg-ds-teal/[.1]", label: "Connected",
      title: "Reading live data through your Meta authorisation." },
    PARTIAL_SCOPE: { cls: "text-[color:var(--hx-FBBF24)] border-[var(--hx-FBBF24)]/30 bg-[var(--hx-FBBF24)]/[.08]", label: "Partial permissions",
      title: "A required permission was declined. Reconnect to grant it." },
    NEEDS_REAUTH_SOON: { cls: "text-[color:var(--hx-FBBF24)] border-[var(--hx-FBBF24)]/30 bg-[var(--hx-FBBF24)]/[.08]",
      label: daysLeft != null ? `Expires in ${daysLeft}d` : "Expiring soon",
      title: "Meta data access lapses ~90 days after authorising. Reconnect to extend." },
    NEEDS_REAUTH: { cls: "text-ds-redsoft border-ds-red/35 bg-ds-red/[.08]", label: "Reconnect needed",
      title: "The grant is no longer valid — reconnect to resume." },
    RATE_LIMITED: { cls: "text-[color:var(--hx-FBBF24)] border-[var(--hx-FBBF24)]/30 bg-[var(--hx-FBBF24)]/[.08]", label: "Rate limited",
      title: "Meta is throttling us; this clears itself on the next run." },
    REVOKED: { cls: "text-ds-t2 border-ds-line2 bg-ds-hover", label: "Disconnected", title: "Revoked." },
  };
  const m = map[status] ?? map.REVOKED;
  return (
    <span title={m.title}
      className={`inline-flex items-center gap-[5px] h-5 px-2 text-[10.5px] font-semibold border rounded-full leading-none whitespace-nowrap ${m.cls}`}>
      <i aria-hidden="true" className="h-[5px] w-[5px] rounded-full bg-current" />
      {m.label}
    </span>
  );
}

const DIMENSION_LABEL: Record<string, string> = {
  country: "Top countries", city: "Top cities", age: "Age", gender: "Gender",
};
const AUDIENCE_LABEL: Record<string, string> = {
  follower: "Followers", engaged: "Engaged", reached: "Reached",
};

/**
 * WHO this channel's audience is. Instagram only — Facebook retired its
 * fan-demographic metrics, and the API says so rather than 404ing, so the panel
 * can explain instead of looking broken.
 */
function ChannelAudience({ assetId }: { assetId: string }) {
  const { data, isLoading } = useMetaDemographics(assetId);
  const [audience, setAudience] = useState<string>("follower");
  if (isLoading) return <p className="px-6 py-3 text-[11px] text-ds-t3">Loading audience…</p>;
  if (!data) return null;

  if (!data.supported) {
    return <p className="px-6 py-3 text-[11px] text-ds-t3">{data.reason}</p>;
  }
  if (data.pending) {
    return (
      <p className="px-6 py-3 text-[11px] text-ds-t3">
        Audience breakdown refreshes once a day and hasn&apos;t been collected for this channel
        yet. Meta also withholds it entirely for accounts below its privacy threshold.
      </p>
    );
  }

  const dims = data.audiences[audience] ?? {};
  const available = Object.keys(data.audiences);

  return (
    <div className="px-6 py-3 bg-[color:var(--hx-0A1620)] border-t border-ds-line">
      <div className="flex flex-wrap items-center gap-1.5 mb-2">
        <span className="text-[10px] text-ds-t3 mr-0.5">Audience</span>
        {available.map((a) => (
          <button
            key={a}
            onClick={() => setAudience(a)}
            aria-pressed={audience === a}
            className={`text-[10px] rounded-full px-2 py-0.5 border ${
              audience === a
                ? "bg-ds-blue text-white border-ds-blue"
                : "border-ds-line2 bg-ds-card text-ds-t2 hover:text-ds-text hover:border-ds-line4"}`}
          >
            {AUDIENCE_LABEL[a] ?? a}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-x-6 gap-y-3">
        {(["country", "city", "age", "gender"] as const).map((dim) => {
          const rows = dims[dim] ?? [];
          if (rows.length === 0) return null;
          // Percentages are of the buckets Meta returned, which is a top-N set and
          // not the whole audience — so the label says "of shown", never "of all".
          const shown = rows.slice(0, dim === "age" || dim === "gender" ? 8 : 6);
          const total = rows.reduce((sum, r) => sum + r.value, 0) || 1;
          return (
            <div key={dim} className="min-w-0">
              <p className="text-[10px] text-ds-t2 font-medium mb-1">{DIMENSION_LABEL[dim]}</p>
              {shown.map((r) => (
                <div key={r.bucket} className="mb-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-[11px] text-ds-text truncate">{r.bucket}</span>
                    <span className="text-[10px] text-ds-t2 shrink-0 tabular-nums">
                      {Math.round((r.value / total) * 100)}%
                    </span>
                  </div>
                  <div className="h-1 rounded-full bg-[color:var(--hx-132430)] overflow-hidden">
                    <div
                      className="h-full rounded-full bg-ds-blue"
                      style={{ width: `${Math.max(2, Math.round((r.value / total) * 100))}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          );
        })}
      </div>
      <p className="mt-2 text-[10px] text-ds-t3 leading-snug">
        Share of the buckets Meta returns for this channel, which is a top set rather than the
        whole audience — so these read as relative weight, not an exact census. Refreshed daily.
      </p>
    </div>
  );
}

/** Account-level figures that would bloat the table but matter on one channel. */
function ChannelExtras({ c, sfx }: { c: MetaChannel; sfx: string }) {
  const stats: Array<{ label: string; value: string }> = [
    { label: `New follows · ${sfx}`, value: fmtMetric(c.follows) },
    { label: `Unfollows · ${sfx}`, value: fmtMetric(c.unfollows) },
    ...(c.platform === "instagram"
      ? [
          { label: `Saves · ${sfx}`, value: fmtMetric(c.saves) },
          { label: `Shares · ${sfx}`, value: fmtMetric(c.shares) },
          { label: `Accounts engaged · ${sfx}`, value: fmtMetric(c.accountsEngaged) },
        ]
      : [{ label: `Watch time · ${sfx}`, value: fmtWatchTime(c.videoViewTimeMs) }]),
  ];
  return (
    <div className="px-6 py-3 bg-[color:var(--hx-0A1620)]">
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        {stats.map((s) => (
          <div key={s.label} className="min-w-0">
            <p className="font-num text-sm font-semibold text-ds-text truncate">{s.value}</p>
            <p className="text-[10px] text-ds-t2 leading-tight">{s.label}</p>
          </div>
        ))}
      </div>
      {/* ⚠️ Pre-empt the obvious arithmetic: new follows minus unfollows does NOT
          equal the follower change shown in the table, and someone will check.
          Measured on one Page: 783,736 - 107,088 = +676,648 against a measured
          +617,430. They are two different Meta measurements — gross churn counters
          versus the true daily follower total — not two views of one number. */}
      {c.follows !== null && c.unfollows !== null && (
        <p className="mt-2 text-[10px] text-ds-t3 leading-snug">
          New follows and unfollows are Meta&apos;s gross counters. They will not subtract
          exactly to the follower change above — that is measured from the follower count
          itself, which is the more reliable of the two. Treat these as the churn behind the
          net, not as its arithmetic.
        </p>
      )}
    </div>
  );
}

/** One connected Meta account. Rendered for the primary, and for backups on demand. */
function ConnectionRow({
  c, busy, run,
}: {
  c: MetaConnection;
  busy: string | null;
  run: (key: string, fn: () => Promise<unknown>) => Promise<void>;
}) {
  return (
    <div className="px-6 py-3 border-t border-b border-ds-line bg-[color:var(--hx-0A1620)] flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <div className="min-w-0 flex items-center gap-3">
              <span aria-hidden="true" className="h-[26px] w-[26px] rounded-full bg-ds-chip border border-ds-line3 grid place-items-center text-[9.5px] font-bold text-ds-text shrink-0">
                {(c.metaUserName ?? "M").split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase()}
              </span>
              <span className="text-[13px] font-semibold text-ds-text truncate">
                {c.metaUserName ?? `Meta user ${c.metaUserId}`}
              </span>
              <StatusChip status={c.status} daysLeft={c.dataAccessDaysLeft} />
            </div>
            <div className="text-[11.5px] text-ds-t2 flex flex-wrap items-center gap-x-3.5 gap-y-1 sm:ml-auto">
              {c.discoveryState !== "done" && <span className="italic">finding channels…</span>}
              <span>{c.assetCount ?? 0} channels</span>
              <button onClick={() => run(`disc-${c.id}`, () => triggerMetaDiscovery(c.id))}
                disabled={busy !== null} className="text-[color:var(--hx-6EB2FF)] underline underline-offset-[3px] hover:text-[color:var(--hx-9CCBFF)] disabled:opacity-50">
                {busy === `disc-${c.id}` ? "refreshing…" : "refresh channels"}
              </button>
              <button
                onClick={() => {
                  if (window.confirm("Disconnect this Meta account? Stored data is kept, but nothing new will be fetched."))
                    void run(`del-${c.id}`, () => disconnectMeta(c.id));
                }}
                disabled={busy !== null}
                className="inline-flex items-center gap-1 text-ds-redsoft underline underline-offset-[3px] hover:text-[color:var(--hx-FDA4AF)] disabled:opacity-50">
                <Unlink className="h-3 w-3" />disconnect
              </button>
            </div>
            {c.missingScopes.length > 0 && (
              <p className="basis-full text-[11px] text-[color:var(--hx-FBBF24)]">
                Declined permissions: {c.missingScopes.join(", ")} — reconnect to grant them.
              </p>
            )}
            {c.lastError && <p className="basis-full text-[11px] text-ds-redsoft break-words">{c.lastError}</p>}
          </div>
  );
}

/** Recent posts for ONE channel — a drill-down, never the headline. */
function ChannelPosts({ assetId }: { assetId: string }) {
  const { data, isLoading } = useMetaPosts({ assetId });
  if (isLoading) return <p className="px-6 py-3 text-[11px] text-ds-t3">Loading posts…</p>;
  const items = data?.items ?? [];
  if (items.length === 0)
    return <p className="px-6 py-3 text-[11px] text-ds-t3">No posts stored for this channel yet.</p>;
  return (
    <div className="px-6 py-2 bg-[color:var(--hx-0A1620)]">
      <table className="w-full">
        <thead>
          <tr className="text-[10px] text-ds-t3">
            <th className="text-left font-medium py-1">Most recent posts</th>
            <th className="text-right font-medium py-1 w-16">Views</th>
            <th className="text-right font-medium py-1 w-16">Likes</th>
            <th className="text-right font-medium py-1 w-20">Comments</th>
            <th className="text-right font-medium py-1 w-20">Posted</th>
          </tr>
        </thead>
        <tbody>
          {items.slice(0, 8).map((p) => (
            <tr key={p.id} className="border-t border-ds-line">
              <td className="py-1 pr-2 max-w-0">
                <div className="flex items-center gap-1 min-w-0">
                  <span className="text-[11px] text-ds-text truncate">
                    {p.caption?.trim() || <span className="text-ds-t3">(no caption)</span>}
                  </span>
                  {p.permalink && (
                    <a href={p.permalink} target="_blank" rel="noopener noreferrer"
                      className="shrink-0 text-ds-t3 hover:text-ds-text">
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
              </td>
              <td className="py-1 text-right text-[11px]">
                {p.metricsStatus === "pending" && p.views === null
                  ? <span className="italic text-ds-t3">measuring</span>
                  : fmtMetric(p.views)}
              </td>
              <td className="py-1 text-right text-[11px]">{fmtMetric(p.likes)}</td>
              <td className="py-1 text-right text-[11px]">{fmtMetric(p.comments)}</td>
              <td className="py-1 text-right text-[10px] text-ds-t2 whitespace-nowrap">
                {p.postedAt ? new Date(p.postedAt).toLocaleDateString() : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="py-2 text-[10px] text-ds-t3 leading-snug">
        The most recent posts we have measured — not every post from the last 28 days. A
        per-post figure costs one Meta request and the busiest channels publish over a
        thousand posts a month, so measurement is spent newest-first. The channel totals
        above already count every post, measured or not.
      </p>
    </div>
  );
}

/**
 * The channel's own page on Meta, or null when there is no reliable URL for it.
 *
 * ⚠️ Facebook uses the NUMERIC PAGE ID, deliberately NOT the username. The id is
 * permanent; a username is chosen by the page owner, can change at any time, and
 * 120 of the 317 connected Pages do not have one at all. Live-probed 2026-09-15:
 * the numeric form resolves for both cases — facebook.com/2129582980630329 loads
 * "Filme Flicks", and facebook.com/968345306363586 loads "Star Song Live", a Page
 * with no username.
 *
 * ⚠️ Instagram is the opposite: it publishes NO public URL built from the account
 * id, so the username is the only way in. All 102 connected IG accounts have one;
 * a future account without one gets no link rather than a broken one.
 */
export function channelHref(c: Pick<MetaChannel, "platform" | "metaId" | "username">): string | null {
  if (c.platform === "facebook") {
    return c.metaId ? `https://www.facebook.com/${encodeURIComponent(c.metaId)}` : null;
  }
  return c.username ? `https://www.instagram.com/${encodeURIComponent(c.username)}/` : null;
}

/** Columns the table can sort by. */
type ColKey =
  | "name" | "followers" | "delta" | "views" | "engagements"
  | "reach" | "revenue" | "profileViews" | "posts";

function colValue(c: MetaChannel, k: ColKey): number | string | null {
  switch (k) {
    case "name": return c.name;
    case "followers": return c.followers;
    case "delta": return c.followerDelta ?? null;
    case "views": return c.views28d;
    case "engagements": return c.engagements28d;
    case "reach": return c.reach28d;
    case "revenue": return c.earningsCents;
    case "profileViews": return c.profileViews28d;
    case "posts": return c.posts;
  }
}

/**
 * Clickable, direction-toggling column header.
 *
 * ⚠️ Nulls sort LAST in BOTH directions — a channel Meta has not measured must
 * never outrank one it has (the repo-wide null-ordering convention), and an
 * ascending sort that leads with a wall of dashes reads as broken.
 */
function SortTh({ label, colKey, sort, onSort, align = "right", pad = "px-2", title }: {
  label: React.ReactNode;
  colKey: ColKey;
  sort: { key: ColKey; dir: "asc" | "desc" };
  onSort: (k: ColKey) => void;
  align?: "left" | "right";
  pad?: string;
  title?: string;
}) {
  const active = sort.key === colKey;
  return (
    <th className={`${align === "left" ? "text-left" : "text-right"} font-semibold ${pad} py-[11px] whitespace-nowrap`} title={title}>
      <button
        onClick={() => onSort(colKey)}
        aria-pressed={active}
        className={`inline-flex items-center gap-1 uppercase tracking-[.1em] hover:text-ds-text ${active ? "text-ds-text" : ""}`}
      >
        {label}
        {/* fixed-width slot so headers don't shift as the arrow moves between columns */}
        <span className="inline-block w-2.5 text-[9px] leading-none text-ds-gold normal-case">
          {active ? (sort.dir === "desc" ? "\u25BC" : "\u25B2") : ""}
        </span>
      </button>
    </th>
  );
}

/** A selected span. `kind` says which control picked it, so exactly that control lights up. */
type SelectedRange = DayRange & { kind: "month" | "year" | "last12" | "custom" };

/** Day-key label with the year printed whenever it is not obvious (see rangeLabel). */
function customLabel(start: string, end: string): string {
  return rangeLabel(start, end, new Date());
}

/** One day key, always with its year: "1 Mar 2025". */
const fullDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export function MetaPanel() {
  const { data: conns, isLoading: connLoading, mutate: mutateConns } = useMetaConnections();
  const [platform, setPlatform] = useState<"all" | "facebook" | "instagram">("all");
  // Header-click sorting (client-side over the loaded rows — all ~500 are
  // already here, and the CSV inherits whatever order is on screen).
  const [tableSort, setTableSort] = useState<{ key: ColKey; dir: "asc" | "desc" }>({ key: "followers", dir: "desc" });
  const [q, setQ] = useState("");
  // Custom range / calendar month. null = the native window pills drive the view.
  const [range, setRange] = useState<SelectedRange | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [customStart, setCustomStart] = useState("");
  const [customEnd, setCustomEnd] = useState("");
  const [monthPick, setMonthPick] = useState("");
  // Manage mode: checkboxes for removing channels from monitoring.
  const [manageMode, setManageMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [showRemoved, setShowRemoved] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showBackups, setShowBackups] = useState(false);
  const [win, setWin] = useState<ChannelWindowKey>("days_28");
  const [earningOnly, setEarningOnly] = useState(false);
  // Revenue is the one figure someone may not want on screen while presenting or
  // screen-sharing. Remembered per browser so it does not reset on every visit —
  // ⚠️ wrapped in try/catch because localStorage throws outright in some contexts
  // (private windows, blocked site data), and a preference must never break the page.
  const [hideRevenue, setHideRevenue] = useState(false);
  useEffect(() => {
    try {
      setHideRevenue(window.localStorage.getItem(REVENUE_HIDDEN_KEY) === "1");
    } catch { /* no stored preference is a perfectly good default */ }
  }, []);
  /**
   * Download the table as CSV.
   *
   * ⚠️ Built from `channels` — the SAME array the table renders — so it inherently
   * matches whatever the viewer is looking at: period, platform, search, sort and
   * the earning-only filter, with no second code path that could drift out of step
   * with the display. The alternative (a server export re-deriving the query) is
   * exactly how an export starts disagreeing with the screen.
   *
   * Revenue is always included even when hidden on screen: hiding is a
   * presentation choice for the room, not a redaction of the file the user asked
   * for. The filename records the period and the active filters so a downloaded
   * file is still self-describing a month later.
   */
  const downloadCsv = () => {
    const header: string[] = [
      "Channel", "Handle", "Platform", "Channel URL", "Followers",
      // ⚠️ Spell out the convention. A bare signed number is right for a
      // spreadsheet (it sums and sorts), but "-3273" next to a blank next to
      // "328717" is not self-explanatory, and the reader should not have to guess.
      `Follower change (${sfx}) [+ gained / - lost / blank = no history yet]`,
      `Views (${sfx})`, `Engagements (${sfx})`, `Reach (${sfx})`, `Revenue USD (${sfx})`,
      "Profile views", "Posts", `New follows (${sfx})`, `Unfollows (${sfx})`,
      `Saves (${sfx})`, `Shares (${sfx})`, `Accounts engaged (${sfx})`,
      "Data through",
    ];
    const coverageCols = isRangeMode ? ["Days covered", "Range days"] : [];
    header.push(...coverageCols);
    const rows = sortedChannels.map((c) => [
      // ⚠️ No leading "@". It is a formula trigger, so every handle came out as
      // `'@name` with a visible apostrophe. Dropping it removes the trigger
      // entirely rather than neutralising it, and a column headed "Handle" does
      // not need the sigil to be unambiguous.
      c.name, c.username ?? "", c.platform,
      // The same link the row shows on screen, from the same helper — so the file
      // and the page can never point somewhere different. Blank only for an
      // Instagram account with no handle, which has no public URL at all.
      channelHref(c) ?? "",
      c.followers ?? "", c.followerDelta ?? "",
      c.views28d ?? "", c.engagements28d ?? "", c.reach28d ?? "", csvMoney(c.earningsCents),
      c.profileViews28d ?? "", c.posts ?? "",
      c.follows ?? "", c.unfollows ?? "",
      c.saves ?? "", c.shares ?? "", c.accountsEngaged ?? "",
      ch?.dataThroughDay ?? (ch?.dataThrough ? new Date(ch.dataThrough).toISOString().slice(0, 10) : ""),
      ...(isRangeMode ? [c.coveredDays ?? "", c.rangeDays ?? ""] : []),
    ]);

    // \uFEFF so Excel opens UTF-8 correctly — without it channel names with
    // non-Latin characters render as mojibake.
    const csv = "\uFEFF" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n");
    const parts = [
      "meta-channels", isRangeMode && ch?.range ? `${ch.range.start}_${ch.range.end}` : sfx,
      platform !== "all" ? platform : null,
      earningOnly ? "earning-only" : null,
      q.trim() ? "search" : null,
      new Date().toISOString().slice(0, 10),
    ].filter(Boolean);

    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8;" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${parts.join("-")}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const toggleRevenue = () => {
    setHideRevenue((prev) => {
      const next = !prev;
      try { window.localStorage.setItem(REVENUE_HIDDEN_KEY, next ? "1" : "0"); } catch { /* ignore */ }
      return next;
    });
  };

  // ── Period selection ────────────────────────────────────────────────────
  // Read once per render: every preset and the picker's limit come from the same instant.
  const now = new Date();
  // ⚠️ THE CUSTOM PICKER'S LIMIT IS THE LAST COMPLETED IST DAY — NEVER ch.dataThroughDay.
  // It used to be `ch?.dataThroughDay ?? yesterday`, but in range mode the server's
  // dataThroughDay is "the newest stored day INSIDE THE RANGE YOU ALREADY PICKED". So once
  // any month or custom range was applied, both date pickers capped at that range's end:
  // after "Last month" no December day could be chosen, after 1 Nov – 31 Jan nothing past
  // 31 Jan. The server still clamps an end Meta has not closed and says so (clampedTo).
  const maxDay = lastCompletedDay(now);
  const customCheck = checkRange(customStart, customEnd, maxDay);
  const pickRange = (r: SelectedRange) => { setCustomOpen(false); setRange(r); };
  const toggleCustom = () => {
    // Opening the picker starts from what is on screen, so "2025, but from March" is one edit.
    if (!customOpen && range) { setCustomStart(range.start); setCustomEnd(range.end); }
    setCustomOpen((v) => !v);
  };
  const pillClass = (active: boolean) =>
    `h-[30px] inline-flex items-center gap-1.5 text-[11.5px] font-semibold whitespace-nowrap rounded-full px-[13px] border transition-colors ${
      active
        ? "bg-ds-blue text-white border-ds-blue"
        : "border-ds-line2 bg-ds-card text-ds-t2 hover:text-ds-text hover:border-ds-line4"}`;

  const { data: ch, mutate: mutateCh } = useMetaChannels({
    platform: platform === "all" ? undefined : platform,
    q: q.trim() || undefined,
    window: win,
    ...(range ? { start: range.start, end: range.end } : {}),
  });
  // The removed-channels list is fetched only while its section is open — null
  // key skips the request entirely.
  const { data: hiddenCh, mutate: mutateHidden } = useMetaChannels(showRemoved ? { hidden: true } : null);

  // Label every windowed figure from the window the SERVER says it returned, not
  // from local state — mid-fetch those disagree, and a "Yesterday" heading over
  // 28-day numbers is exactly the kind of confident-but-wrong labelling this
  // page exists to avoid. In range mode the label is the range itself.
  const isRangeMode = ch?.window === "custom";
  const sfx = isRangeMode
    ? (range?.label ?? (ch?.range ? customLabel(ch.range.start, ch.range.end) : "range"))
    : windowSuffix((ch?.window as ChannelWindowKey | undefined) ?? win);
  const periodDays = isRangeMode
    ? (ch?.range?.days ?? null)
    : ch?.window === "day" || ch?.window === "today" ? 1 : ch?.window === "week" ? 7 : 28;

  const connections = conns?.connections ?? [];
  const live = connections.filter((c) => c.status !== "REVOKED");
  // The API marks the primary (the grant supplying the most channels). Falling back
  // to the first keeps this correct against an older API response that predates the
  // flag, rather than rendering no account at all.
  const primaryConn = live.find((c) => c.primary) ?? live[0] ?? null;
  const backupConns = live.filter((c) => c.id !== primaryConn?.id);
  const configured = conns?.configured ?? false;
  const allChannels = ch?.items ?? [];
  // ⚠️ `> 0`, not `!= null`. A channel Meta reports as earning exactly $0 is NOT
  // "making revenue", and null means Instagram (no earnings metric at all) — both
  // must fall out of this filter or it answers a different question than its label.
  const channels = earningOnly
    ? allChannels.filter((c) => (c.earningsCents ?? 0) > 0)
    : allChannels;

  const sortedChannels = useMemo(() => {
    const { key, dir } = tableSort;
    const arr = [...channels];
    arr.sort((a, b) => {
      const av = colValue(a, key);
      const bv = colValue(b, key);
      if (key === "name") {
        return dir === "asc"
          ? String(av).localeCompare(String(bv))
          : String(bv).localeCompare(String(av));
      }
      // Nulls last in BOTH directions — see SortTh.
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      return dir === "asc" ? (av as number) - (bv as number) : (bv as number) - (av as number);
    });
    return arr;
  }, [channels, tableSort]);

  const onSort = (k: ColKey) =>
    setTableSort((cur) =>
      cur.key === k
        ? { key: k, dir: cur.dir === "desc" ? "asc" : "desc" }
        : { key: k, dir: k === "name" ? "asc" : "desc" });

  /**
   * The Followers tile's period change: the sum of per-channel deltas whose
   * history spans (>=90% of) the selected period.
   *
   * ⚠️ THE GUARDS ARE WHAT MAKE THIS SUM HONEST — an unguarded version was
   * measured against prod and rejected: contested channel rows contributed
   * +5,100,699 of a +5,113,403 24h "gain" (the server now excludes them from
   * deltas entirely), and short-history channels contributed 5-day changes
   * labelled as 28-day ones (the server now reports each delta's true span,
   * which is what the full-span filter here checks). What survives is a sum of
   * same-period, same-kind measurements, with the count disclosed so a partial
   * estate never reads as the whole.
   */
  const fullSpanMin = periodDays ? Math.max(1, Math.ceil(periodDays * 0.9)) : null;
  const spanRows = fullSpanMin === null
    ? []
    : allChannels.filter((c) => c.followerDelta != null && c.followerDeltaDays != null && c.followerDeltaDays >= fullSpanMin);
  const followerChange = spanRows.reduce((a, c) => a + (c.followerDelta as number), 0);

  // Trend chips (views / engagements / revenue vs the equal-length prior span).
  // ⚠️ Gated on baseline coverage: a percentage computed against a half-covered
  // baseline fabricates growth, so below 95% the chips simply do not render.
  const prevTotals = ch?.previousTotals ?? null;
  // Two independent honesty gates: the baseline's own days must be ~complete,
  // AND it must cover ~the same channel set as the current range — mid-backfill,
  // a fully-self-consistent 2-channel baseline is still no basis for an estate
  // trend against a 400-channel present.
  const trendOk =
    !!prevTotals &&
    prevTotals.coverageShare >= 0.95 &&
    (prevTotals.assets ?? 0) >= Math.max(1, Math.floor((ch?.contributing?.views ?? 0) * 0.9));
  const trendPct = (cur: number | null, prevVal: number): number | null =>
    trendOk && cur !== null && prevVal > 0 ? ((cur - prevVal) / prevVal) * 100 : null;
  // Which calendar day the live figures are complete through — the server's
  // covered-day key, never the boundary instant's date (a day late).
  const throughDay = ch?.dataThroughDay
    ? new Date(`${ch.dataThroughDay}T00:00:00Z`).toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" })
    : null;
  // ⚠️ Carry the DATE whenever the instant is not on the viewer's own calendar
  // today. Facebook's day opens at Pacific midnight — 12:30 PM IST — so for the
  // whole Indian morning "Facebook's day began 12:30 PM" names a time that has
  // not happened yet today: it began 12:30 PM YESTERDAY, and the figure beside
  // it is already ~23 hours old. A bare clock is only unambiguous when the
  // instant really does fall on today. (Client-only: every caller is guarded on
  // SWR data, so this never renders during SSR and cannot mismatch hydration.)
  // Clock only — for naming a daily boundary ("starts at 12:30 PM"), where a date
  // would be wrong: the boundary recurs every day.
  const fmtDayClock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const fmtClock = (iso: string) => {
    const d = new Date(iso);
    const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    const now = new Date();
    const sameLocalDay =
      d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    return sameLocalDay ? time : `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })}, ${time}`;
  };
  // When the partial-day figures were last refreshed (newest row fetch on the
  // page) — a "so far" figure without its as-of time reads as live when it may
  // be up to one sync interval old.
  const latestFetched = (ch?.items ?? []).reduce<string | null>(
    (acc, c) => (c.metricsFetchedAt && (acc === null || c.metricsFetchedAt > acc) ? c.metricsFetchedAt : acc), null);


  async function connect(mode: "connect" | "reconnect", connectionId?: string) {
    setErr(null); setBusy("connect");
    try {
      const { authorizeUrl } = await startMetaConnect({ mode, connectionId, rerequest: mode === "reconnect" });
      window.location.href = authorizeUrl; // Meta refuses to render consent in an iframe
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not start the Meta connection.");
      setBusy(null);
    }
  }

  /** Remove the checked channels from monitoring, or restore a removed set. */
  async function setSelectedBulk(ids: string[], selected: boolean, confirmText?: string) {
    if (ids.length === 0) return;
    if (confirmText && !window.confirm(confirmText)) return;
    setErr(null); setBusy(selected ? "restore" : "remove");
    try {
      await setAssetsSelectedBulk(ids, selected);
      setCheckedIds(new Set());
      await Promise.all([mutateCh(), mutateHidden(), mutateConns()]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Updating channels failed.");
    } finally { setBusy(null); }
  }

  async function run(label: string, fn: () => Promise<unknown>) {
    setErr(null); setBusy(label);
    try {
      await fn();
      await new Promise((r) => setTimeout(r, 3000)); // fire-and-forget job needs a beat
      await Promise.all([mutateConns(), mutateCh()]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "That action failed.");
    } finally { setBusy(null); }
  }

  if (!connLoading && !configured) {
    return (
      <section className="relative bg-ds-card rounded-[12px] border border-[color:var(--hx-1D3444)] overflow-hidden px-6 py-5 space-y-2">
        <span aria-hidden="true" className="absolute left-0 right-0 top-0 h-px bg-[linear-gradient(90deg,transparent,var(--hx-E9BD62)_30%,var(--hx-E9BD62)_70%,transparent)]" />
        <h2 className="text-[17px] font-semibold tracking-[-.01em] text-ds-text">Facebook &amp; Instagram</h2>
        <p className="text-[12.5px] text-ds-t2">
          Meta connection isn&apos;t configured on the server, so no Facebook or Instagram data can be shown.
        </p>
        {(conns?.missingEnv?.length ?? 0) > 0 && (
          <p className="text-[11px] text-ds-t3">Missing: {conns!.missingEnv.join(", ")}</p>
        )}
      </section>
    );
  }

  const t = ch?.totals;
  const contrib = ch?.contributing;

  return (
    <section className="relative bg-ds-card rounded-[12px] border border-[color:var(--hx-1D3444)] overflow-hidden">
      <span aria-hidden="true" className="absolute left-0 right-0 top-0 h-px bg-[linear-gradient(90deg,transparent,var(--hx-E9BD62)_30%,var(--hx-E9BD62)_70%,transparent)]" />
      <div className="px-6 py-5 flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="min-w-0">
          <h2 className="text-[17px] font-semibold tracking-[-.01em] text-ds-text">Connected channels</h2>
          <p className="text-[12px] text-ds-t2 mt-1">
            Facebook Pages &amp; Instagram accounts, read directly from Meta — no scraping.
          </p>
        </div>
        <div className="flex items-center gap-2 sm:ml-auto">
          {live.length > 0 && (
            <button onClick={() => run("sync", () => triggerMetaSync())} disabled={busy !== null}
              className="inline-flex items-center gap-1.5 h-[34px] px-3.5 rounded-full border border-ds-line2 bg-ds-inset text-ds-t5 text-[12px] font-semibold whitespace-nowrap transition-colors hover:border-ds-blue/50 hover:text-[color:var(--hx-6EB2FF)] disabled:opacity-50">
              {busy === "sync" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              Refresh
            </button>
          )}
          <button onClick={() => connect(live.length > 0 ? "reconnect" : "connect", live[0]?.id)}
            disabled={busy !== null}
            className="inline-flex items-center gap-1.5 h-[34px] px-4 rounded-full bg-ds-blue text-white text-[12px] font-semibold whitespace-nowrap transition-colors hover:bg-[color:var(--hx-3B98FF)] disabled:opacity-50">
            <Link2 className="h-3.5 w-3.5" />
            {live.length > 0 ? "Reconnect" : "Connect with Facebook"}
          </button>
        </div>
      </div>

      {err && (
        <div className="mx-5 mt-4 flex items-start gap-2 text-xs text-ds-redsoft bg-ds-red/[.08] border border-ds-red/35 rounded-[8px] px-3 py-2">
          <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" /><span className="min-w-0">{err}</span>
        </div>
      )}

      {!connLoading && live.length === 0 && (
        <div className="px-5 py-8 text-center space-y-2">
          <p className="text-sm text-ds-text font-medium">No Meta account connected yet</p>
          <p className="text-xs text-ds-t2 max-w-md mx-auto leading-relaxed">
            Connect the Facebook account that manages your Pages. We&apos;ll list every Page and
            Instagram account it administers, with each channel&apos;s followers, views and
            engagement. Read-only — we never post anything.
          </p>
        </div>
      )}

      {/* ⚠️ ONE ACCOUNT, NOT A LIST. Extra connections are token redundancy — a
          Facebook token expires (~90 days) and dies on a password change, so a
          single grant makes one person's password a single point of failure for
          this whole page. They are kept, but folded away: an admin should see the
          account, not a fleet to administer. Underneath, duplicate channels are
          already suppressed so a second grant costs no extra API calls. */}
      {primaryConn && <ConnectionRow c={primaryConn} busy={busy} run={run} />}

      {backupConns.length > 0 && (
        <div className="px-5 py-2 border-b border-[color:var(--hx-101E29)]">
          <button
            onClick={() => setShowBackups((v) => !v)}
            aria-expanded={showBackups}
            className="text-[11px] text-ds-t2 hover:text-ds-text underline"
          >
            {showBackups ? "Hide" : "Show"} {backupConns.length} backup connection
            {backupConns.length > 1 ? "s" : ""}
          </button>
          <span className="ml-2 text-[10px] text-ds-t3">
            kept so access survives a password change or someone leaving — they add no
            duplicate channels and no extra API calls
          </span>
        </div>
      )}
      {showBackups && backupConns.map((c) => <ConnectionRow key={c.id} c={c} busy={busy} run={run} />)}

      {live.length > 0 && t && (
        // ⚠️ 5 tiles, so the column counts must divide cleanly or one orphans onto
        // a row of its own — which is what `sm:grid-cols-4` was doing to Revenue.
        // 2 / 3 / 5 gives 2+2+1, 3+2 and a single row of 5.
        // ⚠️ Five across only at `xl`, not `lg`. The sidebar eats ~340px, so at
        // 1024px the content strip is ~684px and five columns leave ~120px each —
        // measured, the value ellipsised at that width. Three columns there keep
        // the tiles wide enough; five only once there is genuinely room.
        <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 border-t border-ds-line">
          {[
            { label: "Channels", value: ch!.channelCount, raw: true, note: null as string | null },
            // ⚠️ THE HEADLINE OF THIS TILE DOES NOT MOVE WITH THE PERIOD, AND THAT
            // IS CORRECT. Followers is a STOCK ("how many right now"), not a flow —
            // the total is SUM(follower_count), a column with no window dimension.
            // Reported as "faulty data" three times, so the label, tooltip and note
            // all say so explicitly.
            //
            // The NOTE is what moves with the period: the summed change across
            // channels with FULL-PERIOD history. An unguarded sum was measured on
            // prod and rejected (contested rows fabricated +5.1m of a +5.11m
            // "gain"; 5-day spans were labelled 28d) — the server now excludes
            // contested rows from deltas and reports each delta's true span, and
            // the full-span filter plus the disclosed count are what make this sum
            // honest. Do NOT remove either guard.
            { label: "Followers (now)", value: t.followers, raw: false,
              title: "A live total, not a period figure — how many followers these channels have right now, so the headline reads the same on every period by design. The change line beneath it follows the selected period, summed over channels whose API follower history spans that whole period.",
              note: spanRows.length > 0
                ? `${followerChange >= 0 ? "+" : ""}${fmtMetric(followerChange)} · ${sfx} · ${spanRows.length} of ${ch!.channelCount} channels with full-period history`
                : "headline is a live total — per-channel change is in the table",
              noteTone: spanRows.length > 0 ? (followerChange > 0 ? "up" : followerChange < 0 ? "down" : null) : null },
            { label: `Views · ${sfx}`, value: t.views, raw: false,
              trend: trendPct(t.views, prevTotals?.views ?? 0),
              note: contrib && contrib.views < ch!.channelCount ? `${contrib.views}/${ch!.channelCount} channels reporting` : null },
            { label: `Engagements · ${sfx}`, value: t.engagements, raw: false,
              trend: trendPct(t.engagements, prevTotals?.engagements ?? 0),
              note: contrib && contrib.engagements < ch!.channelCount ? `${contrib.engagements}/${ch!.channelCount} reporting` : null },
            { label: `Revenue · ${sfx}`, value: t.earningsCents, raw: false, money: true,
              // ⚠️ No trend while revenue is masked — "▲ 12%" leaks the very
              // motion someone hid the amounts to avoid showing on a call.
              trend: hideRevenue ? null : trendPct(t.earningsCents, prevTotals?.earningsCents ?? 0),
              // In today mode say WHEN Facebook's day began: its day is the
              // Pacific day, so at 2pm IST this is ~1.5 hours of revenue — a
              // small figure that is the clock, not a fault.
              note: ch?.window === "today"
                ? (t.earningsCents === null
                    ? `no Facebook figure published yet${ch?.dayStarts ? ` · Facebook's day began ${fmtClock(ch.dayStarts.facebook)}` : ""}`
                    : `so far${ch?.dayStarts ? ` since ${fmtClock(ch.dayStarts.facebook)} (Facebook's day start)` : ""}${latestFetched ? ` · refreshed ${fmtClock(latestFetched)}` : ""} · Facebook only`)
                : contrib ? `${contrib.earnings} channel(s) earning · Facebook only` : null },
          ].map((s) => (
            <div
              key={s.label}
              // ⚠️ Read s.title DIRECTLY — do NOT wrap it in `"title" in s`.
              // TypeScript normalises an array literal of object literals by
              // adding each missing key to the other members as optional, so
              // s.title is already safe to read. An `in` guard instead narrows the
              // key to `unknown`, which makes a MISSPELLING compile silently —
              // trading the one piece of compile-time protection this
              // heterogeneous literal has for nothing.
              title={s.title}
              // A hairline between tiles reads as deliberate structure rather than
              // items that happen to sit near each other. Only at `lg`, where all
              // five are guaranteed to share one row — at narrower widths the grid
              // wraps and a leading border would land mid-row and look like a bug.
              className="min-w-0 px-6 py-[22px] shadow-[inset_1px_0_0_#182C39,inset_0_-1px_0_#182C39]"
            >
              <p
                // ⚠️ clamp, not a fixed size — a fixed `text-2xl`-and-up overflowed
                // its tile at 375px in the documented dashboard incident.
                //
                // ⚠️ The coefficient is 2.2vw, not 3.4vw, because `vw` is the WINDOW
                // and the sidebar takes ~340px of it. At 3.4vw the value hit 34px at
                // 1024px and ellipsised in a ~120px tile — measured, not guessed.
                // 24px phone -> 28px at 1280 -> 32px on a wide desktop, and it still
                // truncates rather than painting over its neighbour.
                className={`text-[clamp(1.6rem,2.3vw,2.125rem)] font-semibold tracking-[-.035em] leading-none truncate ${"money" in s && s.money ? "text-ds-gold" : "text-ds-text"}`}
              >
                {s.raw
                  ? (s.value ?? 0).toLocaleString()
                  : "money" in s && s.money
                    ? (hideRevenue ? "•••••" : fmtMoney(s.value))
                    : fmtMetric(s.value)}
              </p>
              <p className="mt-2.5 text-[10px] font-semibold uppercase tracking-[.16em] text-ds-t2 truncate">
                {s.label}
              </p>
              {/* Trend vs the equal-length prior span — rendered only when the
                  baseline is >=95% covered (see trendOk) so a chip can never be
                  computed against half a baseline. */}
              {typeof s.trend === "number" && (
                <p className={`mt-2 text-[11px] font-semibold ${s.trend >= 0 ? "text-ds-teal" : "text-ds-redsoft"}`}>
                  {s.trend >= 0 ? "\u25B2" : "\u25BC"} {Math.abs(s.trend).toFixed(1)}% vs prior {isRangeMode && periodDays ? `${periodDays}d` : sfx}
                </p>
              )}
              {/* Say what a total does NOT cover, rather than implying completeness. */}
              {s.note && (
                <p className={`mt-1 text-[10.5px] leading-[1.45] ${
                  s.noteTone === "up" ? "text-ds-teal"
                  : s.noteTone === "down" ? "text-ds-redsoft"
                  : "text-ds-t3"}`}>
                  {s.note}
                </p>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Follower trend (mockup chart). Real data from the Overview endpoint's follower
          series — see _follower-trend.tsx for what it covers and why. */}
      {live.length > 0 && t && <FollowerTrend win={win} range={range} />}

      {live.length > 0 && (
        <div className="px-6 py-3.5 border-t border-ds-line bg-[color:var(--hx-0A1620)] flex flex-wrap items-center gap-1.5">
          <div
            className="flex flex-wrap items-center gap-1.5 mr-1"
            role="group"
            aria-label="Reporting period"
          >
            <span className="text-[10px] tracking-[.14em] uppercase text-ds-t3 font-semibold mr-1">Period</span>
            {CHANNEL_WINDOWS.map((w) => (
              <button
                key={w.key}
                onClick={() => { setRange(null); setCustomOpen(false); setWin(w.key); }}
                aria-pressed={!range && win === w.key}
                className={`h-[30px] inline-flex items-center gap-1.5 text-[11.5px] font-semibold whitespace-nowrap rounded-full px-[13px] border transition-colors ${
                  !range && win === w.key
                    ? "bg-ds-blue text-white border-ds-blue"
                    : "border-ds-line2 bg-ds-card text-ds-t2 hover:text-ds-text hover:border-ds-line4"}`}
              >
                {w.label}
              </button>
            ))}
            {/* Calendar months and custom spans are exact SUMS of stored daily
                history (reach excepted — see the footer). Native pills stay live
                Meta windows; these two families deliberately coexist. */}
            {(["this", "last"] as const).map((which) => {
              const months = currentAndPreviousMonth(now);
              const r = monthRange(which === "this" ? months.thisMonth : months.lastMonth, now);
              if (!r) return null; // "This month" on the 1st: no completed days yet
              const active = range?.kind === "month" && range.start === r.start && range.end === r.end;
              return (
                <button
                  key={which}
                  onClick={() => pickRange({ ...r, kind: "month" })}
                  aria-pressed={active}
                  className={pillClass(active)}
                >
                  {which === "this" ? "This month" : "Last month"}
                </button>
              );
            })}
            {/* Owner request 2026-12-08: a year at a glance. "Last year" is the ROLLING
                twelve months ending on the last completed day (its tooltip names the exact
                dates — it is not calendar last year, which has its own pill); the calendar
                years run 1 Jan – 31 Dec, the current one "to date". Same exact-sum range
                mode as a month — a year with no stored history explains itself below. */}
            {(() => {
              const r = lastTwelveMonths(now);
              const active = range?.kind === "last12" && range.start === r.start && range.end === r.end;
              return (
                <button
                  onClick={() => pickRange({ ...r, kind: "last12" })}
                  aria-pressed={active}
                  title={`Rolling 12 months: ${r.label}`}
                  className={pillClass(active)}
                >
                  Last year
                </button>
              );
            })()}
            {presetYears(now).map((y) => {
              const r = yearRange(y, now);
              if (!r) return null; // 1 Jan: the new year has no completed day yet
              const active = range?.kind === "year" && range.start === r.start && range.end === r.end;
              return (
                <button
                  key={y}
                  onClick={() => pickRange({ ...r, kind: "year" })}
                  aria-pressed={active}
                  title={r.label.endsWith("(to date)") ? `1 Jan – ${fullDay(r.end)} (to date)` : `1 Jan – 31 Dec ${y}`}
                  className={pillClass(active)}
                >
                  {y}
                </button>
              );
            })}
            <input
              type="month"
              value={monthPick}
              max={maxDay.slice(0, 7)}
              onChange={(e) => {
                setMonthPick(e.target.value);
                const r = monthRange(e.target.value, new Date());
                if (r) pickRange({ ...r, kind: "month" });
              }}
              title="Pick any calendar month"
              aria-label="Pick any calendar month"
              className="h-[30px] text-[11.5px] border border-ds-line2 rounded-full px-2.5 bg-ds-card text-ds-t2 [color-scheme:dark]"
            />
            <button
              onClick={toggleCustom}
              aria-expanded={customOpen}
              aria-pressed={range?.kind === "custom"}
              title={range?.kind === "custom" ? `Custom range: ${range.label}` : "Pick any start and end date"}
              className={range?.kind === "custom" && !customOpen
                ? pillClass(true)
                : `h-[30px] inline-flex items-center gap-1.5 text-[11.5px] font-semibold whitespace-nowrap rounded-full px-[13px] border transition-colors ${
                  customOpen
                    ? "border-ds-blue text-ds-gold"
                    : "border-ds-line2 bg-ds-card text-ds-t2 hover:text-ds-text hover:border-ds-line4"}`}
            >
              {range?.kind === "custom" ? range.label : "Custom…"}
            </button>
          </div>
          <span className="hidden sm:block h-5 w-px bg-ds-line2 mx-1.5" />
          {(["all", "facebook", "instagram"] as const).map((p) => (
            <button key={p} onClick={() => setPlatform(p)}
              className={`h-[30px] inline-flex items-center gap-1.5 text-[11.5px] font-semibold whitespace-nowrap rounded-full px-[13px] border transition-colors ${
                platform === p ? "bg-ds-gold/[.14] text-ds-gold border-ds-gold/55"
                : "border-ds-line2 bg-ds-card text-ds-t2 hover:text-ds-text hover:border-ds-line4"}`}>
              {p === "all" ? "All" : p === "facebook" ? "Facebook" : "Instagram"}
            </button>
          ))}
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search channels…"
            className="h-[30px] text-[11.5px] border border-ds-line2 rounded-full px-3 w-[220px] max-w-full bg-ds-card text-ds-text placeholder:text-ds-t3 focus:outline-none focus:border-ds-gold" />
          <button
            onClick={() => { setManageMode((v) => !v); setCheckedIds(new Set()); }}
            aria-pressed={manageMode}
            title="Select channels to remove from monitoring. Removed channels stop syncing and drop out of every figure; restore them anytime."
            className={`h-[30px] inline-flex items-center gap-1.5 text-[11.5px] font-semibold whitespace-nowrap rounded-full px-[13px] border transition-colors ${
              manageMode ? "bg-ds-gold/[.14] text-ds-gold border-ds-gold/55"
              : "border-ds-line2 bg-ds-card text-ds-t2 hover:text-ds-text hover:border-ds-line4"}`}
          >
            {manageMode ? "Done" : "Manage"}
          </button>
          <button
            onClick={() => setShowRemoved((v) => !v)}
            aria-expanded={showRemoved}
            className="h-[30px] inline-flex items-center gap-1.5 text-[11.5px] font-semibold whitespace-nowrap rounded-full px-[13px] border transition-colors border-ds-line2 bg-ds-card text-ds-t2 hover:text-ds-text hover:border-ds-line4"
          >
            Removed channels
          </button>
          <button
            onClick={() => setEarningOnly((v) => !v)}
            aria-pressed={earningOnly}
            title="Show only channels Meta reports earnings above zero for. Instagram has no earnings metric, so this is Facebook only."
            className={`h-[30px] inline-flex items-center gap-1.5 text-[11.5px] font-semibold whitespace-nowrap rounded-full px-[13px] border transition-colors ${
              earningOnly
                ? "bg-ds-gold/[.14] text-ds-gold border-ds-gold/55"
                : "border-ds-line2 bg-ds-card text-ds-t2 hover:text-ds-text hover:border-ds-line4"}`}
          >
            Earning only
          </button>

          <button
            onClick={toggleRevenue}
            aria-pressed={hideRevenue}
            title={hideRevenue ? "Show revenue figures" : "Hide revenue figures — useful when screen-sharing. Remembered on this browser."}
            className="h-[30px] inline-flex items-center gap-1.5 text-[11.5px] font-semibold whitespace-nowrap rounded-full px-[13px] border transition-colors border-ds-line2 bg-ds-card text-ds-t2 hover:text-ds-text hover:border-ds-line4"
          >
            {hideRevenue ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
            {hideRevenue ? "Show revenue" : "Hide revenue"}
          </button>

          <button
            onClick={downloadCsv}
            disabled={channels.length === 0}
            title="Download exactly what is shown — same period, platform, search, sort and filters."
            className="h-[30px] inline-flex items-center gap-1.5 text-[11.5px] font-semibold whitespace-nowrap rounded-full px-[13px] border transition-colors border-ds-line2 bg-ds-card text-ds-t2 hover:text-ds-text hover:border-ds-line4 disabled:opacity-40"
          >
            <Download className="h-3 w-3" />
            CSV
          </button>

          <span className="text-[11px] text-ds-t3 ml-auto whitespace-nowrap">
            {channels.length} channel(s)
            {earningOnly && allChannels.length !== channels.length && (
              <span className="text-ds-t3"> of {allChannels.length}</span>
            )}
          </span>
        </div>
      )}

      {live.length > 0 && customOpen && (
        <div className="px-5 py-2 border-b border-[color:var(--hx-101E29)] flex flex-wrap items-center gap-2 text-[11px]">
          {/* Both pickers allow any completed day (maxDay — see its comment). They are NOT
              chained to each other: a start capped at the current end made "move the whole
              range later" impossible from the start field. A reversed pair is caught by
              checkRange and explained beside Apply instead. */}
          <label htmlFor="growth-custom-start" className="text-ds-t2">From</label>
          <input id="growth-custom-start" type="date" value={customStart} max={maxDay}
            onChange={(e) => setCustomStart(e.target.value)}
            aria-invalid={!!customStart && !!customEnd && !customCheck.ok}
            aria-describedby="growth-custom-hint"
            className="border border-ds-line2 rounded-[8px] px-2 py-1 bg-ds-card text-ds-text [color-scheme:dark]" />
          <label htmlFor="growth-custom-end" className="text-ds-t2">to</label>
          <input id="growth-custom-end" type="date" value={customEnd} max={maxDay}
            onChange={(e) => setCustomEnd(e.target.value)}
            aria-invalid={!!customStart && !!customEnd && !customCheck.ok}
            aria-describedby="growth-custom-hint"
            className="border border-ds-line2 rounded-[8px] px-2 py-1 bg-ds-card text-ds-text [color-scheme:dark]" />
          <button
            disabled={!customCheck.ok}
            onClick={() => {
              if (!customCheck.ok) return;
              pickRange({ start: customCheck.start, end: customCheck.end, label: customLabel(customCheck.start, customCheck.end), kind: "custom" });
            }}
            className="rounded-full px-3 py-1 bg-ds-blue text-white disabled:opacity-40"
          >
            Apply
          </button>
          {/* Say WHY Apply is off instead of a silently dead button — a half-typed year
              (0002…) or a reversed pair used to leave no clue. Empty fields need no message. */}
          <span id="growth-custom-hint" role="status" className={`text-[10px] ${!customCheck.ok && customCheck.reason !== "missing" ? "text-[color:var(--hx-FBBF24)]" : "text-ds-t3"}`}>
            {!customCheck.ok && customCheck.reason !== "missing"
              ? customCheck.message
              : customCheck.ok
                ? `${customCheck.days} day${customCheck.days === 1 ? "" : "s"} · completed days only, up to ${customLabel(maxDay, maxDay)}`
                : `Completed days only, up to ${customLabel(maxDay, maxDay)} — history reaches back as far as each channel's stored daily data`}
          </span>
        </div>
      )}

      {/* The one fact readers most often get wrong about this page: Meta's day is
          not the Indian calendar day. Stated plainly, right under the pills, on
          every live window — not buried in the footnote. Clock-only on purpose:
          this names a recurring daily boundary, not a specific instant. */}
      {live.length > 0 && !isRangeMode && ch?.dayStarts && (
        <div className="px-6 py-[11px] border-t border-ds-line flex gap-2.5 text-[11.5px] text-ds-t2 leading-[1.55]">
          <Clock aria-hidden="true" className="h-[13px] w-[13px] text-ds-gold shrink-0 mt-0.5" />
          <span className="[text-wrap:pretty]">
          <strong className="font-medium text-ds-t5">Today and Yesterday follow Meta&apos;s day, not midnight IST.</strong>{" "}
          Facebook&apos;s day starts at Pacific midnight —{" "}
          <strong className="font-medium text-ds-t5">{fmtDayClock(ch.dayStarts.facebook)} your time</strong> — and every
          Facebook figure (revenue, views, engagements, reach) counts from then. Instagram&apos;s day starts at UTC
          midnight — <strong className="font-medium text-ds-t5">{fmtDayClock(ch.dayStarts.instagram)}</strong>.
          Meta publishes whole days in those zones only, so an Indian midnight-to-midnight day cannot be rebuilt.
          </span>
        </div>
      )}

      {/* ⚠️ A range with NO stored day on any channel (2024 on an estate whose history
          starts in 2025, say) is a fact to state, not a table of dashes to puzzle over. It
          names where history does start, so the reader knows which years can be shown.
          Keyed on the server's own coverage (coveredDays), never on a figure being 0. */}
      {live.length > 0 && isRangeMode && allChannels.length > 0 && allChannels.every((c) => (c.coveredDays ?? 0) === 0) && (
        <div role="status" className="mx-5 my-3 rounded-[10px] border border-ds-line2 bg-ds-card px-4 py-3 text-[12px] text-ds-t2 leading-snug">
          <div className="font-semibold text-ds-text">No stored history for {sfx}</div>
          {ch?.history
            ? <>Daily history for these channels runs from {fullDay(ch.history.firstDay)} to {fullDay(ch.history.lastDay)} — pick a period inside it. Meta lets us backfill about two years of Facebook history and 90 days of Instagram, so older periods cannot be filled in.</>
            : <>None of these channels has any stored daily history yet. It builds up from each channel&apos;s first sync (Meta lets us backfill about two years of Facebook and 90 days of Instagram).</>}
        </div>
      )}

      {live.length > 0 && isRangeMode && (
        <div className="px-5 py-2 border-b border-[color:var(--hx-101E29)] text-[10px] text-ds-t2 leading-snug">
          Exact sums of stored daily history for <strong className="font-medium">{sfx}</strong>
          {throughDay && <> · data through {throughDay}</>}.{" "}
          {/* ⚠️ Disclose a clamp rather than silently summing fewer days than were asked
              for. The server shortens a range whose end Meta has not closed yet — the
              measured 7.2% understatement — and echoes the day it stopped at. */}
          {ch?.range?.clampedTo && (
            <> <span className="text-[color:var(--hx-FBBF24)]">Range shortened to {customLabel(ch.range.clampedTo, ch.range.clampedTo).split(" – ")[0]}</span> — Meta has not published a complete day after that, so the unclosed day is left out instead of being counted as a full one.{" "}</>
          )}
          Reach shows a dash here: it counts unique people, days cannot be added without
          double-counting, and Meta publishes no unique-people figure for a custom span.
          A <span className="text-[color:var(--hx-FBBF24)]">n/Nd</span> chip beside a channel means its stored
          history covers only part of the range — its sums cover those days only.
        </div>
      )}

      {live.length > 0 && manageMode && (
        <div className="px-5 py-2 border-b border-ds-line bg-[var(--hx-FBBF24)]/[.08] flex flex-wrap items-center gap-2 text-[11px]">
          <span className="text-ds-t2">{checkedIds.size} selected</span>
          <button
            disabled={checkedIds.size === 0 || busy !== null}
            onClick={() => setSelectedBulk(
              [...checkedIds], false,
              `Remove ${checkedIds.size} channel(s) from monitoring?\n\nThey stop syncing (no more Meta API calls are spent on them) and disappear from every figure on this page and the dashboard. Their history is kept and you can restore them anytime under "Removed channels".`,
            )}
            className="rounded-full px-3 py-1 bg-ds-red text-white disabled:opacity-40"
          >
            {busy === "remove" ? "Removing…" : "Remove from monitoring"}
          </button>
          <span className="text-[10px] text-ds-t3">
            not a delete — removed channels stop syncing and can be restored anytime
          </span>
        </div>
      )}

      {live.length > 0 && showRemoved && (
        <div className="px-5 py-3 border-b border-ds-line bg-[color:var(--hx-0A1620)]">
          <div className="flex items-center justify-between mb-1.5">
            <p className="text-xs font-medium text-ds-text">
              Removed channels{hiddenCh ? ` (${hiddenCh.channelCount})` : ""}
            </p>
            {(hiddenCh?.items?.length ?? 0) > 0 && (
              <button
                disabled={busy !== null}
                onClick={() => setSelectedBulk(hiddenCh!.items.map((c) => c.id), true)}
                className="text-[11px] text-ds-gold hover:underline disabled:opacity-40"
              >
                Restore all
              </button>
            )}
          </div>
          {!hiddenCh ? (
            <p className="text-[11px] text-ds-t3">Loading…</p>
          ) : hiddenCh.items.length === 0 ? (
            <p className="text-[11px] text-ds-t3">
              Nothing here — removing a channel (via Manage) hides it from every figure and
              stops spending Meta API calls on it, without deleting its history.
            </p>
          ) : (
            <ul className="space-y-1">
              {hiddenCh.items.map((c) => (
                <li key={c.id} className="flex items-center gap-2 text-xs">
                  <span className={`text-[10px] shrink-0 ${c.platform === "facebook" ? "text-ds-fb" : "text-ds-ig"}`}>
                    {c.platform === "facebook" ? "f" : "ig"}
                  </span>
                  <span className="truncate max-w-[260px] text-ds-text">{c.name}</span>
                  <span className="text-[10px] text-ds-t3">{fmtMetric(c.followers)} followers</span>
                  <button
                    disabled={busy !== null}
                    onClick={() => setSelectedBulk([c.id], true)}
                    className="ml-auto text-[11px] text-ds-gold hover:underline disabled:opacity-40"
                  >
                    Restore
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {live.length > 0 && (
        <div className="overflow-x-auto border-t border-ds-line">
          {channels.length === 0 ? (
            <p className="px-5 py-8 text-center text-xs text-ds-t2">
              {ch ? "No channels match that filter." : "Waiting for your channels to be discovered…"}
            </p>
          ) : (
            <table className="w-full min-w-[920px]">
              <thead>
                {/* ⚠️ Column COUNT is dynamic (the Manage checkbox column), so the
                    expanded row's colSpan below must track it — a stale colSpan
                    silently misaligns every cell (the documented drill-down trap). */}
                <tr className="text-[10px] tracking-[.1em] uppercase text-ds-t3 font-semibold border-b border-ds-line bg-[color:var(--hx-0A1620)]">
                  {manageMode && (
                    <th className="pl-5 pr-1 py-[11px] text-left">
                      <input
                        type="checkbox"
                        aria-label="Select all listed channels"
                        checked={sortedChannels.length > 0 && sortedChannels.every((c) => checkedIds.has(c.id))}
                        onChange={(e) => setCheckedIds(e.target.checked ? new Set(sortedChannels.map((c) => c.id)) : new Set())}
                        className="h-3.5 w-3.5 accent-[color:var(--hx-E9BD62)]"
                      />
                    </th>
                  )}
                  <SortTh label="Channel" colKey="name" sort={tableSort} onSort={onSort} align="left" pad="px-5" />
                  <SortTh
                    colKey="followers" sort={tableSort} onSort={onSort}
                    title="A live total, not a period figure — how many followers the channel has right now. The period filter drives Views, Engagements and Reach."
                    label={<>Followers <span className="text-ds-t4 font-semibold">(now)</span></>}
                  />
                  <SortTh label={`Views ${sfx}`} colKey="views" sort={tableSort} onSort={onSort} />
                  <SortTh label={`Engagements ${sfx}`} colKey="engagements" sort={tableSort} onSort={onSort} />
                  <SortTh
                    label={`Reach ${sfx}`} colKey="reach" sort={tableSort} onSort={onSort}
                    title={isRangeMode
                      ? "No reach for a custom range: reach counts unique people, days cannot be added without double-counting, and Meta publishes no unique-people figure for arbitrary spans."
                      : "Distinct accounts that saw content at least once — Meta now calls this \u201cviewers\u201d."}
                  />
                  <SortTh
                    label={`Revenue ${sfx}`} colKey="revenue" sort={tableSort} onSort={onSort}
                    title="Approximate earnings for the period, as Meta reports them. Facebook only — Instagram publishes no earnings metric."
                  />
                  <SortTh label="Profile views" colKey="profileViews" sort={tableSort} onSort={onSort} />
                  <SortTh label="Posts" colKey="posts" sort={tableSort} onSort={onSort} pad="px-5" />
                </tr>
              </thead>
              <tbody>
                {sortedChannels.map((c: MetaChannel) => {
                  const open = expanded === c.id;
                  return (
                    <Fragment key={c.id}>
                      <tr onClick={() => setExpanded(open ? null : c.id)}
                        className={`border-b border-[color:var(--hx-101E29)] hover:bg-[color:var(--hx-0B1824)] cursor-pointer text-[12.5px] ${open ? "bg-[color:var(--hx-0A1620)]" : ""}`}>
                        {manageMode && (
                          <td className="pl-5 pr-1 py-[11px]" onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              aria-label={`Select ${c.name}`}
                              checked={checkedIds.has(c.id)}
                              onChange={(e) => setCheckedIds((cur) => {
                                const next = new Set(cur);
                                if (e.target.checked) next.add(c.id); else next.delete(c.id);
                                return next;
                              })}
                              className="h-3.5 w-3.5 accent-[color:var(--hx-E9BD62)]"
                            />
                          </td>
                        )}
                        <td className="px-6 py-[11px]">
                          <div className="flex items-center gap-2.5 min-w-0">
                            {open ? <ChevronDown className="h-3.5 w-3.5 text-ds-t3 shrink-0" />
                                  : <ChevronRight className="h-3.5 w-3.5 text-ds-t3 shrink-0" />}
                            <span
                              aria-label={c.platform === "facebook" ? "Facebook" : "Instagram"}
                              className={`h-6 w-6 rounded-[6px] grid place-items-center shrink-0 text-[8.5px] font-extrabold border ${c.platform === "facebook"
                                ? "bg-ds-blue/[.12] border-ds-blue/30 text-ds-blue"
                                : "bg-ds-ig/[.12] border-ds-ig/30 text-ds-ig"}`}
                            >
                              {c.platform === "facebook" ? "FB" : "IG"}
                            </span>
                            <span className="font-semibold text-ds-text truncate max-w-[240px]">{c.name}</span>
                            {c.username && <span className="text-[11px] text-ds-t3 truncate">@{c.username}</span>}
                            {/* Straight through to the channel on Meta. ⚠️ stopPropagation is
                                load-bearing — the whole <tr> is a click-to-expand target, so
                                without it opening the profile would also toggle the drill-down
                                behind the new tab. Bounded 12px icon, so shrink-0 is safe. */}
                            {channelHref(c) && (
                              <a
                                href={channelHref(c)!}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                title={`Open ${c.name} on ${c.platform === "facebook" ? "Facebook" : "Instagram"}`}
                                aria-label={`Open ${c.name} on ${c.platform === "facebook" ? "Facebook" : "Instagram"}`}
                                className="shrink-0 text-ds-t3 hover:text-ds-gold transition-colors"
                              >
                                <ExternalLink className="h-3 w-3" />
                              </a>
                            )}
                            {/* Partial-coverage disclosure: this channel's stored daily
                                history spans only part of the selected range, so its sums
                                cover those days only. Bounded text (max 8 chars), so
                                shrink-0 is safe here — the documented trap is shrink-0 on
                                UNBOUNDED text. */}
                            {isRangeMode && c.rangeDays != null && (c.coveredDays ?? 0) < c.rangeDays && (
                              <span
                                title={`Stored history covers ${c.coveredDays ?? 0} of the ${c.rangeDays} days in this range. The missing days predate this channel's daily history, so its figures here are sums over the covered days only.`}
                                className="text-[9px] text-[color:var(--hx-FBBF24)] border border-[var(--hx-FBBF24)]/30 bg-[var(--hx-FBBF24)]/[.08] rounded-full px-1.5 py-px shrink-0"
                              >
                                {c.coveredDays ?? 0}/{c.rangeDays}d
                              </span>
                            )}
                            {/* The mark means "the LATEST refresh attempt failed" — any
                                figures shown are the last successful fetch, which the sync
                                deliberately keeps (upsertWindowMetric writes only
                                {fetchedAt, error} on failure, so prior values survive). Say
                                that, or the triangle reads as "this row's data is wrong",
                                which is the opposite of what it means.
                                ⚠️ It must NOT promise the problem will clear itself. Most of
                                these are Meta's transient (#2), which the sync now retries and
                                which does clear — but a permission failure (the connected
                                account lost admin rights on the Page) is permanent and no
                                number of retries fixes it. Telling that reader "it retries
                                automatically" would send them away from the one action that
                                actually resolves it. So: state the re-attempt, and say what
                                PERSISTENCE means. True in both cases, and true for a window
                                that has never once succeeded — hence "any figures shown". */}
                            {c.metricsError && (
                              <span title={`This channel's most recent ${sfx} refresh failed, so any figures shown are from the last successful sync. The next sync re-attempts it (roughly every 3 hours); if the mark persists across syncs, the connected Meta account has most likely lost admin access to this channel and someone needs to restore it. Meta's reply: ${c.metricsError}`}>
                                <AlertTriangle className="h-3 w-3 text-[color:var(--hx-FBBF24)] shrink-0" />
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-2 py-[11px] text-right font-bold text-ds-text whitespace-nowrap">
                          {fmtMetric(c.followers)}
                          {/* Only rendered when an API baseline actually spans the period.
                              A 0 here would claim "no growth" when the truth is "no history
                              yet" — so absence stays absent. */}
                          {c.followerDelta !== null && c.followerDelta !== undefined && (
                            <span
                              className={`block font-normal text-[10.5px] ${
                                c.followerDelta > 0 ? "text-ds-teal"
                                : c.followerDelta < 0 ? "text-ds-redsoft"
                                : "text-ds-t3"}`}
                            >
                              {/* ⚠️ Labelled from the delta's OWN span, not from the
                                  selected window. Most channels' API follower history
                                  starts later than a 28-day window reaches, so this
                                  row may genuinely be a 5-day change — saying "28d"
                                  would understate growth while sounding authoritative.
                                  Falls back to the window only if the API omits the
                                  span (an older response). */}
                              {c.followerDelta > 0 ? "+" : ""}{fmtMetric(c.followerDelta)} ·{" "}
                              {c.followerDeltaDays == null
                                ? sfx
                                : c.followerDeltaDays === 1
                                  ? "24h"
                                  : `${c.followerDeltaDays}d`}
                            </span>
                          )}
                        </td>
                        <td className="px-2 py-[11px] text-right text-ds-t5 whitespace-nowrap">{fmtMetric(c.views28d)}</td>
                        <td className="px-2 py-[11px] text-right text-ds-t5 whitespace-nowrap">{fmtMetric(c.engagements28d)}</td>
                        <td className="px-2 py-[11px] text-right text-ds-t5 whitespace-nowrap">{fmtMetric(c.reach28d)}</td>
                        <td className="px-2 py-[11px] text-right text-ds-t5 whitespace-nowrap">
                          {hideRevenue ? <span className="text-ds-t3">•••</span> : fmtMoney(c.earningsCents)}
                        </td>
                        <td className="px-2 py-[11px] text-right text-ds-t5 whitespace-nowrap">{fmtMetric(c.profileViews28d)}</td>
                        <td className="px-6 py-[11px] text-right text-ds-t2 whitespace-nowrap">{fmtMetric(c.posts)}</td>
                      </tr>
                      {open && (
                        <tr>
                          {/* ⚠️ colSpan tracks the DYNAMIC column count — Manage adds a
                              checkbox column, and a stale colSpan silently misaligns
                              every cell below it (the documented drill-down trap). */}
                          <td colSpan={manageMode ? 9 : 8} className="p-0">
                            <ChannelExtras c={c} sfx={sfx} />
                            <ChannelAudience assetId={c.id} />
                            <ChannelPosts assetId={c.id} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}

      {live.length > 0 && (
        <p className="px-6 py-4 text-[11px] text-ds-t3 leading-[1.6] border-t border-ds-line bg-[color:var(--hx-0A1620)] [text-wrap:pretty]">
          Figures cover the selected period and come straight from Meta — every channel here
          is one the connected account administers, so nothing on this tab is scraped or
          hand-entered. Views and reach use Meta&apos;s current metrics, which replaced
          impressions when Meta retired that family across the API. A dash means Meta
          publishes no value for that metric on that platform — not a zero and not missing
          data. Profile views mean Page views on Facebook and profile visits on Instagram.
          <strong className="font-medium text-ds-t2">Views</strong> counts how many
          times content was shown or played, including repeat views by the same person.
          <strong className="font-medium text-ds-t2"> Reach</strong> counts how many
          distinct accounts saw it at least once — Meta&apos;s own name for it is now
          &ldquo;viewers&rdquo;. So views is normally the larger of the two, and the gap
          widens over a longer period because the same person sees more posts.
          <strong className="font-medium text-ds-t2"> Followers</strong> is a live
          total and does not move with the period; the small figure beneath it is the change
          across the selected one. Facebook reports its true daily follower count, so that
          change is measured directly. Instagram publishes no such history — its change is
          Meta&apos;s own follows-minus-unfollows for the period, which is very close but not
          identical, and is unavailable over 24 hours.
          {throughDay && (
            <>
              <strong className="font-medium text-ds-t2">Figures run through{" "}
              {throughDay}</strong>
              , the most recent completed day Meta has published. Facebook&apos;s days run
              midnight-to-midnight Pacific time and Instagram&apos;s UTC, so &ldquo;Yesterday&rdquo;
              is Meta&apos;s last closed day, not necessarily your local calendar&apos;s, and it
              advances once a day at the first refresh after Pacific midnight (about 12:30 PM IST,
              1:30 PM in winter). Every figure here is the exact value Meta&apos;s API returns;
              Meta itself calls earnings &ldquo;approximate&rdquo; and notes its app and the API can
              differ slightly, and the app may bucket a day by a different time zone — so a small
              gap against the app on a given day is expected, not a lost or wrong number.
              {(ch?.erroredChannels ?? 0) > 0 && (
                <> {ch!.erroredChannels} channel{ch!.erroredChannels === 1 ? "" : "s"} could not
                refresh and still show their last good figures — look for the warning mark beside
                the name; that date is theirs, not this page&apos;s.</>
              )}{" "}
            </>
          )}
          Click a channel to see its recent posts.{" "}
          <strong className="font-medium text-ds-t2">Periods:</strong>{" "}
          <strong className="font-medium text-ds-t2">Today (so far)</strong> is a
          partial day refreshed every few hours: Instagram&apos;s day starts at UTC midnight
          and Facebook&apos;s at Pacific midnight
          {ch?.dayStarts ? <> ({fmtClock(ch.dayStarts.instagram)} and {fmtClock(ch.dayStarts.facebook)} your time)</> : null},
          so an afternoon visit sees only a few hours of Facebook — revenue included — and a
          dash means Meta has not published a figure yet. Yesterday / 7d / 28d are
          Meta&apos;s own live windows, ending on the most recent day it has closed and
          published (Pacific for Facebook, UTC for Instagram). Months and
          custom ranges are exact sums of stored per-day history — precise for views,
          engagements, profile views and revenue, which add up day by day. Reach is the
          exception on those: it counts unique people, days cannot be added without
          double-counting repeat visitors, and Meta publishes no unique-people figure for an
          arbitrary span — so a custom range honestly shows a dash instead. Daily history
          reaches back as far as Meta serves it (about two years for Facebook, about a year
          for Instagram, less for newer metrics); channels whose history covers only part of
          a selected range carry a coverage chip saying exactly how much.
        </p>
      )}
    </section>
  );
}
