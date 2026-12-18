"use client";
import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import useSWR from "swr";
import { Check, ChevronLeft, Copy, Download, ExternalLink } from "lucide-react";
import { linkTappable, postText } from "@dashmani/shared/src/campaign/links";
import { API_ORIGIN, apiFetch, fetcher } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import { fmtAgo, fmtCompact, wholeDaysBetween } from "@/lib/format";
import { usePayoutAccount } from "@/lib/payout-account";
import type { CreatorMe, CreatorOffer, OfferStats, OfferTracking, PayoutAccountView } from "@/lib/types";
import { Banner, FieldError, Loading, Modal, PageHead } from "@/components/ui";
import { SUPPORT_EMAIL, supportMailto } from "@/lib/support";
import { OfferStatus, PLATFORM, fmtIst, fmtWindow, postUrlPlaceholder, rupees } from "../_offer";

// One booked post: what will go on the creator's page (the prepared files with the brand's text
// already on them, the caption, tags), the posting window and the payout — then accept or decline.
// A static export has no dynamic segments, so the post is picked with ?id=.
// When the brand set a link or a coupon (2026-12-14): before accepting, the site the link opens;
// after, the creator's own tracked link and code. The caption already carries the "Use code …" line
// (and the link where it can be tapped) — the API adds it, so it is never added again here. Live
// posts also show their numbers (views, likes, comments) once we have measured them.

export default function OfferViewPage() {
  return (
    <Suspense fallback={<Loading label="Loading the post…" />}>
      <OfferView />
    </Suspense>
  );
}

function OfferView() {
  const id = useSearchParams().get("id") ?? "";
  const { data: o, error, isLoading, mutate } = useSWR<CreatorOffer>(id ? `/creator/offers/${id}` : null, fetcher, { revalidateOnFocus: false });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [declining, setDeclining] = useState(false);
  const [done, setDone] = useState("");
  // Whether a GSTIN or PAN (G72) and a bank account or UPI id are on file: both are needed before the first payout.
  const { data: me } = useSWR<CreatorMe>("/creator/me", fetcher, { revalidateOnFocus: false });
  const { data: account } = usePayoutAccount();

  if (!id) return <Banner tone="danger" title="No post selected."><Link href="/offers" className="underline">Back to bookings</Link></Banner>;
  if (isLoading && !o) return <Loading label="Loading the post…" />;
  if (error && !o) {
    return (
      <Banner tone="danger" role="alert" title="We couldn't load this post." action={<><button className="btn btn-sm" onClick={() => mutate()}>Try again</button><Link href="/offers" className="btn btn-sm btn-ghost">Back to bookings</Link></>}>
        {errorSentence(error)}
      </Banner>
    );
  }
  if (!o) return null;

  const act = async (path: string, body?: unknown, message = "") => {
    setBusy(true);
    setActionError("");
    setDone("");
    try {
      const r = await apiFetch<CreatorOffer>(path, { method: "POST", body: body ? JSON.stringify(body) : undefined });
      await mutate(r.data, { revalidate: false });
      setDone(message);
      return true;
    } catch (e) {
      setActionError(errorSentence(e));
      await mutate();
      return false;
    } finally {
      setBusy(false);
    }
  };

  const creative = (o.files ?? []).filter((f) => f.role !== "thumbnail");
  const cover = (o.files ?? []).find((f) => f.role === "thumbnail");

  return (
    <div className="flex flex-col gap-6">
      <Link href="/offers" className="inline-flex items-center gap-1 text-[13px] text-ink-3 hover:text-white w-fit"><ChevronLeft size={16} aria-hidden /> All bookings</Link>
      <PageHead kicker={`${PLATFORM[o.platform] ?? o.platform} · ${o.formatLabel}`} title={<>{o.campaign.brand}</>}>
        On <b className="text-white">{o.page.name}</b>{o.page.handle ? ` (@${o.page.handle})` : ""} · posting {o.campaign.postAt ? "at " : ""}{fmtWindow(o.campaign.launchFrom, o.campaign.launchTo, o.campaign.postAt)}
      </PageHead>

      <div className="flex flex-wrap items-center gap-3">
        <OfferStatus o={o} />
        {NO_PAYOUT.includes(o.status) ? (
          <span className="text-[14px]">No payout</span>
        ) : (
          <>
            <span className="text-[14px]">Your payout: <b className="tabular-nums">{rupees(o.payoutPaise)}</b></span>
            {o.payoutPaise == null && <span className="text-[12px] text-ink-3">(our team will confirm the amount)</span>}
          </>
        )}
      </div>
      {!NO_PAYOUT.includes(o.status) && (
        <p className="text-[13px] text-ink-3 leading-relaxed -mt-3">
          Digital Sukoon Private Limited pays you after the post is live and checked —{" "}
          {me?.tax?.route === "gst" ? "plus GST, against your GST invoice" : me?.tax?.route === "pan" ? "less TDS, as the Income Tax Act requires" : "plus GST if you're GST registered, or less TDS if you're not"}.
          {" "}Keep the post up, unedited, for <b className="text-white">at least 3 months</b> (we tell you before you accept if a booking needs longer, up to 6 months).
          {me && <MissingPayoutDetails hasTax={!!me.tax} account={account} />}
        </p>
      )}

      {done && <Banner tone="success" role="status" title={done} />}
      {actionError && <Banner tone="danger" role="alert" title="That didn't work.">{actionError}</Banner>}

      {o.canAccept && (
        <Banner
          tone="warn"
          title={`Accept or decline by ${fmtIst(o.respondBy)}.`}
          action={
            <>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => act(`/creator/offers/${o.id}/accept`, undefined, "Accepted. Thank you!")}
              >
                {busy ? "Working…" : "Accept this post"}
              </button>
              <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => setDeclining(true)}>Decline</button>
            </>
          }
        >
          {o.autoPost
            ? "If you accept, we post it on your page when the posting dates start (or straight away if they already have) — or, when we can't post it for you, you post it yourself and paste the link here."
            : "If you accept, you post it on your page yourself during the posting dates and paste the link here."}{" "}
          If you don&apos;t answer in time, it is treated as declined.
          {o.tracking?.destinationHost && (
            <p className="mt-2">
              This post comes with a tracked link. Your link will open <b className="text-white">{o.tracking.destinationHost}</b> — it appears here once you accept.
            </p>
          )}
          <p className="mt-2">
            Have a question first?{" "}
            <a className="underline" href={supportMailto(`Question about ${o.campaign.brand} on ${o.page.name} (${o.id})`, `Answer needed by ${fmtIst(o.respondBy)}.\n\n`)}>
              Email us
            </a>{" "}
            at <span className="select-all">{SUPPORT_EMAIL}</span> before you decide. If you decline, tell the brand what to change — they may fix it and send it back.
          </p>
        </Banner>
      )}
      {o.status === "queued" && (
        <Banner tone="info" title={`Scheduled — we post it on your page around ${fmtIst(o.scheduledFor)}.`}>
          Keep your Facebook connection in place until it is live; if it lapses, we&apos;ll ask you to post it yourself.
        </Banner>
      )}
      {(o.status === "refunded" || o.status === "failed") && o.note && (
        <Banner tone="info" title={o.status === "refunded" ? "This post was withdrawn." : "This post wasn't made."}>{o.note}</Banner>
      )}
      {o.status === "creator_declined" && (
        <Banner tone="info" title="You declined this post.">{o.declineReason && o.declineReason !== "No answer in time" ? `Reason: ${o.declineReason}` : "No answer was received in time."}</Banner>
      )}
      {o.tracking && (o.tracking.link || o.tracking.coupon) && <TrackingCard o={o} t={o.tracking} />}
      {o.canRecordPost && <RecordPost o={o} busy={busy} onSubmit={(url) => act(`/creator/offers/${o.id}/posted`, { url }, "Thanks — the post is recorded as live.")} />}
      {o.permalink && (
        <a href={o.permalink} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-indigo-light hover:underline w-fit">
          View the live post <ExternalLink size={14} aria-hidden />
        </a>
      )}
      {o.stats && <PostStats o={o} s={o.stats} />}
      {o.canCorrectPost && <CorrectLink o={o} busy={busy} onSubmit={(url) => act(`/creator/offers/${o.id}/posted`, { url }, "Thanks — the link is corrected.")} />}

      <section className="card p-5 flex flex-col gap-4">
        <h2 className="text-lg font-extrabold">What will be posted</h2>
        {creative.length === 0 ? (
          <p className="text-sm text-ink-3">The files are no longer available.</p>
        ) : (
          <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(min(100%,220px),1fr))]">
            {creative.map((f, n) =>
              !f.ready ? (
                <div key={n} className="card-inset aspect-[9/16] grid place-items-center text-[13px] text-ink-3">Being prepared…</div>
              ) : (
                <figure key={n} className="flex flex-col gap-1.5 min-w-0">
                  {f.kind === "video" ? (
                    <video src={`${API_ORIGIN}${f.url}`} controls playsInline preload="metadata" poster={cover?.ready ? `${API_ORIGIN}${cover.url}` : undefined} className="w-full bg-black max-h-[480px]" />
                  ) : (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img loading="lazy" decoding="async" src={`${API_ORIGIN}${f.url}`} alt={`File ${n + 1}`} className="w-full bg-black object-contain max-h-[480px]" />
                  )}
                  <DownloadLink url={f.url} label={creative.length > 1 ? `Download file ${n + 1}` : "Download"} />
                </figure>
              ),
            )}
            {cover?.ready && (
              <figure className="flex flex-col gap-1.5 min-w-0">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img loading="lazy" decoding="async" src={`${API_ORIGIN}${cover.url}`} alt="Cover image chosen by the brand" className="w-full bg-black object-contain max-h-[480px]" />
                <figcaption className="text-[12px] text-ink-3">Cover image — use it as the video&apos;s cover when you post.</figcaption>
                <DownloadLink url={cover.url} label="Download the cover" />
              </figure>
            )}
          </div>
        )}
        {(o.caption || o.hashtags.length > 0) && <CopyText caption={o.caption} hashtags={o.hashtags} full={o.postText ?? null} />}
        <dl className="grid gap-3 text-sm">
          {o.campaign.brief && <Row label="Brief from the brand"><span className="whitespace-pre-wrap break-words">{o.campaign.brief}</span></Row>}
          <Row label="Caption">{o.caption ? <span className="whitespace-pre-wrap break-words">{o.caption}</span> : <span className="text-ink-3">No caption</span>}</Row>
          {o.hashtags.length > 0 && <Row label="Hashtags">{o.hashtags.map((h) => `#${h}`).join(" ")}</Row>}
          {o.userTags.length > 0 && <Row label="Tagged accounts">{o.userTags.map((h) => `@${h}`).join(", ")}</Row>}
          {o.collaborators.length > 0 && <Row label="Collaborators">{o.collaborators.map((h) => `@${h}`).join(", ")}</Row>}
          {o.campaign.songTrack && <Row label="Song to add">{o.campaign.songTrack} <span className="text-ink-3">(added in the app — you post this one yourself; your payout includes the song add-on in full)</span></Row>}
          <Row label="Campaign">{o.campaign.name}</Row>
        </dl>
      </section>

      {declining && <DeclineDialog busy={busy} onClose={() => setDeclining(false)} onSubmit={async (reason) => { if (await act(`/creator/offers/${o.id}/decline`, { reason }, "Declined. We've passed your reason to the brand.")) setDeclining(false); }} />}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[160px_minmax(0,1fr)]">
      <dt className="text-[12px] uppercase tracking-[0.1em] text-ink-3">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

function RecordPost({ o, busy, onSubmit }: { o: CreatorOffer; busy: boolean; onSubmit: (url: string) => void }) {
  const [url, setUrl] = useState("");
  const [err, setErr] = useState("");
  return (
    <section className="card p-5 flex flex-col gap-3">
      <h2 className="text-lg font-extrabold">Post it yourself</h2>
      <p className="text-sm text-ink-3">
        {o.note ?? (o.autoPost ? "We couldn't post this one for you." : "")} Post the files and caption below on {o.page.name} during the posting dates, then paste the link to the post here.
      </p>
      <ol className="text-sm text-ink-3 list-decimal pl-5 flex flex-col gap-1">
        <li>Download the files above and copy the caption and hashtags.</li>
        <li>Post on {o.page.name} {o.campaign.postAt ? "at" : "between"} {fmtWindow(o.campaign.launchFrom, o.campaign.launchTo, o.campaign.postAt)}.</li>
        {o.campaign.songTrack && <li>Add the song <b className="text-white">{o.campaign.songTrack}</b> in the app.</li>}
        {o.userTags.length > 0 && <li>Tag {o.userTags.map((h) => `@${h}`).join(", ")}.</li>}
        {o.collaborators.length > 0 && <li>Invite {o.collaborators.map((h) => `@${h}`).join(", ")} as collaborators.</li>}
        {o.platform === "youtube" ? (
          <li>Tick <b className="text-white">Includes paid promotion</b> in YouTube Studio, or add <b className="text-white">#ad</b> to the description.</li>
        ) : (
          <li>Turn on Instagram&apos;s or Facebook&apos;s <b className="text-white">Paid partnership</b> label, or add <b className="text-white">#ad</b> to the caption.</li>
        )}
        {o.tracking?.link && !linkTappable(o.platform, o.format) && <li>Put your tracked link (above) in {bioWhere(o.platform)} while the campaign runs.</li>}
        <li>Paste the link to the post below.</li>
      </ol>
      <form
        className="flex flex-col sm:flex-row gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const v = url.trim();
          if (!/^https?:\/\//i.test(v)) return setErr(`Paste the full ${PLATFORM[o.platform] ?? ""} link (starting with https://).`);
          setErr("");
          onSubmit(v);
        }}
      >
        <label className="field flex-1">
          <span className="field-label">Link to the post</span>
          <input
            className="input"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder={postUrlPlaceholder(o.platform)}
            aria-invalid={!!err}
            aria-describedby={err ? "post-url-err" : undefined}
          />
        </label>
        <button type="submit" className="btn sm:self-end" disabled={busy || !url.trim()}>{busy ? "Saving…" : "It's posted"}</button>
      </form>
      {err && <FieldError id="post-url-err">{err}</FieldError>}
    </section>
  );
}

function DeclineDialog({ busy, onClose, onSubmit }: { busy: boolean; onClose: () => void; onSubmit: (reason: string) => void }) {
  const [reason, setReason] = useState("");
  const short = reason.trim().length < 10;
  return (
    <Modal title="Decline this post?" onClose={() => { if (!busy) onClose(); }}>
      <p className="text-sm text-ink-3">The brand&apos;s post won&apos;t go on your page. <strong className="text-white">The brand sees your reason</strong>, so say what they should change — they may fix it and send the post back for you to decide again.</p>
      <p className="text-sm text-ink-3">Not sure yet? Email <span className="select-all text-white">{SUPPORT_EMAIL}</span> with your question first.</p>
      <label className="field">
        <span className="field-label">Why (shown to the brand)</span>
        <textarea className="input min-h-[96px]" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="e.g. The caption mentions a brand I already work with — please remove it." autoFocus />
        <span className="text-xs text-ink-3">{reason.trim().length < 10 ? "At least 10 characters" : `${reason.trim().length}/500`}</span>
      </label>
      <div className="flex justify-end gap-2">
        <button type="button" className="btn btn-sm btn-ghost" onClick={onClose} disabled={busy}>Keep it</button>
        <button type="button" className="btn btn-sm btn-danger" disabled={busy || short} onClick={() => onSubmit(reason.trim())}>{busy ? "Working…" : "Decline"}</button>
      </div>
    </Modal>
  );
}

/** Statuses with no payout (the post was declined, withdrawn or not made). */
const NO_PAYOUT = ["creator_declined", "refunded", "failed"];

/**
 * The signed media route answers `?download=1` with Content-Disposition: attachment (the flag is
 * not part of the signature). A plain `download` attribute is ignored across origins.
 */
function DownloadLink({ url, label }: { url: string; label: string }) {
  return (
    <a href={`${API_ORIGIN}${url}&download=1`} className="inline-flex items-center gap-1.5 text-[13px] text-indigo-light hover:underline w-fit">
      <Download size={14} aria-hidden /> {label}
    </a>
  );
}

function CopyText({ caption, hashtags, full }: { caption: string; hashtags: string[]; full: string | null }) {
  // The text our publisher would post, built by the API with the same rules (hashtags the caption
  // already holds aren't repeated, whole tags within 2,200 characters, YouTube's rules); the
  // local build is only a fallback for an older API answer.
  const text = full ?? postText(caption, hashtags);
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className="btn btn-ghost btn-sm" onClick={copy}>
        <Copy size={14} aria-hidden /> Copy caption &amp; hashtags
      </button>
      <span role="status" className="text-[13px]">
        {state === "copied" && <span className="text-success">Copied.</span>}
        {state === "failed" && <span className="text-danger">Copy didn&apos;t work — select the caption below and copy it.</span>}
      </span>
    </div>
  );
}

function CorrectLink({ o, busy, onSubmit }: { o: CreatorOffer; busy: boolean; onSubmit: (url: string) => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [err, setErr] = useState("");
  if (!open) {
    return (
      <button type="button" className="text-[13px] text-ink-3 underline underline-offset-2 w-fit" onClick={() => setOpen(true)}>
        Wrong link? Paste the right one
      </button>
    );
  }
  return (
    <form
      className="card p-5 flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        const v = url.trim();
        if (!/^https?:\/\//i.test(v)) return setErr(`Paste the full ${PLATFORM[o.platform] ?? ""} link (starting with https://).`);
        setErr("");
        void onSubmit(v).then((ok) => { if (ok) { setOpen(false); setUrl(""); } });
      }}
    >
      <p className="text-sm text-ink-3">Paste the link to the post on {o.page.name}. Only the link changes; our team is told.</p>
      <div className="flex flex-col sm:flex-row gap-2">
        <label className="field flex-1">
          <span className="field-label">Correct link</span>
          <input
            className="input"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder={postUrlPlaceholder(o.platform)}
            aria-invalid={!!err}
            aria-describedby={err ? "correct-url-err" : undefined}
          />
        </label>
        <div className="flex gap-2 sm:self-end">
          <button type="submit" className="btn" disabled={busy || !url.trim()}>{busy ? "Saving…" : "Save link"}</button>
          <button type="button" className="btn btn-ghost" onClick={() => { setOpen(false); setErr(""); }}>Cancel</button>
        </div>
      </div>
      {err && <FieldError id="correct-url-err">{err}</FieldError>}
    </form>
  );
}

/**
 * What is still missing before we can pay: tax details (on /creator/me) and a bank account or UPI
 * id (GET /creator/me/payout-account). Only a LOADED "nothing on file" answer counts as missing.
 */
function MissingPayoutDetails({ hasTax, account }: { hasTax: boolean; account: PayoutAccountView | null | undefined }) {
  const noAccount = account === null;
  const taxLink = <Link href="/settings#payout" className="underline text-white">Add your GSTIN or PAN</Link>;
  if (!hasTax && noAccount) {
    return <> {taxLink} and <Link href="/settings#payout-account" className="underline text-white">your bank or UPI details</Link> so we can pay you.</>;
  }
  if (!hasTax) return <> {taxLink} so we can pay you.</>;
  if (noAccount) return <> <Link href="/settings#payout-account" className="underline text-white">Add your bank or UPI details</Link> so we can pay you.</>;
  return null;
}

/** Where a link in this kind of post can't be tapped (the code is the proof there). */
function notTappableWhere(platform: string): string {
  if (platform === "instagram") return "Instagram captions";
  if (platform === "youtube") return "YouTube Shorts descriptions";
  return "Facebook reels";
}

/** Where on the page itself a tracked link can go while the campaign runs. */
function bioWhere(platform: string): string {
  if (platform === "youtube") return "your channel's links";
  if (platform === "facebook") return "your Page's intro";
  return "your bio";
}

/**
 * The creator's own tracked link and code, once they have accepted. The caption already includes
 * the code (and the link where people can tap it), so this card only says where else the link goes.
 */
function TrackingCard({ o, t }: { o: CreatorOffer; t: OfferTracking }) {
  const tappable = linkTappable(o.platform, o.format);
  const title = t.link && t.coupon ? "Your link and code for this post" : t.link ? "Your link for this post" : "Your code for this post";
  return (
    <section className="card p-5 flex flex-col gap-3" aria-labelledby="tracking-title">
      <h2 id="tracking-title" className="text-lg font-extrabold">{title}</h2>
      {t.link && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <code className="px-3 py-1.5 bg-muted border-2 border-border text-[13px] text-white break-all select-all min-w-0">{t.link}</code>
            <CopyButton text={t.link} label="Copy link" />
          </div>
          <p className="text-[13px] text-ink-3 leading-relaxed">
            {t.destinationHost ? <>It opens <b className="text-white">{t.destinationHost}</b>. </> : null}
            {tappable
              ? "Your caption already includes it, so people can tap it in the post. We count the clicks for the brand."
              : <>Links can&apos;t be tapped in {notTappableWhere(o.platform)}, so add it to {bioWhere(o.platform)} while the campaign runs — we count the clicks for the brand{t.coupon ? ", and the code in your caption is the proof the post worked" : ""}.</>}
          </p>
        </div>
      )}
      {t.coupon && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] text-ink-3">Mention the code</span>
            <code className="px-3 py-1.5 bg-muted border-2 border-border font-extrabold text-white tracking-[0.04em] select-all break-all">{t.coupon}</code>
            <CopyButton text={t.coupon} label="Copy code" />
          </div>
          <p className="text-[13px] text-ink-3">Your caption already includes it — keep it in the post. It&apos;s how the brand sees your post worked.</p>
        </div>
      )}
    </section>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
      setTimeout(() => setState("idle"), 2000);
    } catch {
      setState("failed");
    }
  }
  return (
    <>
      <button type="button" className="btn btn-ghost btn-sm" onClick={copy}>
        {state === "copied" ? <><Check size={14} aria-hidden /> Copied</> : <><Copy size={14} aria-hidden /> {label}</>}
      </button>
      <span role="status" className="text-[13px] text-danger">{state === "failed" ? "Copy didn't work — select it and copy it." : ""}</span>
    </>
  );
}

/** Views, likes and comments of the live post, with how long after posting they were measured. */
function PostStats({ o, s }: { o: CreatorOffer; s: OfferStats }) {
  const days = wholeDaysBetween(o.postedAt, s.measuredAt);
  const when = days == null ? null : days === 0 ? "on the day it went live" : `${days} day${days === 1 ? "" : "s"} after it went live`;
  const someUnknown = s.views == null || s.likes == null || s.comments == null;
  return (
    <section className="card p-5 flex flex-col gap-3" aria-labelledby="stats-title">
      <h2 id="stats-title" className="text-lg font-extrabold">How the post is doing</h2>
      <dl className="flex flex-wrap gap-x-10 gap-y-3">
        <Stat label="Views" value={s.views} />
        <Stat label="Likes" value={s.likes} />
        <Stat label="Comments" value={s.comments} />
      </dl>
      <p className="text-[13px] text-ink-3 leading-relaxed">
        {s.final
          ? `Final figures${when ? `, measured ${when}` : ""}.`
          : `Updated ${fmtAgo(s.measuredAt, Date.now())}${when ? ` — measured ${when}` : ""}. The numbers keep updating for about two weeks after a post goes live.`}
        {someUnknown && ` A dash means ${PLATFORM[o.platform] ?? "the platform"} doesn't share that number with us for this post.`}
      </p>
    </section>
  );
}

function Stat({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="flex flex-col">
      <dt className="text-[12px] uppercase tracking-[0.1em] text-ink-3">{label}</dt>
      <dd className="text-2xl font-extrabold tabular-nums" title={value != null ? value.toLocaleString("en-IN") : undefined}>{fmtCompact(value)}</dd>
    </div>
  );
}
