"use client";
import { useState } from "react";
import { Button } from "@/components/portal-shared";
import { CAMPAIGN_LIMITS, CREATOR_RESEND_MAX, HASHTAG_RE, countHashtags, countMentions } from "@dashmani/shared/src/validators/campaign";
import { mutateJson, type Campaign, type CampaignItem } from "@/lib/campaign";
import { ErrorBanner, Field, inputCls, textareaCls } from "./_ui";

// A creator declined one post (2026-12-01, owner ask): show the creator's reason, and let the
// client change that page's caption / hashtags and send it back to the same creator. Text only —
// files, printed text, page and price are fixed once the campaign is approved.

const errMsg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong. Please try again.");
const splitTags = (s: string) => s.split(/[\s,]+/).map((t) => t.trim().replace(/^[#@]/, "")).filter(Boolean);

export function CreatorDeclined({ campaign: c, item, onSent }: { campaign: Campaign; item: CampaignItem; onSent: (c: Campaign) => void }) {
  const decline = item.creatorDecline;
  const canResend = ["approved", "publishing"].includes(c.status);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"same" | "custom">(item.captionOverride != null ? "custom" : "same");
  const [caption, setCaption] = useState(item.captionOverride ?? c.caption ?? "");
  const [hashtags, setHashtags] = useState((item.captionOverride != null ? item.hashtagsOverride : c.hashtags).map((h) => `#${h}`).join(" "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tags = splitTags(hashtags);
  const tagCount = countHashtags(caption, tags);
  const mentionCount = countMentions(caption);
  const captionBad = caption.length > CAMPAIGN_LIMITS.captionMax || tagCount > CAMPAIGN_LIMITS.hashtagsMax || mentionCount > CAMPAIGN_LIMITS.mentionsMax;

  async function send() {
    setError(null);
    if (mode === "custom") {
      if (captionBad) return setError("Instagram allows 2,200 characters, 30 hashtags and 20 @mentions.");
      const bad = tags.find((t) => !HASHTAG_RE.test(t));
      if (bad) return setError(`"#${bad}" isn't a valid hashtag — use letters, numbers and _.`);
    }
    setBusy(true);
    try {
      const next = await mutateJson<Campaign>(`/client/campaigns/${c.id}/items/${item.id}/resend`, "POST", {
        caption: mode === "custom" ? caption : null,
        hashtags: mode === "custom" ? tags : [],
      });
      setOpen(false);
      onSent(next);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2 rounded-xl bg-attention-bg px-3 py-2.5 text-[13px] text-ink">
      {decline?.reason ? (
        <>
          <p className="font-semibold">The creator&apos;s reason</p>
          <blockquote className="mt-1 whitespace-pre-line text-ink-2">{decline.reason}</blockquote>
        </>
      ) : (
        <p>{decline?.noAnswer ? "The creator didn't answer in time." : "The creator couldn't take this post."}</p>
      )}
      {canResend && !open && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button variant="ink" onClick={() => setOpen(true)}>Fix and send back</Button>
          <span className="text-[12px] text-ink-3">Or leave it: our team will offer it on another page or drop it.</span>
        </div>
      )}
      {canResend && open && (
        <div className="mt-3 grid gap-3">
          <fieldset>
            <legend className="block text-[11px] uppercase tracking-wider font-bold text-ink-3 mb-1.5">Caption for this page</legend>
            <div className="flex flex-wrap gap-2">
              {(["same", "custom"] as const).map((m) => (
                <label key={m} className={`flex items-center gap-2 h-9 px-3 border-2 cursor-pointer text-[13px] font-semibold bg-surface ${mode === m ? "border-ink" : "border-ink/15"}`}>
                  <input type="radio" name={`resend-${item.id}`} checked={mode === m} onChange={() => setMode(m)} className="accent-[#403cfa]" />
                  {m === "same" ? "Same as the campaign" : "Its own caption"}
                </label>
              ))}
            </div>
          </fieldset>
          {mode === "custom" && (
            <>
              <Field
                label="Caption"
                htmlFor={`resend-cap-${item.id}`}
                hint={`${caption.length}/${CAMPAIGN_LIMITS.captionMax} · ${tagCount}/${CAMPAIGN_LIMITS.hashtagsMax} hashtags · ${mentionCount}/${CAMPAIGN_LIMITS.mentionsMax} mentions`}
                error={captionBad ? "Instagram allows 2,200 characters, 30 hashtags and 20 @mentions" : null}
              >
                <textarea id={`resend-cap-${item.id}`} className={textareaCls} rows={4} value={caption} onChange={(e) => setCaption(e.target.value)} />
              </Field>
              <Field label="Hashtags" htmlFor={`resend-tags-${item.id}`} hint="Separate with spaces">
                <input id={`resend-tags-${item.id}`} className={inputCls} value={hashtags} onChange={(e) => setHashtags(e.target.value)} placeholder="#diwali #sale" />
              </Field>
            </>
          )}
          <p className="text-[12px] text-ink-3">
            The video or image and the page stay the same. The creator gets the post again and decides; you can send it back up to {CREATOR_RESEND_MAX} times.
          </p>
          {error && <ErrorBanner>{error}</ErrorBanner>}
          <div className="flex flex-wrap gap-2">
            <Button variant="ink" aria-live="polite" disabled={busy} onClick={send}>{busy ? "Sending…" : "Send back to the creator"}</Button>
            <Button variant="ghost" disabled={busy} onClick={() => { setOpen(false); setError(null); }}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  );
}
