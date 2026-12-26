"use client";
import { useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import useSWR from "swr";
import { ChevronLeft, Copy, Download, ExternalLink, Mail } from "lucide-react";
import { apiFetch, API_BASE } from "@/lib/api";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { CAMPAIGN_TYPE_LABELS, CAMPAIGN_TYPE_SHORT, postingWhen, type CampaignType } from "@dashmani/shared/src/validators/campaign";
import { TRACKED_LINK_PLACEHOLDER, couponProblem, landingUrlProblem, postText } from "@dashmani/shared/src/campaign/links";
import {
  copyText, errorText, measuredAfterText, mpFetch, type ItemLink, type ItemPostText, type StaffBookingTracking, type StaffItemStats,
} from "@/lib/marketplace";
import { CopyButton } from "@/components/marketplace-ui";
import {
  BTN_GHOST, BTN_GOLD, BTN_RED, CARD, INPUT, ITEM_STATUS, ErrorBar, PageHead, PlatformDot, StatusPill, compact, fmtDate, fmtWhen, rupees,
} from "../_ds";

type Item = {
  id: string; platform: string; format: string; accountName: string; accountHandle: string | null; pricePaise: number;
  audioAddonPaise: number; status: string; nextAttemptAt: string | null; attempts: number; permalink: string | null; postedAt: string | null; lastError: string | null;
  /** Per-account text: null = the booking's. superTextOverride "" = no overlay on this account. */
  captionOverride: string | null; hashtagsOverride: string[]; superTextOverride: string | null; superTextStyleOverride: string | null;
  /** Creator pages ("creator_asset"): the creator accepts each post; payout is what we pay them. */
  targetType?: string; creatorPayoutPaise?: number | null; creatorRespondBy?: string | null; creatorDecidedAt?: string | null; creatorDeclineReason?: string | null;
  /** This account's tracked link, its clicks and its code (null until it can be used). */
  link?: ItemLink | null;
  /** The post-results job's numbers for this post (staff also see why it couldn't measure). */
  stats?: StaffItemStats | null;
  /** What to post on this account: its caption with the tracking line. */
  postText?: ItemPostText;
};
type ItemFiles = { itemId: string; custom: boolean; files: Array<{ mediaId: string; kind: string; role: string; status: string; url: string | null }> };
type Booking = {
  id: string; name: string; brand: string; objective: string | null; status: string; format: string | null;
  campaignType: string; audioIntegration: boolean; audioTrack: string | null;
  autoPublish?: { enabled: boolean; dueAt: string };
  launchFrom: string | null; launchTo: string | null; postTiming?: string | null; postAt?: string | null; caption: string | null; hashtags: string[]; userTags: string[];
  collaborators: string[]; superText: string | null; superTextStyle: string | null; totalPaise: number | null;
  reviewNote: string | null; paidAt: string | null; deliveredAt: string | null;
  client: { companyName: string; contactName: string; email: string; phone: string | null };
  media: Array<{ id: string; kind: string; role: string; originalName: string; bytes: number; durationMs: number | null; width: number | null; height: number | null; renderStatus: string; renderError: string | null }>;
  items: Item[];
  payments: Array<{ id: string; razorpayOrderId: string; razorpayPaymentId: string | null; amountPaise: number; refundedPaise: number; status: string; createdAt: string }>;
  events: Array<{ id: string; actorType: string; fromStatus: string | null; toStatus: string | null; note: string | null; createdAt: string }>;
  /** The brand's landing link and campaign code (null when neither was set). */
  tracking?: StaffBookingTracking | null;
  /** The link staff turned off (and when), so it can be turned back on. */
  linksTurnedOff?: { landingUrl: string; at: string | null } | null;
};
type MediaUrls = { media: Array<{ id: string; kind: string; role: string; renderStatus: string; preview: string; original: string }>; items: ItemFiles[] };

const unwrap = <T,>(u: string) => apiFetch<{ data: T }>(u).then((r) => r.data);

export default function CampaignBookingDetail() {
  const { id } = useParams<{ id: string }>();
  const { data: b, error, mutate } = useSWR<Booking>(`/admin/campaigns/${id}`, unwrap);
  const { data: urls } = useSWR<MediaUrls>(b ? `/admin/campaigns/${id}/media-urls` : null, unwrap, { revalidateOnFocus: false });
  usePageTitle(b?.name ?? "Campaign");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [info, setInfo] = useState("");

  const act = async (key: string, path: string, body?: unknown, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(key);
    setErr("");
    setInfo("");
    try {
      const r = await apiFetch<{ data: Booking & { refundError?: string | null } }>(path, { method: "POST", body: body ? JSON.stringify(body) : undefined });
      if (r.data?.refundError) setErr(`Rejected, but the refund failed: ${r.data.refundError}. Retry from Razorpay.`);
      await mutate();
      return true;
    } catch (e: any) {
      setErr(e.message || "That didn't work.");
      return false;
    } finally {
      setBusy(null);
    }
  };

  if (error && !b) return <div className="pt-8"><ErrorBar message={error.message || "Couldn't load this booking."} /></div>;
  if (!b) return <div className="pt-8 text-ds-t3 text-[13px]">Loading…</div>;

  const reviewable = b.status === "paid_pending_review";
  const rejectable = ["paid_pending_review", "changes_requested", "approved"].includes(b.status);
  const postable = ["approved", "publishing", "completed", "partially_published"].includes(b.status);
  const captured = b.payments.filter((p) => p.razorpayPaymentId);
  // Submitted without online payment (offline mode): no payment row, yet past the pay step.
  // Rejecting / refunding such a booking changes no money online — staff settle by hand.
  const offline = b.payments.length === 0 && !["draft", "awaiting_payment"].includes(b.status);
  const autoOn = !!b.autoPublish?.enabled;
  const queuedItems = b.items.filter((i) => i.status === "queued");
  const toPostItems = b.items.filter((i) => i.status === "manual_pending");
  const nextAuto = queuedItems.map((i) => i.nextAttemptAt).filter((x): x is string => Boolean(x)).sort()[0] ?? null;
  // launchAt() returns "now" once the window start has passed — then approving posts straight away.
  const dueLater = !!b.autoPublish?.dueAt && new Date(b.autoPublish.dueAt).getTime() > Date.now() + 60_000;

  return (
    <div className="pb-10">
      <Link href="/campaigns" className="mt-6 inline-flex items-center gap-1 text-[12.5px] text-ds-t3 hover:text-ds-text"><ChevronLeft className="h-4 w-4" />All bookings</Link>
      <PageHead
        title={b.name}
        sub={<>{b.client.companyName} · {b.brand} · {CAMPAIGN_TYPE_SHORT[b.campaignType as CampaignType] ?? b.campaignType} · {b.format ?? "—"}{b.audioIntegration ? " + song audio" : ""} · go live {b.postTiming === "now" ? "as soon as approved" : postingWhen(b) ?? "—"}</>}
        right={<StatusPill status={b.status} />}
      />

      <div className="grid gap-4 mb-4">
        {err && <ErrorBar message={err} onClose={() => setErr("")} />}
        {info && <div className="px-3.5 py-2.5 rounded-[8px] bg-[rgba(0,215,160,.08)] border border-[rgba(0,215,160,.3)] text-ds-teal text-[12.5px]">{info}</div>}
        {postable && queuedItems.length > 0 && (autoOn ? (
          <div className="px-3.5 py-2.5 rounded-[8px] bg-[rgba(35,139,255,.08)] border border-[rgba(35,139,255,.3)] text-[#7DB8FF] text-[12.5px]">
            {queuedItems.length === 1 ? "1 account posts" : `${queuedItems.length} accounts post`} automatically through the Meta / YouTube API
            {nextAuto && new Date(nextAuto) > new Date() ? <> — next on <strong>{fmtWhen(nextAuto)}</strong></> : " — now"}.
            {" "}Press <strong>Publish now</strong> on an account to post it sooner.
          </div>
        ) : (
          <div className="px-3.5 py-2.5 rounded-[8px] bg-[rgba(233,189,98,.08)] border border-[rgba(233,189,98,.35)] text-ds-gold text-[12.5px]">
            Auto-publishing is switched off, so {queuedItems.length === 1 ? "the account" : `the ${queuedItems.length} accounts`} marked Auto-publish will not post by themselves. Press <strong>Post by hand instead</strong> on each, then post it and paste the link.
          </div>
        ))}
        {postable && toPostItems.length > 0 && (
          <div className="px-3.5 py-2.5 rounded-[8px] bg-[rgba(233,189,98,.08)] border border-[rgba(233,189,98,.35)] text-ds-gold text-[12.5px]">
            {toPostItems.length === 1 ? "1 account needs" : `${toPostItems.length} accounts need`} a person to post {toPostItems.length === 1 ? "it" : "them"}: download that account&apos;s file, post it on the page, then paste the post&apos;s link and press <strong>Mark posted</strong>. Each account says why it can&apos;t post automatically. The client is emailed when you mark it posted.
          </div>
        )}
      </div>

      <div className="grid gap-4 lg:grid-cols-[1.35fr_1fr]">
        <div className="grid gap-4 content-start">
          <section className={`${CARD} p-5`}>
            <h2 className="text-[15px] font-semibold text-ds-text mb-3">Creative</h2>
            <div className="flex gap-3 overflow-x-auto pb-1">
              {b.media.map((m) => {
                const u = urls?.media.find((x) => x.id === m.id);
                return (
                  <div key={m.id} className="shrink-0 w-[200px]">
                    <div className="relative aspect-[9/16] rounded-[12px] bg-ds-inset overflow-hidden grid place-items-center">
                      {m.role === "thumbnail" && <span className="absolute top-2 left-2 z-10 rounded-full bg-black/70 text-white text-[10.5px] font-semibold px-2 py-0.5">Thumbnail</span>}
                      {u ? (
                        m.kind === "video" ? (
                          <video src={`${API_BASE}${u.preview}`} controls playsInline preload="metadata" className="w-full h-full object-contain" />
                        ) : (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img loading="lazy" decoding="async" src={`${API_BASE}${u.preview}`} alt={m.originalName} className="w-full h-full object-contain" />
                        )
                      ) : (
                        <span className="text-ds-t3 text-[12px]">Loading…</span>
                      )}
                    </div>
                    <div className="mt-1.5 text-[11.5px] text-ds-t3 truncate" title={m.originalName}>{m.originalName}</div>
                    <div className="text-[11.5px] text-ds-t4">
                      {m.width}×{m.height}{m.durationMs ? ` · ${Math.round(m.durationMs / 1000)}s` : ""} · {(m.bytes / 1048576).toFixed(1)} MB
                    </div>
                    <div className="text-[11.5px] mt-0.5" style={{ color: m.renderStatus === "done" ? "#00D7A0" : m.renderStatus === "failed" ? "#FB7185" : "#E9BD62" }}>
                      {m.renderStatus === "done" ? "Rendered with overlay" : m.renderStatus === "failed" ? `Render failed: ${m.renderError ?? ""}` : "Rendering…"}
                    </div>
                    {u && (
                      <div className="mt-1.5 flex gap-2 text-[12px]">
                        <a href={`${API_BASE}${u.preview}&download=1`} download className="inline-flex items-center gap-1 text-ds-gold hover:underline"><Download className="h-3.5 w-3.5" />Post file</a>
                        <a href={`${API_BASE}${u.original}`} className="inline-flex items-center gap-1 text-ds-t2 hover:underline">Original</a>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <dl className="mt-4 grid gap-2.5 text-[13px]">
              <Kv k="Campaign type" v={CAMPAIGN_TYPE_LABELS[b.campaignType as CampaignType] ?? b.campaignType} />
              {b.audioIntegration && <Kv k="Song audio" v={<span className="break-words font-semibold text-ds-gold">{b.audioTrack}</span>} />}
              {b.media.some((m) => m.role === "thumbnail") && <Kv k="Thumbnail" v={autoOn ? "Client-supplied cover image — Instagram takes it through the API; set it by hand on Facebook / YouTube." : "Client-supplied cover image — set it by hand when posting."} />}
              {b.superText && <Kv k="Overlay" v={<span className="whitespace-pre-line">{b.superText} <span className="text-ds-t4">({b.superTextStyle})</span></span>} />}
              <Kv k="Caption" v={b.caption ? <span className="whitespace-pre-line break-words">{b.caption}</span> : "—"} />
              {b.items.some((i) => i.captionOverride != null || i.superTextOverride != null) && (
                <Kv k="Per account" v={<span className="text-ds-gold">Some accounts have their own caption or overlay — see each account below and use ITS post files.</span>} />
              )}
              {b.hashtags.length > 0 && <Kv k="Hashtags" v={b.hashtags.map((h) => `#${h}`).join(" ")} />}
              {b.userTags.length > 0 && <Kv k="Tag" v={b.userTags.map((h) => `@${h}`).join(" ")} />}
              {b.collaborators.length > 0 && <Kv k="Collaborators" v={b.collaborators.map((h) => `@${h}`).join(" ")} />}
              {b.objective && <Kv k="Objective" v={<span className="whitespace-pre-line">{b.objective}</span>} />}
            </dl>
          </section>

          <section className={`${CARD} overflow-hidden`}>
            <div className="px-5 pt-5 pb-3 flex items-center gap-3">
              <h2 className="text-[15px] font-semibold text-ds-text flex-1">Accounts · {rupees(b.totalPaise)}</h2>
              {["completed", "partially_published"].includes(b.status) && (
                <button
                  type="button"
                  className={BTN_GHOST}
                  disabled={busy === "resend"}
                  onClick={async () => {
                    // Its own call: the answer says whether the email really went out.
                    setBusy("resend");
                    setErr("");
                    setInfo("");
                    try {
                      const r = await apiFetch<{ data: { sent: boolean } }>(`/admin/campaigns/${b.id}/resend-delivery`, { method: "POST" });
                      if (r.data?.sent === false) setErr(`The delivery email couldn't be sent to ${b.client.email} — check the email settings, or send the links yourself.`);
                      else setInfo(`Delivery email sent to ${b.client.email}.`);
                      await mutate();
                    } catch (e: any) {
                      setErr(e.message || "That didn't work.");
                    } finally {
                      setBusy(null);
                    }
                  }}
                >
                  <Mail className="h-4 w-4" /> Resend delivery email
                </button>
              )}
            </div>
            {b.items.map((i) => (
              <ItemRow key={i.id} item={i} booking={b} files={urls?.items.find((f) => f.itemId === i.id)} bookingId={b.id} postable={postable} autoPublish={!!b.autoPublish?.enabled} offline={offline} busy={busy} act={act} />
            ))}
          </section>
        </div>

        <div className="grid gap-4 content-start">
          {(reviewable || rejectable) && (
            <section className={`${CARD} p-5`}>
              <h2 className="text-[15px] font-semibold text-ds-text mb-1">Review</h2>
              <p className="text-[12.5px] text-ds-t3 mb-3">
                {autoOn
                  ? `${dueLater ? `Approving queues each account to post automatically on ${fmtWhen(b.autoPublish?.dueAt ?? null)}, the start of the posting window.` : "The posting window has already opened, so approving starts posting through the Meta / YouTube API straight away."} Accounts the API can't post — song audio, stories, some Facebook videos — go to "To post" for someone to post by hand. A creator's page goes to that creator first: nothing is posted there until they accept.`
                  : "Auto-publishing is switched off: approving sends every network account to \"To post\" — someone posts each one by hand and pastes the link. A creator's page goes to that creator instead: they accept or decline within the time shown, then post it themselves."}
                {" "}
                {offline
                  ? `No online payment was taken — collect ${rupees(b.totalPaise)} from the client by hand. Rejecting charges nothing.`
                  : "Rejecting refunds the client in full."}
              </p>
              {reviewable && (
                <button type="button" className={`${BTN_GOLD} w-full mb-3`} disabled={!!busy} onClick={() => act("approve", `/admin/campaigns/${b.id}/approve`)}>
                  {busy === "approve" ? "Approving…" : "Approve"}
                </button>
              )}
              <label htmlFor="rv-note" className="block text-[10.5px] uppercase tracking-[.1em] font-semibold text-ds-t3 mb-1.5">Note to the client</label>
              <textarea id="rv-note" rows={3} className={`${INPUT} h-auto py-2`} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What needs to change, or why we can't run it" />
              <div className="flex gap-2 mt-2.5">
                {reviewable && (
                  <button type="button" className={`${BTN_GHOST} flex-1`} disabled={!!busy || note.trim().length < 3} onClick={async () => { if (await act("changes", `/admin/campaigns/${b.id}/request-changes`, { note })) setNote(""); }}>
                    Request changes
                  </button>
                )}
                <button
                  type="button"
                  className={`${BTN_RED} flex-1`}
                  disabled={!!busy || note.trim().length < 3}
                  onClick={async () => { if (await act("reject", `/admin/campaigns/${b.id}/reject`, { note }, offline ? `Reject this booking from ${b.client.companyName}?` : `Reject and refund ${rupees(b.totalPaise)} to ${b.client.companyName}?`)) setNote(""); }}
                >
                  {offline ? "Reject" : "Reject & refund"}
                </button>
              </div>
            </section>
          )}

          <section className={`${CARD} p-5`}>
            <h2 className="text-[15px] font-semibold text-ds-text mb-3">Client</h2>
            <dl className="grid gap-2 text-[13px]">
              <Kv k="Company" v={b.client.companyName} />
              <Kv k="Contact" v={b.client.contactName} />
              <Kv k="Email" v={<a className="text-ds-gold hover:underline break-all" href={`mailto:${b.client.email}`}>{b.client.email}</a>} />
              {b.client.phone && <Kv k="Phone" v={b.client.phone} />}
            </dl>
          </section>

          <TrackingCard b={b} onSaved={(next) => mutate(next, { revalidate: false })} />

          <section className={`${CARD} p-5`}>
            <h2 className="text-[15px] font-semibold text-ds-text mb-3">Payments</h2>
            {b.payments.length === 0 && (
              <p className="text-[13px] text-ds-t3">
                {offline ? `No online payment — submitted without the gateway. Collect ${rupees(b.totalPaise)} from the client by hand.` : "No payment yet."}
              </p>
            )}
            <ul className="grid gap-2.5">
              {b.payments.map((p) => (
                <li key={p.id} className="text-[12.5px]">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-ds-text tabular-nums">{rupees(p.amountPaise)}</span>
                    <span className="text-ds-t2">{p.status.replace(/_/g, " ")}</span>
                    {p.refundedPaise > 0 && <span className="text-ds-t3">· refunded {rupees(p.refundedPaise)}</span>}
                  </div>
                  <div className="text-ds-t4 break-all">{p.razorpayPaymentId ?? p.razorpayOrderId} · {fmtWhen(p.createdAt)}</div>
                </li>
              ))}
            </ul>
            {captured.length === 0 && b.payments.length > 0 && <p className="text-[12px] text-ds-t3 mt-2">Orders without a payment id were never paid.</p>}
          </section>

          <section className={`${CARD} p-5`}>
            <h2 className="text-[15px] font-semibold text-ds-text mb-3">History</h2>
            <ol className="grid gap-2.5">
              {b.events.map((e) => (
                <li key={e.id} className="text-[12.5px]">
                  <div className="text-ds-t5">
                    {e.toStatus ? <>→ <span className="font-semibold">{e.toStatus.replace(/_/g, " ")}</span></> : null}
                    {e.note ? <span className="text-ds-t2">{e.toStatus ? " · " : ""}{e.note}</span> : null}
                  </div>
                  <div className="text-ds-t4">{e.actorType} · {fmtWhen(e.createdAt)}</div>
                </li>
              ))}
            </ol>
          </section>
        </div>
      </div>
    </div>
  );
}

function Kv({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[96px_1fr] gap-3">
      <dt className="text-ds-t3">{k}</dt>
      <dd className="text-ds-t5 min-w-0">{v}</dd>
    </div>
  );
}

function ItemRow({ item: i, booking: b, files, bookingId, postable, autoPublish, offline, busy, act }: {
  item: Item; booking: Booking; files: ItemFiles | undefined; bookingId: string; postable: boolean; autoPublish: boolean; offline: boolean; busy: string | null;
  act: (key: string, path: string, body?: unknown, confirmText?: string) => Promise<boolean | undefined>;
}) {
  const [url, setUrl] = useState(i.permalink ?? "");
  const [editing, setEditing] = useState(false);
  const isCreator = i.targetType === "creator_asset";
  // Refundable while it hasn't gone out; a creator page that declined (or never answered) too.
  const open = ["manual_pending", "queued", "failed", "awaiting_creator", "creator_declined"].includes(i.status);
  // Recording a link is for posts someone can actually make: not while it sits with the creator.
  // A creator page the creator never accepted can't be posted by staff (the API refuses it).
  // A creator's page only after its creator accepted: a decline also has a decision time (and the
  // reason), and "Mark failed" keeps both.
  const creatorAccepted = !!i.creatorDecidedAt && !i.creatorDeclineReason;
  const postFormOpen = ["manual_pending", "failed"].includes(i.status) && !(isCreator && !creatorAccepted);
  const queued = i.status === "queued";
  const live = i.status === "posted_manual" || i.status === "published";
  const ownCaption = i.captionOverride != null;
  const ownOverlay = i.superTextOverride != null;
  const caption = ownCaption ? i.captionOverride : b.caption;
  const hashtags = ownCaption ? i.hashtagsOverride : b.hashtags;
  return (
    <div className="px-5 py-3.5 border-t border-[#132430]">
      <div className="flex flex-wrap items-center gap-2.5">
        <PlatformDot platform={i.platform} />
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-semibold text-ds-text line-clamp-2 [overflow-wrap:anywhere]" title={i.accountName}>{i.accountName}{i.accountHandle && <span className="text-ds-t3 font-normal"> @{i.accountHandle}</span>}</div>
          <div className="text-[12px] text-ds-t3">{i.platform} · {i.format} · {rupees(i.pricePaise)}{i.audioAddonPaise > 0 ? ` (incl. ${rupees(i.audioAddonPaise)} audio)` : ""}{i.postedAt ? ` · posted ${fmtWhen(i.postedAt)}` : ""}</div>
          {isCreator && (
            <div className="text-[12px] text-[#7DD3FC]">
              Creator page · payout {i.creatorPayoutPaise != null ? rupees(i.creatorPayoutPaise) : "not set"} (paid by hand)
              {i.status === "awaiting_creator" && i.creatorRespondBy ? ` · waiting for the creator until ${fmtWhen(i.creatorRespondBy)}` : ""}
              {i.creatorDecidedAt && !i.creatorDeclineReason ? ` · accepted ${fmtWhen(i.creatorDecidedAt)}` : ""}
              {i.creatorDeclineReason ? ` · declined: ${i.creatorDeclineReason}` : ""}
            </div>
          )}
          <ItemTracking link={i.link ?? null} failed={i.status === "failed"} />
          {i.stats && <ItemStatsLine stats={i.stats} postedAt={i.postedAt} />}
        </div>
        <StatusPill status={i.status} map={ITEM_STATUS} />
        {i.permalink && (
          <a href={i.permalink} target="_blank" rel="noopener noreferrer" className="text-ds-gold hover:text-ds-gold2" aria-label="Open post"><ExternalLink className="h-4 w-4" /></a>
        )}
      </div>
      {(ownCaption || ownOverlay) && (
        <dl className="mt-2 grid gap-1 text-[12px] rounded-[8px] bg-ds-inset px-3 py-2">
          {ownOverlay && (
            <div className="grid grid-cols-[72px_1fr] gap-2"><dt className="text-ds-t3">Overlay</dt><dd className="text-ds-t5 whitespace-pre-line">{i.superTextOverride ? <>{i.superTextOverride} <span className="text-ds-t4">({i.superTextStyleOverride})</span></> : <span className="text-ds-t3">none on this account</span>}</dd></div>
          )}
          {ownCaption && (
            <div className="grid grid-cols-[72px_1fr] gap-2"><dt className="text-ds-t3">Caption</dt><dd className="text-ds-t5 whitespace-pre-line break-words">{caption || <span className="text-ds-t3">(hashtags only)</span>}{hashtags.length > 0 && <span className="block text-ds-t2">{hashtags.map((h) => `#${h}`).join(" ")}</span>}</dd></div>
          )}
        </dl>
      )}
      {postable && !live && files && files.files.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
          <span className="text-ds-t3">{files.custom ? "This account's files:" : "Files:"}</span>
          {files.files.map((f, n) =>
            f.url ? (
              <a key={f.mediaId} href={`${API_BASE}${f.url}&download=1`} download className="inline-flex items-center gap-1 text-ds-gold hover:underline">
                <Download className="h-3.5 w-3.5" />{f.role === "thumbnail" ? "Thumbnail" : files.files.filter((x) => x.role !== "thumbnail").length > 1 ? `File ${n + 1}` : "Post file"}
              </a>
            ) : (
              <span key={f.mediaId} className="text-ds-t3">{f.role === "thumbnail" ? "Thumbnail" : "Post file"} · {f.status === "failed" ? "render failed" : "rendering…"}</span>
            ),
          )}
        </div>
      )}
      {queued && (
        <div className={`mt-1.5 text-[12px] ${autoPublish ? "text-ds-t2" : "text-ds-gold"}`}>
          {!autoPublish
            ? "Auto-publishing is switched off — this won't post by itself. Choose \"Post by hand instead\"."
            : i.nextAttemptAt && new Date(i.nextAttemptAt) > new Date()
              ? `Posts automatically on ${fmtWhen(i.nextAttemptAt)}`
              : "Publishing through the API now…"}
          {autoPublish && i.attempts > 0 ? ` · attempt ${i.attempts + 1} of 5` : ""}
        </div>
      )}
      {i.status === "creator_declined" && (
        <div className="mt-1.5 text-[12px] text-[#FB7185]">
          {i.creatorDeclineReason === "No answer in time" ? "The creator didn't answer in time." : `The creator declined${i.creatorDeclineReason ? `: ${i.creatorDeclineReason}` : "."}`} Refund it, or tell the client and arrange another page.
        </div>
      )}
      {i.lastError && i.status !== "refunded" && i.status !== "posted_manual" && i.status !== "creator_declined" && (
        <div className={`mt-1.5 text-[12px] ${queued ? "text-ds-t3" : i.status === "manual_pending" ? "text-ds-gold" : "text-[#FB7185]"}`}>
          {queued ? `Last try: ${i.lastError}` : i.status === "manual_pending" ? `Post by hand — ${i.lastError}` : i.lastError}
        </div>
      )}
      {postable && !queued && (postFormOpen || editing) && (
        <form
          className="mt-2.5 flex flex-col sm:flex-row gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await act(`post-${i.id}`, `/admin/campaigns/${bookingId}/items/${i.id}/posted`, { url: url.trim() })) setEditing(false);
          }}
        >
          <input className={INPUT} value={url} onChange={(e) => setUrl(e.target.value)} placeholder={`Paste the ${i.platform} post link`} aria-label="Post link" />
          <button type="submit" className={`${BTN_GOLD} shrink-0`} disabled={!!busy || !url.trim()}>{live ? "Save link" : "Mark posted"}</button>
        </form>
      )}
      {postable && (
        <div className="mt-2 flex flex-wrap gap-3 text-[12px]">
          {postFormOpen && !live && i.postText && <CopyPostText text={i.postText} />}
          {live && !editing && <button type="button" className="text-ds-t2 hover:text-ds-text" onClick={() => setEditing(true)}>Edit link</button>}
          {queued && (
            <>
              <button type="button" className="text-ds-gold hover:underline" disabled={!!busy} onClick={() => act(`now-${i.id}`, `/admin/campaigns/${bookingId}/items/${i.id}/publish-now`)}>
                Publish now
              </button>
              <button type="button" className="text-ds-t2 hover:text-ds-text" disabled={!!busy} onClick={() => act(`manual-${i.id}`, `/admin/campaigns/${bookingId}/items/${i.id}/manual`)}>
                Post by hand instead
              </button>
            </>
          )}
          {autoPublish && i.status === "manual_pending" && (!isCreator || !!i.creatorDecidedAt) && (
            <button type="button" className="text-ds-t2 hover:text-ds-text" disabled={!!busy} onClick={() => act(`now-${i.id}`, `/admin/campaigns/${bookingId}/items/${i.id}/publish-now`)}>
              Try auto-publish
            </button>
          )}
          {(i.status === "manual_pending" || i.status === "queued" || i.status === "creator_declined") && (
            <button
              type="button"
              className="text-ds-t2 hover:text-ds-text"
              disabled={!!busy}
              onClick={() => {
                const why = window.prompt("Why couldn't it be posted? (kept in the booking history)");
                if (why && why.trim().length >= 3) act(`fail-${i.id}`, `/admin/campaigns/${bookingId}/items/${i.id}/failed`, { note: why.trim() });
              }}
            >
              Mark failed
            </button>
          )}
          {open && (
            <button
              type="button"
              className="text-ds-redsoft hover:underline"
              disabled={!!busy}
              onClick={() =>
                act(
                  `refund-${i.id}`,
                  `/admin/campaigns/${bookingId}/items/${i.id}/refund`,
                  undefined,
                  offline
                    ? `Drop ${i.accountName} (${rupees(i.pricePaise)}) from this booking? It won't be posted and won't be charged.`
                    : `Refund ${rupees(i.pricePaise)} for ${i.accountName}? It won't be posted.`,
                )
              }
            >
              {offline ? "Drop this account" : "Refund this account"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ── Tracked links and post numbers (creator marketplace F3) ─────────────────────────────────

const LINK_LIVE_STATUSES = ["approved", "publishing", "completed", "partially_published"];

/**
 * The brand's landing link and campaign code, the clicks on every account's link, and (admins)
 * changing them: PUT /admin/campaigns/:id/tracking. Clearing the link of an approved campaign
 * turns every account's tracked link off, so it needs "Turn the links off" ticked.
 */
function TrackingCard({ b, onSaved }: { b: Booking; onSaved: (next: Booking) => void }) {
  const t = b.tracking ?? null;
  const off = b.linksTurnedOff ?? null;
  const [editing, setEditing] = useState(false);
  const [landing, setLanding] = useState("");
  const [coupon, setCoupon] = useState("");
  const [disable, setDisable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const linksLive = LINK_LIVE_STATUSES.includes(b.status);
  const clearing = !landing.trim() && !!t?.landingUrl;
  const landingErr = landing.trim() ? landingUrlProblem(landing.trim()) : null;
  const couponErr = coupon.trim() ? couponProblem(coupon.trim()) : null;

  const start = (restore = false) => {
    setLanding(restore && off ? off.landingUrl : t?.landingUrl ?? "");
    setCoupon(t?.couponCode ?? "");
    setDisable(false);
    setErr("");
    setEditing(true);
  };

  const save = async () => {
    if (landingErr || couponErr) return;
    if (clearing && linksLive && !disable) {
      setErr("Clearing the link turns off every account's tracked link at once. Tick “Turn the links off” to do that.");
      return;
    }
    const nextCoupon = coupon.trim() || null;
    setBusy(true);
    setErr("");
    try {
      const next = await mpFetch<Booking>(`/admin/campaigns/${b.id}/tracking`, {
        method: "PUT",
        body: JSON.stringify({
          landingUrl: landing.trim() || null,
          ...(nextCoupon !== (t?.couponCode ?? null) ? { couponCode: nextCoupon } : {}),
          ...(clearing && linksLive ? { disableLinks: true } : {}),
        }),
      });
      onSaved(next);
      setEditing(false);
    } catch (e) {
      setErr(errorText(e, "That didn't save."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`${CARD} p-5`}>
      <h2 className="text-[15px] font-semibold text-ds-text mb-3">Tracking</h2>
      {!editing && (
        <>
          {off && (
            <p className="mb-3 text-[13px] text-ds-t2">
              Tracked links were turned off{off.at ? ` on ${fmtWhen(off.at)}` : ""}. They opened{" "}
              <span className="break-all text-ds-text">{off.landingUrl}</span>.
            </p>
          )}
          {!t ? (
            !off && <p className="text-[13px] text-ds-t3">No link or code — the brand didn&apos;t add any.</p>
          ) : (
            <dl className="grid gap-2 text-[13px]">
              <Kv
                k="Link"
                v={
                  t.landingUrl ? (
                    <span className="grid gap-1">
                      <a href={t.landingUrl} target="_blank" rel="noopener noreferrer" className="text-ds-gold hover:underline break-all">{t.landingUrl}</a>
                      {t.destinationHost && <span className="text-[12px] text-ds-t3">Opens {t.destinationHost}</span>}
                    </span>
                  ) : (
                    <span className="text-ds-t3">{off ? "Turned off — code only" : "None — code only"}</span>
                  )
                }
              />
              <Kv k="Code" v={t.couponCode ? <span className="font-mono">{t.couponCode}</span> : <span className="text-ds-t3">None</span>} />
              <Kv
                k="Clicks"
                v={
                  t.totalClicks != null ? (
                    <span className="tabular-nums">{t.totalClicks.toLocaleString("en-IN")} <span className="text-ds-t3 text-[12px]">on every account&apos;s link</span></span>
                  ) : (
                    <span className="text-ds-t3">— {t.landingUrl ? "no link people can open yet" : "no link to count"}</span>
                  )
                }
              />
            </dl>
          )}
          {t && (
            <p className="mt-3 text-[12px] text-ds-t4">
              Each account&apos;s own link and code are under it. Links can&apos;t be tapped in Instagram posts, YouTube Shorts or Facebook reels — there the caption carries the code, and the link can go in a story or the bio.
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {off && linksLive && (
              <button type="button" className={BTN_GHOST} onClick={() => start(true)}>Turn the links back on</button>
            )}
            <button type="button" className={BTN_GHOST} onClick={() => start()}>{t ? "Change link or code" : "Add a link or code"}</button>
          </div>
        </>
      )}
      {editing && (
        <div className="grid gap-3">
          <label className="block">
            <span className="block text-[12px] text-ds-t3 mb-1.5">Link people should visit</span>
            <input className={INPUT} value={landing} maxLength={600} placeholder="https://brand.in/offer" aria-invalid={!!landingErr} onChange={(e) => setLanding(e.target.value)} />
            {landingErr && <span role="alert" className="block mt-1 text-[11.5px] text-[#FB7185]">{landingErr}</span>}
          </label>
          <label className="block">
            <span className="block text-[12px] text-ds-t3 mb-1.5">Campaign code</span>
            <input className={INPUT} value={coupon} maxLength={40} placeholder="e.g. RIYA10" aria-invalid={!!couponErr} onChange={(e) => setCoupon(e.target.value)} />
            {couponErr && <span role="alert" className="block mt-1 text-[11.5px] text-[#FB7185]">{couponErr}</span>}
          </label>
          <p className="text-[12px] text-ds-t3">
            {linksLive
              ? "Each account keeps its tracked link — it opens the new page. Creators are emailed when the site changes, when the links go off, and when a link or code comes out of a post of theirs that isn't up yet. Codes given to accounts at approval stay as they are, unless the campaign is left with neither a link nor a code: then posts not yet up go out without either."
              : b.status === "paid_pending_review"
                ? "The client can't change these while the campaign is in review — they write to us and the change is made here. Asking them for changes lets them edit these again."
                : ["draft", "awaiting_payment", "changes_requested"].includes(b.status)
                  ? "The client can still change these until the campaign goes to review."
                  : "This campaign is closed: a change here reaches no post."}
          </p>
          {clearing && linksLive && (
            <label className="flex items-start gap-2 text-[12.5px] text-ds-gold">
              <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#E9BD62]" checked={disable} onChange={(e) => setDisable(e.target.checked)} />
              <span>Turn the links off — every account&apos;s tracked link stops working at once.</span>
            </label>
          )}
          {err && <ErrorBar message={err} onClose={() => setErr("")} />}
          <div className="flex gap-2">
            <button type="button" className={BTN_GOLD} disabled={busy || !!landingErr || !!couponErr} onClick={save}>{busy ? "Saving…" : "Save"}</button>
            <button type="button" className={BTN_GHOST} disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </div>
      )}
    </section>
  );
}

function ItemTracking({ link, failed }: { link: ItemLink | null; failed: boolean }) {
  if (!link || (!link.url && !link.coupon)) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
      {link.url && (
        <>
          <span className="text-ds-t3">Tracked link</span>
          {/* Text, not a link: a visit from here would count as a click on the brand's results. */}
          <span className="font-mono text-ds-text truncate max-w-[240px] select-all" title={link.url}>{link.url}</span>
          <CopyButton text={link.url} />
          <span className="text-ds-t2 tabular-nums">{link.clicks == null ? "clicks —" : `${link.clicks.toLocaleString("en-IN")} click${link.clicks === 1 ? "" : "s"}`}</span>
        </>
      )}
      {link.coupon && (
        <span><span className="text-ds-t3">Code</span> <span className="font-mono text-ds-text">{link.coupon}</span></span>
      )}
      {link.url && !link.tappable && (
        <span className="text-ds-t4">{link.coupon ? "not tappable in this post — the code is the proof" : "not tappable in this post — clicks come from a bio or story link"}</span>
      )}
      {/* A failed post can still be posted by hand: its link works once the post is recorded. */}
      {failed && link.url && <span className="text-ds-t4">works once the post is recorded</span>}
    </div>
  );
}

function ItemStatsLine({ stats: s, postedAt }: { stats: StaffItemStats; postedAt: string | null }) {
  const has = s.views != null || s.likes != null || s.comments != null;
  const when = measuredAfterText(postedAt, s.measuredAt);
  return (
    <div className="mt-0.5 text-[12px] text-ds-t2">
      {has ? (
        <>Views {compact(s.views)} · likes {compact(s.likes)} · comments {compact(s.comments)}{when ? ` — ${when}` : ""}{s.final ? " · final" : ""}</>
      ) : (
        <span className="text-ds-t3">Post numbers not measured yet</span>
      )}
      {!s.final && s.nextFetchAt && <span className="text-ds-t4"> · next check {fmtWhen(s.nextFetchAt)}</span>}
      {s.error && <span className="text-ds-t4"> · last try: {s.error}</span>}
    </div>
  );
}

function CopyPostText({ text }: { text: ItemPostText }) {
  const [state, setState] = useState<"idle" | "ok" | "fail">("idle");
  // Exactly what the publisher posts, built by the API with the shared rules (no repeated hashtags,
  // whole tags within 2,200 characters, YouTube's rules); the local build is only a fallback.
  const full = text.text ?? postText(text.caption, text.hashtags);
  if (!full) return null;
  // The API puts a placeholder where the tracked link goes until the link can be used.
  const notReady = full.includes(TRACKED_LINK_PLACEHOLDER);
  return (
    <>
    <button
      type="button"
      className="inline-flex items-center gap-1 text-ds-gold hover:underline"
      title={full}
      onClick={async () => {
        const ok = await copyText(full);
        setState(ok ? "ok" : "fail");
        setTimeout(() => setState("idle"), 1600);
      }}
    >
      <Copy className="h-3.5 w-3.5" />
      <span aria-live="polite">{state === "ok" ? "Copied" : state === "fail" ? "Couldn't copy" : "Copy post text"}</span>
    </button>
    {notReady && <span className="text-ds-gold">The tracked link isn&apos;t ready yet — replace {TRACKED_LINK_PLACEHOLDER} before posting.</span>}
    </>
  );
}
