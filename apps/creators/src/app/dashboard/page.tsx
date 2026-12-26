"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import useSWR from "swr";
import { ArrowRight, Check, Circle } from "lucide-react";
import { apiFetch, fetcher } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { errorSentence } from "@/lib/messages";
import { fmtDate } from "@/lib/format";
import { usePayoutAccount } from "@/lib/payout-account";
import type { CreatorMe, CreatorMeWithChecklist, CreatorOfferList } from "@/lib/types";
import { Banner, Loading, PageHead } from "@/components/ui";

// Overview: the onboarding checklist from GET /v1/creator/me — everything after sign-up happens
// here (owner, 2026-11-30): verify email → add pages (Instagram/YouTube/X by link, or Facebook) →
// a page brands can book → prices →
// WhatsApp booking requests (optional) → how you're paid (optional: tax details AND bank or UPI,
// GET /v1/creator/me/payout-account) → send for review.

export default function DashboardPage() {
  const { updateCreator } = useAuth();
  const { data: me, error, isLoading, mutate } = useSWR<CreatorMeWithChecklist>("/creator/me", fetcher, {
    revalidateOnFocus: true,
    dedupingInterval: 5_000,
  });

  // Bookings waiting on the creator belong on the first screen (before 2026-11-06 the Overview was
  // only the setup checklist, so an offer could sit unanswered until the creator opened Bookings).
  const { data: offers, error: offersError, mutate: retryOffers } = useSWR<CreatorOfferList>("/creator/offers", fetcher, { revalidateOnFocus: true, dedupingInterval: 5_000 });

  // Keep the header's cached name/status in step with the server.
  useEffect(() => {
    if (!me) return;
    const { checklist: _checklist, ...creator } = me;
    updateCreator(creator);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me]);

  if (isLoading && !me) return <Loading label="Loading your account…" />;
  if (error && !me) {
    return (
      <Banner tone="danger" role="alert" title="We couldn't load your account." action={<button className="btn btn-sm" onClick={() => mutate()}>Try again</button>}>
        {errorSentence(error)}
      </Banner>
    );
  }
  if (!me) return null;

  const first = me.name.split(" ")[0] || me.name;
  return (
    <div className="flex flex-col gap-8">
      <PageHead kicker="Overview" title={<>Hi {first}.</>}>
        Brands book promotion on your page through Digital Sukoon, and you approve every booking before anything is posted.
        Finish the steps below and our team will review your profile.
      </PageHead>
      <StatusBanner me={me} />
      {/* A failed bookings call used to show nothing at all, which reads as "no bookings waiting". */}
      {offersError && !offers && (
        <Banner tone="warn" title="Couldn't check your bookings." action={<button type="button" className="btn btn-sm" onClick={() => retryOffers()}>Try again</button>}>
          This is a loading problem. A booking may still be waiting for your answer: open Bookings to check.
        </Banner>
      )}
      <WaitingOnYou counts={offers?.counts} />
      <Checklist me={me} onChange={(next) => (next ? mutate({ ...me, ...next }, { revalidate: true }) : mutate())} />
    </div>
  );
}

function WaitingOnYou({ counts }: { counts?: CreatorOfferList["counts"] }) {
  if (!counts || (!counts.waiting && !counts.toPost)) return null;
  return (
    <div className="flex flex-col gap-3">
      {counts.waiting > 0 && (
        <Banner tone="warn" title={`${counts.waiting} booking${counts.waiting === 1 ? " is" : "s are"} waiting for your answer.`} action={<Link href="/offers" className="btn btn-sm">Open bookings</Link>}>
          A brand booked a post on one of your pages. Accept or decline it before the time shown — nothing is posted until you do.
        </Banner>
      )}
      {counts.toPost > 0 && (
        <Banner tone="info" title={`${counts.toPost} accepted post${counts.toPost === 1 ? "" : "s"} to post yourself.`} action={<Link href="/offers" className="btn btn-sm">Open bookings</Link>}>
          Post them on your page, then paste the link so we can pay you.
        </Banner>
      )}
    </div>
  );
}

function StatusBanner({ me }: { me: CreatorMeWithChecklist }) {
  switch (me.status) {
    case "in_review":
      return (
        <Banner tone="info" title="Your profile is in review.">
          You sent it on {fmtDate(me.submittedAt)}. Our team is checking your pages; we&apos;ll email {me.email} when we&apos;ve decided.
          Keep your Facebook connection in place meanwhile — if you disconnect, we can&apos;t check your pages.
        </Banner>
      );
    case "approved":
      return (
        <Banner tone="success" title="You're approved.">
          Welcome to Digital Sukoon Creators. Our team switches on each of your pages for booking and emails you when it does. Set your
          prices on the <Link href="/prices" className="underline">Prices</Link> page; each one shows when brands can book it. Keep your
          Facebook connection active: a page is only offered to brands while it is connected.
        </Banner>
      );
    case "rejected":
      return (
        <Banner tone="danger" title="Your profile wasn't approved this time.">
          {me.reviewNote && <p className="whitespace-pre-line"><span className="text-white font-semibold">Our note: </span>{me.reviewNote}</p>}
          <p className={me.reviewNote ? "mt-2" : ""}>
            You can make changes — for example connect a different page — and send your profile again below.
            Questions: <a className="underline" href="mailto:creators@digitalsukoon.com">creators@digitalsukoon.com</a>.
          </p>
        </Banner>
      );
    case "suspended":
      return (
        <Banner tone="danger" title="Your account is suspended.">
          {me.reviewNote && <p className="whitespace-pre-line"><span className="text-white font-semibold">Our note: </span>{me.reviewNote}</p>}
          <p className={me.reviewNote ? "mt-2" : ""}>
            Your pages aren&apos;t offered for booking while the account is suspended. Email{" "}
            <a className="underline" href="mailto:creators@digitalsukoon.com">creators@digitalsukoon.com</a> to talk to us.
          </p>
        </Banner>
      );
    default:
      return null;
  }
}

function Step({ n, done, title, optional, children }: { n: number; done: boolean; title: string; optional?: boolean; children: React.ReactNode }) {
  return (
    <li className="card p-5 sm:p-6 flex gap-4">
      <span
        className={`shrink-0 w-9 h-9 grid place-items-center border-2 font-extrabold text-sm ${done ? "bg-indigo border-indigo text-white" : "border-white/30 text-ink-3"}`}
        aria-hidden
      >
        {done ? <Check size={16} strokeWidth={3} /> : n}
      </span>
      <div className="min-w-0 flex-1">
        <h2 className="font-extrabold text-lg tracking-[-0.02em] flex items-center gap-2 flex-wrap">
          {title}
          <span className={`text-[11px] uppercase tracking-[0.1em] font-bold ${done ? "text-success" : "text-ink-4"}`}>
            {done ? "Done" : optional ? "Recommended" : "To do"}
          </span>
        </h2>
        <div className="mt-2 text-sm text-ink-3 leading-relaxed">{children}</div>
      </div>
    </li>
  );
}

/** POST /creator/auth/resend-verification: `sent` is false when the address was already confirmed. */
type ResendResult = { sent: boolean; alreadyVerified?: boolean };

function Checklist({ me, onChange }: { me: CreatorMeWithChecklist; onChange: (next?: CreatorMe) => void }) {
  const c = me.checklist;
  const [resend, setResend] = useState<{ state: "idle" | "sending" | "sent" | "verified"; error: string }>({ state: "idle", error: "" });
  const [submit, setSubmit] = useState<{ busy: boolean; error: string }>({ busy: false, error: "" });

  async function resendLink() {
    setResend({ state: "sending", error: "" });
    try {
      const r = await apiFetch<ResendResult>("/creator/auth/resend-verification", { method: "POST" });
      if (r.data?.alreadyVerified) {
        // Confirmed in another tab (or on another device) since this page loaded: say so and
        // re-read the account so the checklist ticks this step.
        setResend({ state: "verified", error: "" });
        onChange();
      } else if (r.data?.sent) {
        setResend({ state: "sent", error: "" });
      } else {
        setResend({ state: "idle", error: "We couldn't send a new link. Please try again in a moment." });
      }
    } catch (err: any) {
      setResend({
        state: "idle",
        error: err?.code === "TOO_SOON" ? "We sent one moments ago — wait two minutes before asking for another." : errorSentence(err),
      });
    }
  }

  async function sendForReview() {
    setSubmit({ busy: true, error: "" });
    try {
      const r = await apiFetch<CreatorMe>("/creator/me/submit", { method: "POST" });
      setSubmit({ busy: false, error: "" });
      onChange(r.data);
    } catch (err) {
      setSubmit({ busy: false, error: errorSentence(err) });
      onChange();
    }
  }

  const canSend = me.status === "draft" || me.status === "rejected";
  const priced = c.pricedPublishablePages ?? 0;
  const pricesDone = c.publishablePages > 0 && priced === c.publishablePages;
  const ready = c.emailVerified && c.publishablePages > 0 && priced > 0;
  const allOnNetwork = (c.connectedPages ?? 0) > 0 && c.networkPages === c.connectedPages;

  return (
    <section aria-labelledby="steps-title">
      <h2 id="steps-title" className="kicker mb-4">Your setup</h2>
      <ol className="flex flex-col gap-3">
        <Step n={1} done={c.emailVerified} title="Confirm your email">
          {c.emailVerified ? (
            <p>{me.email} is confirmed.</p>
          ) : (
            <>
              <p>Confirm <span className="text-white font-semibold break-all">{me.email}</span> with the link we email you — check spam too, and open it while signed in. No email? Send a new one.</p>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <button type="button" className="btn btn-ghost btn-sm" onClick={resendLink} disabled={resend.state === "sending"}>
                  {resend.state === "sending" ? <><span className="spinner" aria-hidden /> Sending…</> : "Send a new link"}
                </button>
                <span aria-live="polite" className="text-sm">
                  {resend.state === "sent" && <span className="text-success">Sent — check your inbox in a minute.</span>}
                  {resend.state === "verified" && <span className="text-success">Your email is already confirmed.</span>}
                  {resend.error && <span className="text-danger">{resend.error}</span>}
                </span>
              </div>
              <p className="mt-2 text-xs text-ink-4">Wrong address? Change it by emailing creators@digitalsukoon.com.</p>
            </>
          )}
        </Step>

        <Step n={2} done={c.connected} title="Add your pages">
          {c.connected ? (
            <p>Your pages are added. <Link href="/connect" className="text-indigo-light underline underline-offset-2">See or add more</Link>.</p>
          ) : (
            <>
              <p>Add your Instagram, YouTube or X by pasting your profile link — or sign in with Facebook to bring your Facebook Pages. Facebook isn&apos;t required.</p>
              <Link href="/connect" className="btn btn-sm mt-3">Add your pages <ArrowRight size={14} aria-hidden /></Link>
            </>
          )}
        </Step>

        <Step n={3} done={c.publishablePages > 0} title="A page brands can book">
          {c.publishablePages > 0 ? (
            <p>{c.publishablePages} {c.publishablePages === 1 ? "page is" : "pages are"} ready.</p>
          ) : (c.linkPages ?? 0) > 0 && !allOnNetwork ? (
            <>
              <p>Put the code we gave you in the bio of a page you added by link, then press Check on the Pages screen. An X page is checked by our team.</p>
              <Link href="/connect" className="btn btn-ghost btn-sm mt-3">Go to Pages <ArrowRight size={14} aria-hidden /></Link>
            </>
          ) : c.connected && allOnNetwork ? (
            <>
              <p>
                {c.connectedPages === 1 ? "The page you connected is" : `All ${c.connectedPages} pages you connected are`} already part of the Digital Sukoon network, so {c.connectedPages === 1 ? "it can't" : "they can't"} also be booked as creator {c.connectedPages === 1 ? "page" : "pages"}.
                {" "}To join as a creator, add a page of your own that isn&apos;t on our network — Instagram, YouTube or X by link, or a Facebook Page.
              </p>
              <p className="mt-2 text-sm text-ink-3">Work with us and manage these pages for Digital Sukoon? You don&apos;t need a creator account for them. Questions: <a href="mailto:creators@digitalsukoon.com" className="underline underline-offset-2">creators@digitalsukoon.com</a>.</p>
              <Link href="/connect" className="btn btn-ghost btn-sm mt-3">See your pages <ArrowRight size={14} aria-hidden /></Link>
            </>
          ) : c.connected ? (
            <>
              <p>None of your connected pages can publish yet. Usually Facebook didn&apos;t grant the publishing permission, or the Instagram account isn&apos;t a professional account linked to a Page you manage.</p>
              {(c.networkPages ?? 0) > 0 && <p className="mt-2 text-sm text-ink-3">{c.networkPages} of your pages {c.networkPages === 1 ? "is" : "are"} already on the Digital Sukoon network and can&apos;t be creator pages.</p>}
              <Link href="/connect" className="btn btn-ghost btn-sm mt-3">See what&apos;s missing <ArrowRight size={14} aria-hidden /></Link>
            </>
          ) : (
            <p>Once Facebook is connected, we check each page and show which ones we can publish to.</p>
          )}
        </Step>

        <Step n={4} done={pricesDone} title="Set your prices">
          {c.publishablePages === 0 ? (
            <p>Once a page of yours can publish, set what you want to be paid for one post on it — per reel, post and carousel, in rupees (₹).</p>
          ) : pricesDone ? (
            <p>
              {c.publishablePages === 1 ? "Your page has" : `All ${c.publishablePages} of your pages have`} a price.{" "}
              <Link href="/prices" className="text-indigo-light underline underline-offset-2">See or change your prices</Link>.
            </p>
          ) : (
            <>
              <p>
                Set what you want to be paid for one post on each page, in rupees (₹). {priced > 0 ? `${priced} of ${c.publishablePages} pages have a price.` : "Our team reviews your pages together with your prices."}
              </p>
              <Link href="/prices" className="btn btn-sm mt-3">Set your prices <ArrowRight size={14} aria-hidden /></Link>
            </>
          )}
        </Step>

        {me.whatsapp?.available && (
          <Step n={5} done={me.whatsapp.connected} title="Get booking requests on WhatsApp" optional>
            {me.whatsapp.connected ? (
              <p>Booking requests also come to your WhatsApp ending {me.whatsapp.numberHint?.replace(/•/g, "")}, with Approve and Decline buttons.</p>
            ) : (
              <>
                <p>Recommended. See each booking request on WhatsApp — a preview, the brand, the caption and your payout — and approve it there. Requests still come by email too.</p>
                <Link href="/settings#whatsapp" className="btn btn-ghost btn-sm mt-3">Connect WhatsApp <ArrowRight size={14} aria-hidden /></Link>
              </>
            )}
          </Step>
        )}

        <PayoutStep n={me.whatsapp?.available ? 6 : 5} me={me} />

        <Step n={me.whatsapp?.available ? 7 : 6} done={c.submitted} title="Send your profile for review">
          {me.status === "in_review" && <p>Sent on {fmtDate(me.submittedAt)}. We&apos;ll email you with the outcome.</p>}
          {me.status === "approved" && <p>Approved — you&apos;re part of Digital Sukoon Creators.</p>}
          {me.status === "suspended" && <p>Not available while your account is suspended.</p>}
          {canSend && (
            <>
              <p>
                {me.status === "rejected"
                  ? "Made your changes? Send your profile again and our team will take another look."
                  : "When the steps above are done, send your profile and our team will review your pages."}
              </p>
              {!ready && (
                <ul className="mt-2 list-none flex flex-col gap-1">
                  {!c.emailVerified && <li className="flex gap-2"><Circle size={8} className="mt-1.5 shrink-0" aria-hidden /> Confirm your email first.</li>}
                  {c.publishablePages === 0 && <li className="flex gap-2"><Circle size={8} className="mt-1.5 shrink-0" aria-hidden /> {allOnNetwork ? "Add a page of your own that isn't on the Digital Sukoon network first." : "Add at least one page brands can book first."}</li>}
                  {c.publishablePages > 0 && priced === 0 && <li className="flex gap-2"><Circle size={8} className="mt-1.5 shrink-0" aria-hidden /> Set your price for at least one page first.</li>}
                </ul>
              )}
              <div className="mt-3 flex flex-col gap-3">
                <div>
                  <button type="button" className="btn btn-sm" onClick={sendForReview} disabled={submit.busy || !ready}>
                    {submit.busy ? <><span className="spinner" aria-hidden /> Sending…</> : <>Send for review <ArrowRight size={14} aria-hidden /></>}
                  </button>
                </div>
                {submit.error && <Banner tone="danger" role="alert">{submit.error}</Banner>}
              </div>
            </>
          )}
        </Step>
      </ol>
    </section>
  );
}

/**
 * "How you're paid" (recommended — never needed to send for review): done only when BOTH the tax
 * details (GSTIN or PAN, on /creator/me) and the bank account or UPI id (GET
 * /v1/creator/me/payout-account) are on file. Until that answer arrives we don't say it's missing.
 */
function PayoutStep({ n, me }: { n: number; me: CreatorMeWithChecklist }) {
  const { data: account, error } = usePayoutAccount();
  const done = !!me.tax && !!account;
  const taxHint = me.tax?.hint ? ` (${me.tax.hint})` : "";
  if (done) {
    return (
      <Step n={n} done title="How you're paid" optional>
        <p>
          Your tax details{taxHint} and bank or UPI ({account.hint}) are saved.{" "}
          <Link href="/settings#payout" className="text-indigo-light underline underline-offset-2">Change them</Link>.
        </p>
      </Step>
    );
  }
  const next = !me.tax
    ? { href: "/settings#payout", label: "Add tax details" }
    : account === null
      ? { href: "/settings#payout-account", label: "Add bank or UPI" }
      : { href: "/settings#payout-account", label: "Open Settings" };
  return (
    <Step n={n} done={false} title="How you're paid" optional>
      <p>Recommended. We need two things before your first payout:</p>
      <ul className="mt-2 list-none flex flex-col gap-1.5">
        <PayoutPart done={!!me.tax}>
          {me.tax
            ? `Tax details saved${taxHint}.`
            : <>Your GSTIN if you&apos;re GST registered (you invoice us and we pay your price plus GST), or your PAN if you&apos;re not (tax is deducted at source).</>}
        </PayoutPart>
        <PayoutPart done={!!account}>
          {account
            ? `Bank or UPI saved (${account.hint}).`
            : account === null
              ? "The bank account or UPI id we pay you at."
              : error
                ? "We couldn't check your bank or UPI details just now — see Settings."
                : "Checking your bank or UPI details…"}
        </PayoutPart>
      </ul>
      <Link href={next.href} className="btn btn-ghost btn-sm mt-3">{next.label} <ArrowRight size={14} aria-hidden /></Link>
    </Step>
  );
}

function PayoutPart({ done, children }: { done: boolean; children: React.ReactNode }) {
  return (
    <li className="flex gap-2">
      {done ? <Check size={14} strokeWidth={3} className="mt-1 shrink-0 text-success" aria-label="Done" /> : <Circle size={8} className="mt-1.5 shrink-0" aria-hidden />}
      <span>{children}</span>
    </li>
  );
}
