"use client";
import Link from "next/link";
import useSWR from "swr";
import { ExternalLink } from "lucide-react";
import { indianFyLabel } from "@dashmani/shared/src/campaign/marketplace";
import { fetcher } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { errorSentence } from "@/lib/messages";
import { fmtDate, fmtYmd, rupees } from "@/lib/format";
import { SUPPORT_EMAIL, supportMailto } from "@/lib/support";
import type { CreatorEarnings, EarningPayment, EarningPost, InvoiceTo } from "@/lib/types";
import { Banner, Loading, PageHead } from "@/components/ui";

// Earnings (2026-12-14): what the creator's booked posts have earned — upcoming (accepted, not
// live yet), waiting for payment, being checked by our team, paid or not paid — and every payment
// we recorded, from GET /v1/creator/earnings. Only the brand and the format of a post are shown,
// never the campaign's own name. Totals are the server's sums over every post; the lists are capped.
// GST-registered creators also get the "Invoice us for these posts" block (we pay against their invoice).

/** GST a registered creator adds to their price: 18%, worked out per post (as the payout desk does). */
const GST_PCT = 18;
const gstOn = (paise: number) => Math.round((paise * GST_PCT) / 100);
/** The API lists at most this many posts (the totals still count every one). */
const POSTS_SHOWN_MAX = 300;

const PLATFORM_LABEL: Record<string, string> = { instagram: "Instagram", facebook: "Facebook", youtube: "YouTube" };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type EarningsKey = readonly ["/creator/earnings", string];

export default function EarningsPage() {
  const { creator } = useAuth();
  // Keyed by the creator, so a second account signed in on this browser never sees these figures
  // from the cache (no SWR cache clear on sign-out).
  const key: EarningsKey | null = creator ? ["/creator/earnings", creator.id] : null;
  const { data, error, isLoading, mutate } = useSWR<CreatorEarnings>(key, ([path]: EarningsKey) => fetcher<CreatorEarnings>(path), {
    revalidateOnFocus: true,
    dedupingInterval: 5_000,
  });

  if (isLoading && !data) return <Loading label="Loading your earnings…" />;
  if (error && !data) {
    return (
      <Banner tone="danger" role="alert" title="We couldn't load your earnings." action={<button className="btn btn-sm" onClick={() => mutate()}>Try again</button>}>
        {errorSentence(error)}
      </Banner>
    );
  }
  if (!data) return null;

  const { totals, posts, payments } = data;
  const waiting = posts.filter((p) => p.status === "waiting");
  const nothingYet =
    posts.length === 0 && payments.length === 0 &&
    totals.waitingPosts === 0 && totals.upcomingPosts === 0 && totals.checkingPosts === 0 && totals.fy.grossPaise === 0;

  return (
    <div className="flex flex-col gap-8">
      <PageHead kicker="Earnings" title="Earnings">
        What your booked posts have earned, what is waiting for payment, and every payment we have made to you. Digital Sukoon
        Private Limited pays you by hand, in Indian rupees, after each post is live and checked.
      </PageHead>

      <PaidToLine data={data} />

      {nothingYet ? (
        <div className="card p-6 text-sm text-ink-3">
          No earnings yet. When you accept a booking it shows here as upcoming; once the post is live it waits here until we pay it.{" "}
          <Link href="/offers" className="underline">See your bookings</Link>.
        </div>
      ) : (
        <>
          <Totals data={data} />
          {data.invoiceTo && waiting.length > 0 && (
            <InvoiceUs to={data.invoiceTo} posts={waiting} waitingPosts={totals.waitingPosts} creatorName={creator?.name ?? null} />
          )}
          <PostsList posts={posts} />
          <PaymentsList payments={payments} />
        </>
      )}
    </div>
  );
}

/** Where we pay you and your tax route — or what is missing before we can pay you. */
function PaidToLine({ data }: { data: CreatorEarnings }) {
  const { payoutAccount: account, tax } = data;
  if (!account || !tax) {
    return (
      <Banner
        tone="warn"
        title={!account && !tax ? "Add your payout details so we can pay you." : !account ? "Add where we pay you." : "Add your tax details."}
        action={<Link href={!tax ? "/settings#payout" : "/settings#payout-account"} className="btn btn-sm">Go to Settings</Link>}
      >
        <ul className="list-disc pl-5 space-y-1">
          {!tax && <li>Your GSTIN if you&apos;re GST registered, or your PAN if you&apos;re not.</li>}
          {!account && <li>The bank account or UPI id we send your money to.</li>}
        </ul>
        <p className="mt-2">We need {!account && !tax ? "both" : "it"} before we can pay you.</p>
      </Banner>
    );
  }
  return (
    <p className="text-sm text-ink-3 -mt-4 leading-relaxed">
      We pay you at <b className="text-white">{account.hint}</b> · {tax.route === "gst" ? "GST registered" : "Not GST registered"}
      {tax.hint ? ` (${tax.hint})` : ""}.{" "}
      <Link href="/settings#payout-account" className="underline text-white">Change in Settings</Link>
    </p>
  );
}

function Totals({ data }: { data: CreatorEarnings }) {
  const t = data.totals;
  const fy = t.fy;
  const gst = data.tax?.route === "gst";
  // A row that can only ever be ₹0 for this creator says nothing; show it once it has money or applies.
  const showGst = fy.gstPaise > 0 || gst;
  const showTds = fy.tdsPaise > 0 || !gst;
  return (
    <section aria-labelledby="totals-title" className="flex flex-col gap-3">
      <h2 id="totals-title" className="sr-only">Totals</h2>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div className="card p-5 flex flex-col gap-1">
          <p className="kicker">Waiting for payment</p>
          <p className="text-3xl font-extrabold tracking-[-0.03em] tabular-nums">{rupees(t.waitingPaise)}</p>
          <p className="text-[13px] text-ink-3 leading-relaxed">
            {plural(t.waitingPosts, "live post")}.{" "}
            {data.payoutDays != null
              ? `We aim to pay within ${plural(data.payoutDays, "day")} of a post going live.`
              : "We pay after each post is live and checked."}
            {gst && t.waitingPosts > 0 && " Send us your GST invoice for them — see below."}
          </p>
        </div>
        <div className="card p-5 flex flex-col gap-1">
          <p className="kicker">Upcoming</p>
          <p className="text-3xl font-extrabold tracking-[-0.03em] tabular-nums">{rupees(t.upcomingPaise)}</p>
          <p className="text-[13px] text-ink-3 leading-relaxed">{plural(t.upcomingPosts, "accepted post")} not live yet.</p>
        </div>
        <div className="card p-5 flex flex-col gap-2 sm:col-span-2 lg:col-span-1">
          <p className="kicker">This financial year ({indianFyLabel(fy.fyStart)})</p>
          <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 text-sm">
            <dt className="text-ink-3">Earned</dt>
            <dd className="text-right font-bold tabular-nums">{rupees(fy.grossPaise)}</dd>
            {showGst && (
              <>
                <dt className="text-ink-3">GST paid to you</dt>
                <dd className="text-right font-bold tabular-nums">{rupees(fy.gstPaise)}</dd>
              </>
            )}
            {showTds && (
              <>
                <dt className="text-ink-3">
                  TDS deducted
                  <span className="block text-[12px] text-ink-4">In your Form 26AS; we send the certificate each quarter.</span>
                </dt>
                <dd className="text-right font-bold tabular-nums">{rupees(fy.tdsPaise)}</dd>
              </>
            )}
            {/* -mr-4 pr-4: the rule runs on through the column gap to the amount's (one line, not two). */}
            <dt className="text-ink-3 border-t-2 border-border pt-1.5 -mr-4 pr-4">Received</dt>
            <dd className="text-right font-extrabold tabular-nums border-t-2 border-border pt-1.5">{rupees(fy.netPaise)}</dd>
          </dl>
          <p className="text-[12px] text-ink-4">Payments dated from {fmtYmd(fy.fyStart)}.</p>
        </div>
      </div>
      {t.checkingPosts > 0 && (
        <p className="text-[13px] text-ink-3">
          Our team is checking {plural(t.checkingPosts, "live post")} first, so {t.checkingPosts === 1 ? "it isn't" : "they aren't"} in
          “Waiting for payment” yet — {t.checkingPosts === 1 ? "it's" : "they're"} marked below.
        </p>
      )}
    </section>
  );
}

/** For GST-registered creators: who to invoice, for which posts, and for how much. */
function InvoiceUs({ to, posts, waitingPosts, creatorName }: { to: InvoiceTo; posts: EarningPost[]; waitingPosts: number; creatorName: string | null }) {
  const amount = posts.reduce((s, p) => s + (p.payoutPaise ?? 0), 0);
  const gst = posts.reduce((s, p) => s + gstOn(p.payoutPaise ?? 0), 0);
  const subject = `GST invoice from ${creatorName ?? "a creator"}`;
  return (
    <section aria-labelledby="invoice-title" className="card p-5 sm:p-6 flex flex-col gap-4">
      <div>
        <h2 id="invoice-title" className="text-xl font-extrabold tracking-[-0.03em]">Invoice us for these posts</h2>
        <p className="mt-1 text-sm text-ink-3 leading-relaxed max-w-2xl">
          You&apos;re GST registered, so we pay against your GST invoice: your price plus GST. Send us a GST invoice for the posts below (one invoice can cover them all),
          addressed to:
        </p>
      </div>
      <dl className="grid gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[120px_minmax(0,1fr)]">
        <dt className="text-[12px] uppercase tracking-[0.1em] text-ink-3">Bill to</dt>
        <dd className="text-white font-semibold break-words">{to.legalName}</dd>
        <dt className="text-[12px] uppercase tracking-[0.1em] text-ink-3">GSTIN</dt>
        <dd className="font-mono select-all break-all">{to.gstin ?? "—"}</dd>
        <dt className="text-[12px] uppercase tracking-[0.1em] text-ink-3">Address</dt>
        <dd className="break-words">{to.address ?? "—"}</dd>
      </dl>
      <ul className="flex flex-col divide-y divide-border border-y-2 border-border">
        {posts.map((p) => (
          <li key={p.itemId} className="py-2 flex flex-wrap items-baseline gap-x-4 gap-y-0.5 text-sm">
            <span className="min-w-0 flex-1 basis-[220px] break-words">
              {p.campaign.brand} · {p.formatLabel} on {p.page.name}
              {p.postedAt && <span className="text-ink-3"> · live since {fmtDate(p.postedAt)}</span>}
            </span>
            <span className="tabular-nums font-bold">{rupees(p.payoutPaise)}</span>
          </li>
        ))}
      </ul>
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 text-sm max-w-sm w-full sm:ml-auto">
        <dt className="text-ink-3">Amount</dt>
        <dd className="text-right tabular-nums">{rupees(amount)}</dd>
        <dt className="text-ink-3">GST at {GST_PCT}%</dt>
        <dd className="text-right tabular-nums">{rupees(gst)}</dd>
        <dt className="text-white font-bold border-t-2 border-border pt-1 -mr-4 pr-4">Invoice total</dt>
        <dd className="text-right tabular-nums font-extrabold border-t-2 border-border pt-1">{rupees(amount + gst)}</dd>
      </dl>
      {posts.length < waitingPosts && (
        <p className="text-[13px] text-attention">
          These are your newest {plural(posts.length, "waiting post")} of {waitingPosts}. Write to us for the full list before you invoice.
        </p>
      )}
      <p className="text-sm text-ink-3">
        Email the invoice to{" "}
        <a className="underline text-white" href={`mailto:${to.email}?subject=${encodeURIComponent(subject)}`}>{to.email}</a>. We record the
        payment against it and email you when it&apos;s paid.
      </p>
    </section>
  );
}

function PostsList({ posts }: { posts: EarningPost[] }) {
  return (
    <section aria-labelledby="posts-title" className="flex flex-col gap-3">
      <h2 id="posts-title" className="text-xl font-extrabold tracking-[-0.03em]">Your posts</h2>
      {posts.length === 0 ? (
        <div className="card p-6 text-sm text-ink-3">No upcoming or live posts right now.</div>
      ) : (
        <ul className="flex flex-col gap-3">
          {posts.map((p) => <PostRow key={p.itemId} p={p} />)}
        </ul>
      )}
      {posts.length >= POSTS_SHOWN_MAX && (
        <p className="text-[13px] text-ink-3">Showing your newest {posts.length} posts. The totals above count every post.</p>
      )}
    </section>
  );
}

const CHIP: Record<EarningPost["status"], { label: string; cls: string }> = {
  upcoming: { label: "Upcoming", cls: "border-indigo/60 text-indigo-light" },
  waiting: { label: "Waiting for payment", cls: "border-attention/60 text-attention" },
  checking: { label: "Being checked", cls: "border-white/30 text-ink-3" },
  paid: { label: "Paid", cls: "border-success/60 text-success" },
  not_paid: { label: "Not paid", cls: "border-white/30 text-ink-3" },
};

function StatusChip({ p }: { p: EarningPost }) {
  const s = p.status === "waiting" && p.late ? { label: "Running late", cls: "border-danger/60 text-danger" } : CHIP[p.status];
  return <span className={`inline-flex items-center h-6 px-2 border-2 text-[11px] font-bold uppercase tracking-[0.08em] whitespace-nowrap ${s.cls}`}>{s.label}</span>;
}

/** The sentence under a post: where its payment stands. */
function StatusLine({ p }: { p: EarningPost }) {
  switch (p.status) {
    case "upcoming":
      return <p className="text-[13px] text-ink-3">Accepted — not live yet.</p>;
    case "waiting":
      if (p.late && p.expectedBy) {
        return (
          <p className="text-[13px] text-attention">
            Running late — we aimed to pay by {fmtYmd(p.expectedBy)}. Write to us at{" "}
            <a
              className="underline"
              href={supportMailto(`Payment for ${p.campaign.brand} on ${p.page.name} (${p.itemId})`, `We aimed to pay by ${fmtYmd(p.expectedBy)}.\n\n`)}
            >
              {SUPPORT_EMAIL}
            </a>{" "}
            if you&apos;d like an update.
          </p>
        );
      }
      return <p className="text-[13px] text-ink-3">Waiting for payment{p.expectedBy ? ` · expected by ${fmtYmd(p.expectedBy)}` : ""}.</p>;
    case "checking":
      return <p className="text-[13px] text-ink-3">{p.note ?? "Our team is checking this post."}</p>;
    case "paid": {
      const reduced = p.amountPaise != null && p.payoutPaise != null && p.amountPaise < p.payoutPaise;
      return (
        <p className="text-[13px] text-success">
          Paid on {fmtYmd(p.payment?.paidOn)}{p.payment?.code ? ` (${p.payment.code})` : ""}.
          {reduced && <span className="text-ink-3"> {rupees(p.amountPaise)} of {rupees(p.payoutPaise)}{p.note ? ` — ${p.note}` : ""}</span>}
        </p>
      );
    }
    case "not_paid":
      return <p className="text-[13px] text-ink-3">Not paid{p.note ? ` — ${p.note}` : ""}.</p>;
  }
}

function PostRow({ p }: { p: EarningPost }) {
  const amount =
    p.status === "paid" ? { value: rupees(p.amountPaise ?? p.payoutPaise), label: "Paid", strike: false }
    : p.status === "not_paid" ? { value: rupees(p.payoutPaise), label: "Not paid", strike: true }
    : { value: rupees(p.payoutPaise), label: "Your payout", strike: false };
  return (
    <li className="card p-4 sm:p-5 flex flex-wrap items-start gap-x-5 gap-y-2">
      <div className="min-w-0 flex-1 basis-[240px] flex flex-col gap-0.5">
        <p className="font-bold text-white break-words">{p.campaign.brand} · {p.formatLabel}</p>
        <p className="text-[13px] text-ink-3 break-words">
          {p.page.name}{p.page.handle ? ` (@${p.page.handle})` : ""} · {PLATFORM_LABEL[p.platform] ?? p.platform}
          {p.postedAt ? ` · live since ${fmtDate(p.postedAt)}` : ""}
        </p>
        <StatusLine p={p} />
        {p.permalink && (
          <a href={p.permalink} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[13px] text-indigo-light hover:underline w-fit mt-0.5">
            View the post <ExternalLink size={13} aria-hidden />
          </a>
        )}
      </div>
      {/* Right-aligned beside the post from `sm`; on a phone it wraps under it, so it lines up left. */}
      <div className="sm:text-right shrink-0">
        <p className={`font-bold tabular-nums ${amount.strike ? "line-through text-ink-3" : ""}`}>{amount.value}</p>
        <p className="text-[11px] uppercase tracking-[0.08em] text-ink-3">{amount.label}</p>
      </div>
      <StatusChip p={p} />
    </li>
  );
}

function PaymentsList({ payments }: { payments: EarningPayment[] }) {
  return (
    <section aria-labelledby="payments-title" className="flex flex-col gap-3">
      <h2 id="payments-title" className="text-xl font-extrabold tracking-[-0.03em]">Payments</h2>
      {payments.length === 0 ? (
        <div className="card p-6 text-sm text-ink-3">No payments yet. Each payment we make to you shows here, with the posts it covers.</div>
      ) : (
        <ul className="flex flex-col gap-3">
          {payments.map((p) => <PaymentRow key={p.id} p={p} />)}
        </ul>
      )}
    </section>
  );
}

function PaymentRow({ p }: { p: EarningPayment }) {
  const voided = p.status === "voided";
  const strike = voided ? "line-through text-ink-4" : "";
  const details = [
    p.paidToHint ? `Paid to ${p.paidToHint}` : null,
    p.taxHint,
    p.invoiceRef ? `Your invoice ${p.invoiceRef}${p.invoiceDate ? ` (${fmtYmd(p.invoiceDate)})` : ""}` : null,
  ].filter(Boolean);
  return (
    <li className="card p-4 sm:p-5 flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <p className={`font-bold font-mono ${voided ? "line-through text-ink-3" : "text-white"}`}>{p.code}</p>
        <p className={`text-[13px] ${voided ? strike : "text-ink-3"}`}>
          Paid on {fmtYmd(p.paidOn)} · {p.modeLabel}{p.reference ? ` · Ref ${p.reference}` : ""}
        </p>
        <p className={`sm:ml-auto font-bold tabular-nums ${strike}`}>
          {rupees(p.netPaise)} <span className="text-[11px] uppercase tracking-[0.08em] text-ink-3 font-normal">received</span>
        </p>
      </div>
      <p className={`text-[13px] tabular-nums ${voided ? strike : "text-ink-3"}`}>
        For {plural(p.posts, "post")}: {rupees(p.grossPaise)}
        {p.gstPaise > 0 && <> + GST {rupees(p.gstPaise)}</>}
        {p.tdsPaise > 0 && <> − TDS {rupees(p.tdsPaise)}{p.tdsSection ? ` (section ${p.tdsSection})` : ""}</>}
        {(p.gstPaise > 0 || p.tdsPaise > 0) && <> = {rupees(p.netPaise)}</>}
      </p>
      {details.length > 0 && <p className={`text-[12px] break-words ${voided ? strike : "text-ink-4"}`}>{details.join(" · ")}</p>}
      {voided && <p className="text-[13px] text-attention">{p.note ?? "This payment record was cancelled. The posts are waiting for payment again."}</p>}
    </li>
  );
}
