"use client";
import { useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { Topstrip } from "@/components/portal-topstrip";
import { Avatar, Button, Empty, Skeleton, StatusBadge, Tag, FormatPill } from "@/components/portal-shared";
import { Icon } from "@/components/portal-icons";
import type { StatusKey } from "@/lib/portal-store";
import { useClientSocialAccount, type SocialAccountDetail, type Num } from "@/lib/hooks/use-social-accounts";
import { formatStatus } from "@dashmani/shared";
import { ApiError } from "@/lib/api";

// Chart mark colour: a lighter step of the brand indigo. #403CFA itself is 2.99:1 on the
// surface (below 3:1); #7B78FF passes the dark-mode validator (dataviz validate_palette.js).
const MARK = "#7B78FF";

/* ── formatting ─────────────────────────────────────────────────────────── */

const nf = new Intl.NumberFormat("en-IN");
/** "—" for a value the platform did not publish. Never a fabricated 0. */
function n(v: Num | undefined): string {
  return v == null ? "—" : nf.format(v);
}
function compact(v: Num | undefined): string {
  if (v == null) return "—";
  const a = Math.abs(v);
  if (a >= 10_000_000) return `${(v / 10_000_000).toFixed(a >= 100_000_000 ? 0 : 1)}Cr`;
  if (a >= 100_000) return `${(v / 100_000).toFixed(a >= 1_000_000 ? 0 : 1)}L`;
  if (a >= 1_000) return `${(v / 1_000).toFixed(a >= 10_000 ? 0 : 1)}K`;
  return nf.format(v);
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A YYYY-MM-DD calendar day → "3 Dec 2026" (no time-zone conversion: it is already a day). */
function day(key: string | null | undefined, withYear = true): string {
  if (!key) return "—";
  const [y, m, d] = key.slice(0, 10).split("-").map(Number);
  return `${d} ${MONTHS[m - 1]}${withYear ? ` ${y}` : ""}`;
}
/** An instant → the viewer's local (IST for our clients) day and time. */
function when(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  const h = d.getHours();
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${((h + 11) % 12) + 1}:${mm} ${h < 12 ? "am" : "pm"}`;
}
function rupees(paise: number): string {
  return `₹${nf.format(Math.round(paise / 100))}`;
}

const remapStatus = (raw: string | undefined): StatusKey => {
  switch (raw) {
    case "ACTIVE": case "PAUSED": case "COMPLETED": case "ARCHIVED": case "DRAFT":
    case "APPROVED": case "SCHEDULED": case "PUBLISHED": case "REJECTED": case "FAILED":
      return raw;
    case "PENDING_APPROVAL": case "IN_REVIEW": return "PENDING";
    case "REVISION_REQUESTED": return "REVISION";
    default: return "DRAFT";
  }
};

/* ── building blocks ────────────────────────────────────────────────────── */

function Card({ title, sub, right, children }: { title: string; sub?: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="bg-surface border border-border rounded-lg min-w-0">
      <div className="px-4 min-h-11 py-2 border-b border-rule flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-ink">{title}</h3>
          {sub && <p className="text-[11px] text-ink-3 mt-0.5">{sub}</p>}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="bg-surface border border-border rounded-lg px-4 py-3 min-w-0">
      <div className="text-[10.5px] uppercase tracking-wider font-bold text-ink-3">{label}</div>
      <div className="text-[22px] font-extrabold text-ink tabular-nums mt-1 truncate">{value}</div>
      {hint && <div className="text-[11px] text-ink-3 mt-0.5 truncate">{hint}</div>}
    </div>
  );
}

function Muted({ children }: { children: ReactNode }) {
  return <p className="text-[12.5px] text-ink-3 px-4 py-3">{children}</p>;
}

/** One-series line chart with a hover crosshair. Values are also listed in the caption row. */
function LineChart({ points, label }: { points: { key: string; value: number }[]; label: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 640, H = 180, PX = 8, PT = 14, PB = 22;
  if (points.length < 2) return <Muted>Not enough history yet — we record this once a day.</Muted>;
  const vals = points.map((p) => p.value);
  let min = Math.min(...vals), max = Math.max(...vals);
  if (min === max) { min -= 1; max += 1; }
  const pad = (max - min) * 0.1;
  min -= pad; max += pad;
  const x = (i: number) => PX + (i / (points.length - 1)) * (W - PX * 2);
  const y = (v: number) => PT + (1 - (v - min) / (max - min)) * (H - PT - PB);
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
  const h = hover ?? points.length - 1;
  return (
    <div className="px-4 pt-3 pb-2">
      <div className="flex items-baseline justify-between text-[12px] mb-1">
        <span className="text-ink-3">{day(points[h].key)}</span>
        <span className="text-ink font-bold tabular-nums">{n(points[h].value)} {label}</span>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-[180px] touch-none"
        role="img"
        aria-label={`${label} from ${day(points[0].key)} (${n(points[0].value)}) to ${day(points[points.length - 1].key)} (${n(points[points.length - 1].value)})`}
        onPointerMove={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const rel = ((e.clientX - r.left) / r.width) * W;
          const i = Math.round(((rel - PX) / (W - PX * 2)) * (points.length - 1));
          setHover(Math.max(0, Math.min(points.length - 1, i)));
        }}
        onPointerLeave={() => setHover(null)}
      >
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={f} x1={PX} x2={W - PX} y1={PT + f * (H - PT - PB)} y2={PT + f * (H - PT - PB)} stroke="rgba(255,255,255,0.07)" strokeWidth={1} />
        ))}
        <path d={d} fill="none" stroke={MARK} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        <line x1={x(h)} x2={x(h)} y1={PT} y2={H - PB} stroke="rgba(255,255,255,0.25)" strokeWidth={1} />
        <circle cx={x(h)} cy={y(points[h].value)} r={4.5} fill={MARK} stroke="#0d0d12" strokeWidth={2} />
        <text x={PX} y={H - 6} fill="#8a8a96" fontSize={11}>{day(points[0].key, false)}</text>
        <text x={W - PX} y={H - 6} fill="#8a8a96" fontSize={11} textAnchor="end">{day(points[points.length - 1].key, false)}</text>
      </svg>
    </div>
  );
}

/** One-series daily bar chart with a per-bar hover readout. Missing days stay gaps (never 0). */
function DailyBars({ points, label }: { points: { key: string; value: Num }[]; label: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const present = points.filter((p) => p.value != null);
  if (present.length === 0) return <Muted>No daily {label.toLowerCase()} reported yet.</Muted>;
  const max = Math.max(...present.map((p) => p.value as number), 1);
  const W = 640, H = 150, PT = 8, PB = 22, gap = 2;
  const bw = (W - gap * (points.length - 1)) / points.length;
  const h = hover ?? points.length - 1;
  return (
    <div className="px-4 pt-3 pb-2">
      <div className="flex items-baseline justify-between text-[12px] mb-1">
        <span className="text-ink-3">{day(points[h].key)}</span>
        <span className="text-ink font-bold tabular-nums">{n(points[h].value)} {label.toLowerCase()}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-[150px]" role="img" aria-label={`Daily ${label.toLowerCase()}, last ${points.length} days`} onPointerLeave={() => setHover(null)}>
        {points.map((p, i) => {
          const bh = p.value == null ? 0 : Math.max(((p.value as number) / max) * (H - PT - PB), 2);
          const bx = i * (bw + gap);
          return (
            <g key={p.key} onPointerEnter={() => setHover(i)}>
              <rect x={bx} y={0} width={bw + gap} height={H - PB} fill="transparent" />
              {bh > 0 && <rect x={bx} y={H - PB - bh} width={bw} height={bh} rx={Math.min(4, bw / 2)} fill={MARK} opacity={hover == null || hover === i ? 1 : 0.55} />}
            </g>
          );
        })}
        <text x={0} y={H - 6} fill="#8a8a96" fontSize={11}>{day(points[0].key, false)}</text>
        <text x={W} y={H - 6} fill="#8a8a96" fontSize={11} textAnchor="end">{day(points[points.length - 1].key, false)}</text>
      </svg>
    </div>
  );
}

function Breakdown({ title, rows }: { title: string; rows: { bucket: string; value: number }[] }) {
  if (!rows.length) return null;
  const total = rows.reduce((s, r) => s + r.value, 0) || 1;
  const max = Math.max(...rows.map((r) => r.value), 1);
  const label = (b: string) => (b === "M" ? "Men" : b === "F" ? "Women" : b === "U" ? "Unspecified" : b);
  return (
    <div className="min-w-0">
      <div className="text-[10.5px] uppercase tracking-wider font-bold text-ink-3 mb-2">{title}</div>
      <ul className="space-y-1.5">
        {rows.map((r) => (
          <li key={r.bucket} className="text-[12px]">
            <div className="flex justify-between gap-2"><span className="text-ink truncate">{label(r.bucket)}</span><span className="text-ink-3 tabular-nums">{nf.format(r.value)}</span></div>
            <div className="h-1.5 bg-muted mt-1"><div className="h-full" style={{ width: `${(r.value / max) * 100}%`, background: MARK }} title={`${Math.round((r.value / total) * 100)}% of the top ${rows.length}`} /></div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: Num }) {
  return (
    <div className="min-w-0">
      <div className="text-[10.5px] uppercase tracking-wider font-bold text-ink-3">{label}</div>
      <div className="text-[16px] font-bold text-ink tabular-nums mt-0.5">{compact(value)}</div>
    </div>
  );
}

/* ── sections ───────────────────────────────────────────────────────────── */

function ChannelSection({ ch }: { ch: SocialAccountDetail["channels"][number] }) {
  const kind = ch.kind === "INSTAGRAM_ACCOUNT" ? "Instagram" : "Facebook";
  const week = ch.windows.week ?? {};
  const dailyViews = ch.daily.map((d) => ({ key: d.date, value: d.views }));
  const hasDemo = ch.demographics.country.length + ch.demographics.age.length + ch.demographics.gender.length + ch.demographics.city.length > 0;
  return (
    <Card
      title={`${kind} insights · ${ch.username ? `@${ch.username}` : ch.name}`}
      sub={ch.metricsFetchedAt ? `Reported by Meta · updated ${when(ch.metricsFetchedAt)}` : "Reported by Meta"}
    >
      <div className="p-4 grid grid-cols-2 sm:grid-cols-5 gap-4 border-b border-rule">
        <Metric label="Views · 28d" value={ch.last28d.views} />
        <Metric label="Reach · 28d" value={ch.last28d.reach} />
        <Metric label="Engagement · 28d" value={ch.last28d.engagements} />
        <Metric label="Profile visits · 28d" value={ch.last28d.profileViews} />
        <Metric label="Reactions · 28d" value={ch.last28d.reactions} />
      </div>
      {(week.follows != null || week.unfollows != null || week.followerDelta != null) && (
        <div className="px-4 py-3 grid grid-cols-3 gap-4 border-b border-rule">
          <Metric label="New follows · 7d" value={week.follows ?? null} />
          <Metric label="Unfollows · 7d" value={week.unfollows ?? null} />
          <Metric label="Net change · 7d" value={week.followerDelta ?? null} />
        </div>
      )}
      <div className="border-b border-rule">
        <div className="px-4 pt-3 text-[10.5px] uppercase tracking-wider font-bold text-ink-3">Daily views · last 30 days</div>
        <DailyBars points={dailyViews} label="Views" />
      </div>
      {hasDemo ? (
        <div className="p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
          <Breakdown title="Top countries" rows={ch.demographics.country} />
          <Breakdown title="Top cities" rows={ch.demographics.city} />
          <Breakdown title="Age" rows={ch.demographics.age} />
          <Breakdown title="Gender" rows={ch.demographics.gender} />
        </div>
      ) : (
        <Muted>Meta hasn&apos;t shared follower demographics for this account (it withholds them for smaller audiences).</Muted>
      )}
    </Card>
  );
}

/* ── page ───────────────────────────────────────────────────────────────── */

export default function SocialAccountPage() {
  const { id } = useParams();
  const router = useRouter();
  const { data, isLoading, error } = useClientSocialAccount(id as string);

  const followerPoints = useMemo(
    () => (data?.growth.snapshots ?? []).filter((s) => s.followerCount != null).map((s) => ({ key: s.date, value: s.followerCount as number })),
    [data]
  );

  const back = <button onClick={() => router.back()} className="text-ink-3 hover:text-ink" aria-label="Back"><Icon.ChevLeft size={18} /></button>;

  if (isLoading) {
    return (
      <>
        <Topstrip title="Account" />
        <div className="px-6 py-5 max-w-[1200px] mx-auto w-full space-y-4">
          <Skeleton className="h-20" />
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-20" />)}</div>
          <Skeleton className="h-56" />
        </div>
      </>
    );
  }

  if (error || !data) {
    const notFound = error instanceof ApiError && error.status === 404;
    return (
      <>
        <Topstrip title="Account" />
        <div className="p-6 flex-1 grid place-items-center">
          <Empty
            icon={<Icon.X size={20} />}
            title={notFound ? "Account not found" : "Could not load this account"}
            hint={notFound ? "It isn't linked to any of your projects." : "Please try refreshing."}
            cta={<Button size="sm" onClick={() => router.push("/projects")}>Back to projects</Button>}
          />
        </div>
      </>
    );
  }

  const { account: a, growth, channels, recentPosts, content, campaignPosts, links, projects } = data;
  const isYouTube = a.platform.slug === "youtube";
  const isSnap = a.platform.slug === "snapchat";
  const views28 = channels.reduce<number | null>((s, c) => (c.last28d.views == null ? s : (s ?? 0) + c.last28d.views), null);
  const change = growth.followerChange;

  return (
    <>
      <Topstrip
        title={<span className="inline-flex items-center gap-2">{back}<span className="truncate">{a.displayName}</span></span>}
        sub={`${a.platform.name} · @${a.handle}`}
        right={<StatusBadge status={remapStatus(a.status)} />}
      />

      <div className="px-4 sm:px-6 py-5 max-w-[1200px] mx-auto w-full space-y-4">
        {/* Profile */}
        <section className="bg-surface border border-border rounded-lg p-4 flex flex-wrap items-center gap-4">
          <Avatar initial={(a.displayName || a.handle || "?").charAt(0).toUpperCase()} size="lg" />
          <div className="min-w-0 flex-1">
            <div className="text-[16px] font-bold text-ink truncate">{a.displayName}</div>
            <div className="text-[12.5px] text-ink-3 truncate">@{a.handle} · {a.platform.name}</div>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {projects.map((p) => (
                <Link key={p.id} href={`/projects/${p.id}`}><Tag>{p.name}</Tag></Link>
              ))}
            </div>
          </div>
          {a.profileUrl && (
            <a href={a.profileUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-indigo-light hover:text-ink">
              Open profile <Icon.External size={13} />
            </a>
          )}
        </section>

        {/* Headline numbers */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <Stat
            label={isYouTube ? "Subscribers" : "Followers"}
            value={compact(a.followerCount)}
            hint={a.followerCount == null ? "Not published by the platform" : a.followersRounded ? "Rounded by YouTube" : a.lastSyncedAt ? `Updated ${when(a.lastSyncedAt)}` : undefined}
          />
          <Stat
            label={`Change · ${growth.days}d`}
            value={change == null ? "—" : `${change > 0 ? "+" : ""}${compact(change)}`}
            hint={change == null ? "Needs two days of history" : `${day(followerPoints[0]?.key)} → ${day(followerPoints[followerPoints.length - 1]?.key)}`}
          />
          {isYouTube ? (
            <Stat label="Total views" value={compact(a.totalViews)} hint={a.videoCount != null ? `${nf.format(a.videoCount)} videos` : undefined} />
          ) : isSnap ? (
            <Stat label="Recent views" value={compact(a.recentViews)} hint={a.recentPostsSeen ? `${a.recentViewsCovered ?? 0} of ${a.recentPostsSeen} posts show views` : undefined} />
          ) : (
            <Stat label="Views · 28d" value={compact(views28)} hint={channels.length ? "Reported by Meta" : "Not connected to Meta insights"} />
          )}
          <Stat label="Posts tracked" value={nf.format(links.total + content.total)} hint={`${nf.format(links.total)} published links · ${nf.format(content.total)} planned`} />
        </div>

        {/* Follower history */}
        <Card title={isYouTube ? "Subscriber history" : "Follower history"} sub={`Last ${growth.days} days, one reading a day`}>
          <LineChart points={followerPoints} label={isYouTube ? "subscribers" : "followers"} />
        </Card>

        {/* Meta insights per connected Page / IG account */}
        {channels.map((ch) => <ChannelSection key={ch.id} ch={ch} />)}

        {/* Recent posts from the platform */}
        {recentPosts.length > 0 && (
          <Card title="Recent posts" sub="Latest posts on the account, with the numbers Meta reports" right={<span className="text-[11px] text-ink-3">{recentPosts.length}</span>}>
            <div className="p-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {recentPosts.map((p) => (
                <a key={p.id} href={p.permalink ?? undefined} target="_blank" rel="noopener noreferrer" className="flex gap-3 p-2 border border-rule hover:bg-muted/40 transition-colors min-w-0">
                  {p.thumbnailUrl ? (
                    <img src={p.thumbnailUrl} alt="" className="h-16 w-16 object-cover shrink-0 bg-muted" loading="lazy" />
                  ) : (
                    <div className="h-16 w-16 bg-muted grid place-items-center shrink-0 text-ink-4"><Icon.Image size={18} /></div>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="text-[11px] text-ink-3">{when(p.postedAt)}{p.mediaType ? ` · ${formatStatus(p.mediaType)}` : ""}</div>
                    <div className="text-[12.5px] text-ink line-clamp-2 mt-0.5">{p.caption || <span className="text-ink-4">No caption</span>}</div>
                    <div className="text-[11px] text-ink-3 mt-1 tabular-nums">
                      {p.metricsStatus === "pending" ? "Numbers not measured yet" : `${compact(p.views)} views · ${compact(p.likes)} likes · ${compact(p.comments)} comments`}
                    </div>
                  </div>
                </a>
              ))}
            </div>
          </Card>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Planned / scheduled content from the client's projects */}
          <Card title="Content for this account" sub={Object.entries(content.byStatus).map(([s, c]) => `${c} ${formatStatus(s).toLowerCase()}`).join(" · ") || undefined} right={<span className="text-[11px] text-ink-3">{content.total}</span>}>
            {content.posts.length === 0 ? <Muted>No content planned for this account yet.</Muted> : (
              <ul>
                {content.posts.map((c, i) => (
                  <li key={c.id} className={i < content.posts.length - 1 ? "border-b border-rule" : ""}>
                    <Link href={`/content/${c.id}`} className="px-4 py-2.5 flex items-center gap-3 hover:bg-muted/40 transition-colors">
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-medium text-ink truncate">{c.title}</div>
                        <div className="text-[11px] text-ink-3 truncate">
                          {c.publishedAt ? `Published ${when(c.publishedAt)}` : c.scheduledAt ? `Scheduled ${when(c.scheduledAt)}` : `Created ${when(c.createdAt)}`} · {c.project.name}
                        </div>
                      </div>
                      {c.format && <FormatPill format={c.format} />}
                      <StatusBadge status={remapStatus(c.status)} />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          {/* Campaign bookings on this account */}
          <Card title="Campaign posts" sub="Posts you booked on this account" right={<span className="text-[11px] text-ink-3">{campaignPosts.length}</span>}>
            {campaignPosts.length === 0 ? <Muted>No campaign posts booked on this account.</Muted> : (
              <ul>
                {campaignPosts.map((c, i) => (
                  <li key={c.id} className={`px-4 py-2.5 flex items-center gap-3 ${i < campaignPosts.length - 1 ? "border-b border-rule" : ""}`}>
                    <div className="min-w-0 flex-1">
                      <Link href={`/campaigns/${c.campaign.id}`} className="text-[13px] font-medium text-ink truncate hover:underline block">{c.campaign.name}</Link>
                      <div className="text-[11px] text-ink-3 truncate">
                        {c.postedAt ? `Posted ${when(c.postedAt)}` : c.campaign.launchFrom ? `${day(c.campaign.launchFrom)} – ${day(c.campaign.launchTo)}` : formatStatus(c.status)} · {rupees(c.pricePaise)}
                      </div>
                    </div>
                    <FormatPill format={c.format.toUpperCase()} />
                    {c.permalink && <a href={c.permalink} target="_blank" rel="noopener noreferrer" className="text-indigo-light hover:text-ink" aria-label="Open post"><Icon.External size={14} /></a>}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>

        {/* Published links our team reported, with their latest numbers */}
        <Card title="Published posts" sub={`Links our team posted on this account${links.total > links.items.length ? ` · latest ${links.items.length} of ${nf.format(links.total)}` : ""}`} right={<span className="text-[11px] text-ink-3">{nf.format(links.total)}</span>}>
          {links.items.length === 0 ? <Muted>No published posts recorded yet.</Muted> : (
            <div className="overflow-x-auto">
              <table className="w-full text-[12.5px]">
                <thead>
                  <tr className="text-left text-[10.5px] uppercase tracking-wider text-ink-3 border-b border-rule">
                    <th className="px-4 py-2 font-bold">Posted</th>
                    <th className="px-2 py-2 font-bold">Post</th>
                    <th className="px-2 py-2 font-bold text-right">Views</th>
                    <th className="px-2 py-2 font-bold text-right">Likes</th>
                    <th className="px-2 py-2 font-bold text-right">Comments</th>
                    <th className="px-4 py-2 font-bold text-right">Shares</th>
                  </tr>
                </thead>
                <tbody>
                  {links.items.map((l) => (
                    <tr key={l.id} className="border-b border-rule last:border-0 hover:bg-muted/40">
                      <td className="px-4 py-2 text-ink-3 whitespace-nowrap">{day(l.postedOn)}</td>
                      <td className="px-2 py-2 max-w-[340px]">
                        <a href={l.url ?? undefined} target="_blank" rel="noopener noreferrer" className="text-ink hover:underline truncate block">{l.description || l.url}</a>
                      </td>
                      <td className="px-2 py-2 text-right tabular-nums text-ink">{n(l.views)}</td>
                      <td className="px-2 py-2 text-right tabular-nums text-ink">{n(l.likes)}</td>
                      <td className="px-2 py-2 text-right tabular-nums text-ink">{n(l.comments)}</td>
                      <td className="px-4 py-2 text-right tabular-nums text-ink">{n(l.shares)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <p className="text-[11px] text-ink-4 px-1">
          “—” means the platform didn&apos;t publish that number. Linked since {day(a.connectedSince)}.
        </p>
      </div>
    </>
  );
}
