"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/portal-shared";
import { Icon } from "@/components/portal-icons";
import {
  COUPON_MAX,
  LANDING_URL_MAX,
  TRACKED_LINK_PLACEHOLDER,
  couponProblem,
  landingUrlProblem,
  linkTappable,
  captionHasCode,
  postTextFor,
} from "@dashmani/shared/src/campaign/links";
import { ApiError } from "@/lib/api";
import {
  compact,
  measuredText,
  mutateJson,
  shortLink,
  type Campaign,
  type CampaignItem,
  type ExpectedViews,
  type ItemLink,
  type PostMetrics,
} from "@/lib/campaign";
import { SUPPORT_WHATSAPP_DISPLAY, whatsappSupportUrl } from "@/lib/support";
import { Card, ErrorBanner, Field, inputCls } from "./_ui";


// Tracked links and coupon codes on the client's side (creator marketplace, F3):
//  • the brand's landing link + campaign coupon (Details step, and the campaign page until it is sent for review);
//  • a per-account code (Review's "Text per account" rows, "Your posts" until it is sent for review);
//  • after approval: each account's tracked link, its clicks and its code, read-only.
// The link and every code are fixed once our team approves the campaign (409 TRACKING_LOCKED);
// the screens say so instead of offering an edit that would fail.

const errMsg = (e: unknown) => (e instanceof Error && e.message ? e.message : "Something went wrong. Please try again.");

/** Where a link can be tapped, said next to the link field. */
export const LINK_HINT =
  "Each account gets its own short link to this page, so you can see which account sent each visit. A link can be tapped in Facebook posts and YouTube videos — on Instagram, the coupon code is the proof.";
export const COUPON_ONLY_TEXT = "We can't see redemptions — check each account's code in your store or app report.";
const LOCKED_TEXT = "Fixed once approved — write to us to change them.";
/** While our team reviews the campaign the link and codes are fixed too (what they review is what goes live). */
const IN_REVIEW_TEXT = "Fixed while our team reviews the campaign — write to us to change them.";

/** Why a link in this post can't be tapped, in words ("on Instagram"). null when it can. */
export function untappableWhere(platform: string, format: string): string | null {
  if (linkTappable(platform, format)) return null;
  if (platform === "instagram") return "on Instagram";
  if (platform === "youtube") return "in YouTube Shorts";
  if (platform === "facebook") return "in Facebook reels";
  if (platform === "snapchat") return "on Snapchat";
  return "in this post";
}

/** Said where the link field would be while tracked links are switched off on our side. */
export const LINKS_OFF_TEXT = "Tracked links aren't available yet — a coupon code still works.";

/**
 * The two fields: the landing link and the campaign coupon. Used by Details and the campaign page.
 * `linksOff` (the campaign's `linksAvailable === false`): no new link can be set, so the link field
 * is left out — or shown locked when a link was saved earlier (it is sent back unchanged).
 */
export function TrackingInputs({ idPrefix, link, coupon, onLink, onCoupon, linkError, couponError, couponHint, disabled, linksOff }: {
  idPrefix: string;
  link: string;
  coupon: string;
  onLink: (v: string) => void;
  onCoupon: (v: string) => void;
  linkError?: string | null;
  couponError?: string | null;
  couponHint: ReactNode;
  disabled?: boolean;
  linksOff?: boolean;
}) {
  const hideLink = linksOff && !link.trim();
  return (
    <div className={hideLink ? "grid grid-cols-1 gap-2" : "grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,220px)]"}>
      {hideLink ? (
        <div>
          <p role="status" className="text-[12.5px] text-ink-3">{LINKS_OFF_TEXT}</p>
          {/* A link that was refused just before the field gave way: its error stays readable. */}
          {linkError && <div className="mt-1 text-[12px] text-danger font-medium" role="alert">{linkError}</div>}
        </div>
      ) : (
      <Field label="Link people should visit (optional)" htmlFor={`${idPrefix}-link`} error={linkError} hint={linksOff ? "Tracked links are switched off for now — this link stays saved." : LINK_HINT}>
        <input
          id={`${idPrefix}-link`}
          type="url"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className={inputCls}
          value={link}
          onChange={(e) => onLink(e.target.value)}
          maxLength={LANDING_URL_MAX + 50}
          placeholder="https://yourbrand.com/offer"
          disabled={disabled || linksOff}
        />
      </Field>
      )}
      <Field label="Coupon code (optional)" htmlFor={`${idPrefix}-coupon`} error={couponError} hint={couponHint}>
        <input
          id={`${idPrefix}-coupon`}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className={inputCls}
          value={coupon}
          onChange={(e) => onCoupon(e.target.value)}
          maxLength={COUPON_MAX + 10}
          placeholder="DIWALI10"
          disabled={disabled}
        />
      </Field>
    </div>
  );
}

/** Local checks before any request (the server checks the same and a little more). */
export function trackingProblems(link: string, coupon: string): { field: "link" | "coupon"; msg: string } | null {
  const linkErr = link.trim() ? landingUrlProblem(link) : null;
  if (linkErr) return { field: "link", msg: linkErr };
  const couponErr = coupon.trim() ? couponProblem(coupon) : null;
  if (couponErr) return { field: "coupon", msg: couponErr };
  return null;
}

/** Which of the two fields a failed tracking save belongs to (validation details or the error code). */
export function trackingErrorField(err: unknown): "link" | "coupon" | null {
  if (!(err instanceof ApiError)) return null;
  const key = err.details?.[0]?.field?.split(".").pop();
  if (key === "landingUrl" || err.code === "INVALID_LINK") return "link";
  if (key === "couponCode" || err.code === "INVALID_COUPON") return "coupon";
  return null;
}

/** "Write to us" — email and WhatsApp, for a change after approval. */
function WriteToUs({ campaignName }: { campaignName: string }) {
  return (
    <>
      <a href="mailto:hello@digitalsukoon.com" className="underline font-semibold">hello@digitalsukoon.com</a> or{" "}
      <a href={whatsappSupportUrl(`the link or code of my campaign "${campaignName}"`)} target="_blank" rel="noopener noreferrer" className="underline font-semibold">
        WhatsApp {SUPPORT_WHATSAPP_DISPLAY}
      </a>
    </>
  );
}

/**
 * The campaign's link and code on the campaign page after submission: what was set, the clicks on
 * every account's link once live, and an Edit form while the campaign isn't approved yet.
 */
export function TrackingCard({ campaign: c, live, totalClicks, onChanged }: {
  campaign: Campaign;
  /** Approved or later: the links exist and clicks are counted. */
  live: boolean;
  /** From the results (null = no working link to count). */
  totalClicks?: number | null;
  onChanged: (n?: Campaign) => void;
}) {
  const t = c.tracking ?? null;
  const editable = c.trackingEditable === true;
  const [editing, setEditing] = useState(false);
  if (!t && !editable) return null;
  // Only what is set: a coupon-only campaign has no short links, and nothing set says nothing.
  const sub = !t
    ? undefined
    : t.landingUrl && t.couponCode
      ? live ? "Visits from each account's own short link, and the code each post mentions." : "Each account gets its own short link to your page, and each post mentions the code."
      : t.landingUrl
        ? live ? "Visits from each account's own short link." : "Each account gets its own short link to your page."
        : "Each post mentions the code.";
  return (
    <Card
      title="Link and coupon code"
      sub={sub}
      right={editable && !editing ? <Button size="sm" variant="ghost" onClick={() => setEditing(true)} aria-label={t ? "Edit the link and coupon code" : "Add a link or coupon code"}>{t ? "Edit" : "Add"}</Button> : null}
    >
      {editing ? (
        <TrackingForm campaign={c} onCancel={() => setEditing(false)} onSaved={(n) => { setEditing(false); onChanged(n); }} onStale={() => { setEditing(false); onChanged(); }} />
      ) : t ? (
        <>
          <dl className="grid gap-2 text-[13px]">
            <div className="grid grid-cols-[120px_1fr] gap-3">
              <dt className="text-ink-3">Link people visit</dt>
              <dd className="text-ink min-w-0 [overflow-wrap:anywhere]">
                {t.landingUrl ? <a href={t.landingUrl} target="_blank" rel="noopener noreferrer" className="underline">{t.landingUrl}</a> : "None"}
              </dd>
            </div>
            <div className="grid grid-cols-[120px_1fr] gap-3">
              <dt className="text-ink-3">Coupon code</dt>
              <dd className="text-ink min-w-0 break-all font-semibold">{t.couponCode ?? <span className="font-normal">None</span>}</dd>
            </div>
            {live && t.landingUrl && (
              <div className="grid grid-cols-[120px_1fr] gap-3">
                <dt className="text-ink-3">Clicks so far</dt>
                <dd className="text-ink tabular-nums">{totalClicks != null ? `${totalClicks.toLocaleString("en-IN")} on all accounts' links` : "—"}</dd>
              </div>
            )}
          </dl>
          {!live && t.landingUrl && <p className="text-[12.5px] text-ink-3 mt-3">Each account gets its own short link once our team approves the campaign.</p>}
          {!t.landingUrl && t.couponCode && <p className="text-[12.5px] text-ink-3 mt-3">{COUPON_ONLY_TEXT}</p>}
        </>
      ) : (
        <p className="text-[13px] text-ink-2">Add the link people should visit or a coupon code, so you can see which accounts bring visits and sales.</p>
      )}
      {!editable && t && (
        <p className="text-[12px] text-ink-3 mt-3">
          {c.status === "paid_pending_review" ? IN_REVIEW_TEXT : LOCKED_TEXT} <WriteToUs campaignName={c.name} />.
        </p>
      )}
    </Card>
  );
}

function TrackingForm({ campaign: c, onCancel, onSaved, onStale }: {
  campaign: Campaign;
  onCancel: () => void;
  onSaved: (n: Campaign) => void;
  /** The campaign moved on (approved meanwhile): close the form and re-read it. */
  onStale: () => void;
}) {
  const [link, setLink] = useState(c.tracking?.landingUrl ?? "");
  const [coupon, setCoupon] = useState(c.tracking?.couponCode ?? "");
  // While links are off the server keeps only the saved link (or none): an unsaved edit made
  // before links were switched off goes back to it, instead of sitting locked in the field.
  useEffect(() => {
    if (c.linksAvailable === false) setLink(c.tracking?.landingUrl ?? "");
  }, [c.linksAvailable, c.tracking?.landingUrl]);
  const [fieldErr, setFieldErr] = useState<{ field: "link" | "coupon"; msg: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const idPrefix = `trk-${c.id.slice(0, 8)}`;

  const fail = (f: { field: "link" | "coupon"; msg: string } | null, msg: string) => {
    setFieldErr(f);
    setError(f ? null : msg);
    if (f) document.getElementById(`${idPrefix}-${f.field}`)?.focus();
  };

  return (
    <form
      noValidate
      onSubmit={async (e) => {
        e.preventDefault();
        const local = trackingProblems(link, coupon);
        if (local) return fail(local, local.msg);
        setBusy(true);
        setError(null);
        setFieldErr(null);
        try {
          onSaved(await mutateJson<Campaign>(`/client/campaigns/${c.id}/tracking`, "PUT", { landingUrl: link.trim() || null, couponCode: coupon.trim() || null }));
        } catch (err) {
          if (err instanceof ApiError && err.code === "TRACKING_LOCKED") {
            setError(errMsg(err));
            onStale();
            return;
          }
          const f = trackingErrorField(err);
          fail(f ? { field: f, msg: errMsg(err) } : null, errMsg(err));
        } finally {
          setBusy(false);
        }
      }}
      className="grid grid-cols-1 gap-4"
    >
      <TrackingInputs
        idPrefix={idPrefix}
        link={link}
        coupon={coupon}
        onLink={(v) => { setLink(v); if (fieldErr?.field === "link") setFieldErr(null); }}
        onCoupon={(v) => { setCoupon(v); if (fieldErr?.field === "coupon") setFieldErr(null); }}
        linkError={fieldErr?.field === "link" ? fieldErr.msg : null}
        couponError={fieldErr?.field === "coupon" ? fieldErr.msg : null}
        couponHint="Each post says “Use code …”. You can give an account its own code under Your posts."
        linksOff={c.linksAvailable === false}
      />
      <p className="text-[12px] text-ink-3">
        {c.linksAvailable === false
          ? "You can change the code until the campaign goes to our team for review. Leave it empty for no code."
          : "You can change both until the campaign goes to our team for review. Leave both empty for no link and no code."}
      </p>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button>
        <Button type="submit" size="sm" variant="ink" disabled={busy} aria-live="polite" icon={<Icon.Check size={14} />}>{busy ? "Saving…" : "Save"}</Button>
      </div>
    </form>
  );
}

/**
 * One account's coupon code: the code its post mentions and, before approval, a small form for
 * its own code (empty = the campaign's). `preview` adds the line we put under its post text.
 * Renders nothing when the campaign has no link and no code (an account code alone is never used).
 */
export function AccountCode({ campaign: c, item, editable, preview, onChanged, className = "" }: {
  campaign: Campaign;
  item: CampaignItem;
  /** The screen allows editing (the campaign must also not be sent for review yet, or be back with changes asked). */
  editable: boolean;
  preview?: boolean;
  onChanged: (n?: Campaign) => void;
  className?: string;
}) {
  const t = c.tracking ?? null;
  const campaignCode = t?.couponCode ?? null;
  const own = item.accountCoupon != null && item.accountCoupon !== campaignCode ? item.accountCoupon : null;
  const code = own ?? item.accountCoupon ?? campaignCode;
  const canEdit = editable && c.trackingEditable === true && !!t && !!item.targetType && !!item.targetId;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(own ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = `code-${item.id}`;

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  if (!t) {
    // A code saved on an account while the campaign had a link or code, which were removed since.
    if (!item.accountCoupon || c.trackingEditable !== true) return null;
    return (
      <div className={`text-[12px] text-ink-3 ${className}`}>
        Code <span className="font-semibold text-ink-2">{item.accountCoupon}</span> is saved for this account but isn&apos;t used until the campaign has a link or a coupon code (Details).
      </div>
    );
  }

  const caption = item.captionOverride ?? c.caption ?? "";
  // No link while tracked links are switched off: the publisher then posts the code only.
  const placeholder = t.landingUrl && c.linksAvailable !== false ? TRACKED_LINK_PLACEHOLDER : null;
  const where = untappableWhere(item.platform, item.format);
  // What is posted, as the publisher builds it (the same shared rules): the caption with this
  // line — the caption shortened when both don't fit in 2,200 characters, never the line — then
  // the hashtags the caption doesn't already hold (its own with its own caption, else the
  // campaign's), whole tags only. With such hashtags the post ends with them, not with the line.
  // The caption is fitted as if the real link were there (the placeholder is shorter), so it is
  // shortened where the post will be; the placeholder is shown in its place. A YouTube description
  // loses "<" and ">", a Short gets #Shorts, and it stays within YouTube's 5,000 bytes — the
  // publisher's rules, from the same shared builder.
  const hashtags = item.captionOverride != null ? item.hashtagsOverride ?? [] : c.hashtags ?? [];
  const fit = postTextFor(caption, hashtags, item.platform, item.format, { link: placeholder, coupon: code }, c.trackedLinkLength ?? null);
  const line = fit.line;
  const fullText = fit.text;
  const endsWithLine = line != null && fullText.trimEnd().endsWith(line);

  const save = async (value: string) => {
    setError(null);
    const v = value.trim();
    const p = v ? couponProblem(v) : null;
    if (p) {
      setError(p);
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const n = await mutateJson<Campaign>(`/client/campaigns/${c.id}/tracking/coupon`, "PUT", { targetType: item.targetType, targetId: item.targetId, couponCode: v || null });
      setOpen(false);
      onChanged(n);
    } catch (err) {
      setError(errMsg(err));
      if (err instanceof ApiError && (err.code === "TRACKING_LOCKED" || err.code === "NOT_IN_CAMPAIGN")) onChanged();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`text-[12px] text-ink-3 grid gap-1 ${className}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {code ? (
          <span>
            Code <span className="font-semibold text-ink-2 break-all">{code}</span>
            {own ? " · this account's own" : " · the campaign's"}
          </span>
        ) : (
          <span>No code</span>
        )}
        {canEdit && !open && (
          <button
            type="button"
            // A 44 px tap area on a phone without moving the line (padding cancelled by margin).
            className="font-semibold text-ink-2 hover:text-ink underline py-3 -my-3 sm:py-0 sm:my-0"
            onClick={() => { setDraft(own ?? ""); setError(null); setOpen(true); }}
            aria-label={own ? `Change the code for ${item.accountName}` : `Give it its own code: ${item.accountName}`}
          >
            {own ? "Change" : "Give it its own code"}
          </button>
        )}
      </div>
      {canEdit && open && (
        <form
          noValidate
          onSubmit={(e) => { e.preventDefault(); void save(draft); }}
          className="grid gap-1.5"
        >
          <label htmlFor={inputId} className="sr-only">Code for {item.accountName}</label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id={inputId}
              ref={inputRef}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className={`${inputCls} !w-auto min-w-0 flex-1 max-w-[240px]`}
              value={draft}
              onChange={(e) => { setDraft(e.target.value); setError(null); }}
              maxLength={COUPON_MAX + 10}
              placeholder={campaignCode ?? "RIYA10"}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${inputId}-err` : `${inputId}-hint`}
            />
            <Button type="submit" size="sm" variant="ink" disabled={busy} aria-live="polite">{busy ? "Saving…" : "Save"}</Button>
            {own && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void save("")}>Use the campaign&apos;s</Button>}
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setOpen(false); setError(null); }}>Cancel</Button>
          </div>
          {error ? (
            <div id={`${inputId}-err`} role="alert" className="text-danger font-medium">{error}</div>
          ) : (
            <div id={`${inputId}-hint`}>{campaignCode ? `Leave it empty to use the campaign code ${campaignCode}.` : "Leave it empty for no code on this account."}</div>
          )}
        </form>
      )}
      {preview && (
        line ? (
          <>
            <div className="break-words">
              {endsWithLine ? "Its post ends with:" : "Added under its caption, before the hashtags:"} <span className="text-ink-2">“{line}”</span>
              {placeholder && line.includes(placeholder) && <> — this account&apos;s own short link goes where it says {TRACKED_LINK_PLACEHOLDER}.</>}
            </div>
            {fit.shortened && <div>The caption is shortened (…) to keep this line whole within the post&apos;s length limit.</div>}
            <details>
              <summary className="cursor-pointer hover:text-ink w-fit">See its full post text</summary>
              <p className="mt-1 whitespace-pre-line break-words text-ink-2">{fullText}</p>
            </details>
          </>
        ) : t.landingUrl && where && !code ? (
          <div>Nothing is added to this post: a link can&apos;t be tapped {where}. Give it a code to see what it brings.</div>
        ) : code && captionHasCode(caption, code) ? (
          <div>The caption already tells people to use the code.</div>
        ) : null
      )}
    </div>
  );
}

/** Copy a text to the clipboard, saying "Copied" for a moment (and why it failed, if it did). */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 2500);
    return () => clearTimeout(t);
  }, [state]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      // Older browsers or a page without clipboard permission: the hidden-textarea fallback.
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        setState(ok ? "copied" : "failed");
      } catch {
        setState("failed");
      }
    }
  };
  return (
    <button
      type="button"
      onClick={copy}
      aria-label={label}
      className="inline-flex items-center gap-1 h-11 sm:h-7 px-3 sm:px-2 border-2 border-ink/20 hover:border-ink/40 text-[11.5px] font-semibold text-ink-2 hover:text-ink"
    >
      {state === "copied" ? <><Icon.Check size={12} /> Copied</> : state === "failed" ? "Couldn't copy — select it" : "Copy"}
      <span className="sr-only" aria-live="polite">{state === "copied" ? "Link copied" : ""}</span>
    </button>
  );
}

/**
 * A live account's tracked link (text, never a link: opening it ourselves would count a click),
 * its clicks and its code; why a link can't be tapped on this kind of post.
 */
export function PostLink({ link, platform, format, accountName }: { link: ItemLink; platform: string; format: string; accountName: string }) {
  const where = untappableWhere(platform, format);
  return (
    <div className="text-[12px] text-ink-3 grid gap-1">
      {link.url && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
          <span>Tracked link</span>
          <span className="font-semibold text-ink-2 break-all min-w-0 select-all">{shortLink(link.url)}</span>
          <CopyButton text={link.url} label={`Copy the tracked link for ${accountName}`} />
          <span className="tabular-nums text-ink-2">
            {link.clicks != null ? `${link.clicks.toLocaleString("en-IN")} click${link.clicks === 1 ? "" : "s"}` : "— clicks"}
          </span>
        </div>
      )}
      {link.coupon && (
        <div>
          Code <span className="font-semibold text-ink-2 break-all">{link.coupon}</span>
        </div>
      )}
      {link.url && where && (
        <div>Links can&apos;t be tapped {where} — {link.coupon ? "the code is the proof" : "clicks come from a bio or story link"}.</div>
      )}
    </div>
  );
}

/**
 * A post's numbers against what the account was bought on: "Expected ~48K views · 61K measured
 * 14 days after posting". Unknown numbers are "—", never 0.
 */
export function PostStats({ metrics, expected, postedAt, permalink, metricsAvailable }: {
  metrics: PostMetrics | null;
  expected?: ExpectedViews | null;
  postedAt: string | null;
  permalink: string | null;
  metricsAvailable?: boolean;
}) {
  const exp = expected?.views != null && expected.views > 0 ? expected.views : null;
  const expText = exp != null ? `Expected ~${compact(exp)} views` : null;
  // Before it's live there's nothing to measure: the estimate it was bought on, if any.
  if (!permalink) return expText ? <div className="text-[12px] text-ink-3 tabular-nums">{expText} (estimate)</div> : null;
  if (!metrics) {
    const note = metricsAvailable === false ? "Stats aren't available for this page" : "Collecting stats…";
    return <div className="text-[12px] text-ink-3 tabular-nums">{expText ? `${expText} · ${note}` : note}</div>;
  }
  const when = measuredText(metrics, postedAt);
  const first =
    metrics.views != null
      ? expText
        ? `${expText} · ${compact(metrics.views)} ${when ?? "measured"}`
        : `${compact(metrics.views)} views${when ? ` · ${when}` : ""}`
      : `${expText ? `${expText} · ` : ""}— views${when ? ` · ${when}` : ""}`;
  return (
    <div className="text-[12px] tabular-nums grid gap-0.5">
      <div className="text-ink-2">{first}</div>
      <div className="text-ink-3">{compact(metrics.likes)} likes · {compact(metrics.comments)} comments</div>
    </div>
  );
}
