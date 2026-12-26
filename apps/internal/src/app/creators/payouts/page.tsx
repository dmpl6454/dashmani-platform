"use client";
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { mutate as mutateGlobal } from "swr";
import { ChevronLeft, Download, ExternalLink, RefreshCw, SlidersHorizontal } from "lucide-react";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useAuth } from "@/lib/auth";
import { isAdminUser } from "@/lib/roles";
import { PAYOUT_MODES, PAYOUT_MODE_LABELS, indianFyLabel, type PayoutMode } from "@dashmani/shared/src/campaign/marketplace";
import { PAYOUT_FLOOR_DAY, PAYOUT_MAX_PAISE } from "@dashmani/shared/src/validators/marketplace";
import { CAMPAIGN_PLATFORM_LABELS } from "@dashmani/shared/src/validators/campaign";
import { TDS_SECTIONS, sectionForRate, tdsAt } from "@dashmani/shared/src/sales/tds";
import {
  MarketplaceApiError, daysBetween, deskKey, downloadPayoutsCsv, errorText, fmtDay, fmtInstantDay, isHistoryKey, localTodayYmd,
  measuredAfterText, parseRupees, payoutErrorText, recordPayout, roundToRupee, rupeesText, useDueCreators, useMarketplaceSettings,
  usePayoutDesk, usePayoutHistory, voidPayout, type DecisionItem, type DeskItem, type DueCreator, type HistoryFilter, type PayoutDesk,
  type PayoutRecord, type RecordPayoutBody,
} from "@/lib/marketplace";
import { AdminOnlyNotice, CopyButton, Note } from "@/components/marketplace-ui";
import { BTN_GHOST, BTN_GOLD, BTN_RED, CARD, INPUT, ErrorBar, PageHead, Pill, compact, rupees } from "../../campaigns/_ds";
import { CreatorStatusPill } from "../_status";

// The creator payout desk (admins). Due → one creator's panel → record a payment against their
// live posts; History → every record, void a mistaken one, download the accountants' CSV.
// API: routes/creator-payouts.routes.ts. The money is always worked out again on the server:
// what this screen adds up is a preview. Bank / UPI and tax numbers are shown only here, and only
// inside the open creator's panel (each open is audit-logged on the API).

const GST_RATE_PCT = 18;
const TDS_QUICK_BP = [100, 200, 1000] as const;
const SECTION_LABEL: Record<string, string> = {
  "194C": "194C — contracts (advertising)",
  "194J": "194J — professional fees",
  "194H": "194H — commission",
  other: "Other",
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

const lateDays = (expectedBy: string | null, today: string): number | null => {
  if (!expectedBy) return null;
  const d = daysBetween(`${expectedBy}T00:00:00Z`, `${today}T00:00:00Z`);
  return d;
};

function LateLabel({ expectedBy, days }: { expectedBy: string | null; days: number | null }) {
  if (!expectedBy || days == null) return <span className="text-ds-t4">—</span>;
  if (days > 0) return <span className="text-[#FB7185] font-semibold">{days} day{days === 1 ? "" : "s"} late</span>;
  return <span className="text-ds-t2">Due {fmtDay(expectedBy)}</span>;
}

// ── Page ──────────────────────────────────────────────────────────────────────────────────────

export default function CreatorPayoutsPage() {
  usePageTitle("Creator payouts");
  const { user } = useAuth();
  const admin = isAdminUser(user);
  const [tab, setTab] = useState<"due" | "history">("due");
  const [selected, setSelected] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ tone: "ok" | "warn"; text: string } | null>(null);
  const { data: due } = useDueCreators(admin);

  // Deep links: /creators/payouts?creator=<id> opens that creator's panel; ?tab=history the history.
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    if (p.get("tab") === "history") setTab("history");
    const c = p.get("creator");
    if (c && UUID_RE.test(c)) setSelected(c);
  }, []);

  const syncUrl = (t: "due" | "history", creator: string | null) => {
    const p = new URLSearchParams();
    if (t === "history") p.set("tab", "history");
    if (t === "due" && creator) p.set("creator", creator);
    const qs = p.toString();
    window.history.replaceState(null, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  };

  const closeDesk = (creatorId: string | null) => {
    // Forget the decrypted details as soon as the panel closes (they are re-read when reopened).
    if (creatorId) void mutateGlobal(deskKey(creatorId), undefined, { revalidate: false });
    setSelected(null);
    syncUrl("due", null);
  };

  if (!admin) return <AdminOnlyNotice what="creator payouts" />;

  const owed = due?.reduce((s, r) => s + r.grossPaise, 0) ?? 0;
  const late = due?.filter((r) => (r.daysLate ?? 0) > 0).length ?? 0;

  return (
    <div className="pb-12">
      <Link href="/creators" className="mt-6 inline-flex items-center gap-1 text-[12.5px] text-ds-t3 hover:text-ds-text"><ChevronLeft className="h-4 w-4" />All creators</Link>
      <PageHead
        title="Creator payouts"
        sub={!due ? "Loading…" : due.length === 0 ? "Nothing waiting to be paid." : `${due.length} creator${due.length === 1 ? "" : "s"} to pay · ${rupees(owed)} owed before GST and TDS${late ? ` · ${late} late` : ""}`}
        right={<Link href="/creators/marketplace" className={BTN_GHOST}><SlidersHorizontal className="h-4 w-4" />Marketplace settings</Link>}
      />

      <div className="flex gap-1.5 mb-4" role="tablist" aria-label="Payouts">
        {(["due", "history"] as const).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => { setTab(t); syncUrl(t, t === "due" ? selected : null); }}
            className={`h-9 px-3.5 rounded-full text-[12.5px] font-semibold border transition-colors ${tab === t ? "border-ds-gold text-ds-gold bg-[rgba(233,189,98,.08)]" : "border-ds-line2 text-ds-t2 hover:text-ds-text"}`}
          >
            {t === "due" ? "To pay" : "History"}
          </button>
        ))}
      </div>

      {banner && (
        <div className="mb-4">
          <div
            role="status"
            className={`px-3.5 py-2.5 rounded-[8px] text-[12.5px] flex justify-between gap-3 border ${banner.tone === "warn" ? "bg-[rgba(233,189,98,.08)] border-[rgba(233,189,98,.35)] text-ds-gold" : "bg-[rgba(0,215,160,.08)] border-[rgba(0,215,160,.3)] text-ds-teal"}`}
          >
            <span>{banner.text}</span>
            <button type="button" className="hover:text-ds-text" onClick={() => setBanner(null)} aria-label="Dismiss">×</button>
          </div>
        </div>
      )}

      {tab === "due" && !selected && (
        <DueList onOpen={(id) => { setBanner(null); setSelected(id); syncUrl("due", id); }} />
      )}
      {tab === "due" && selected && (
        <Desk
          creatorId={selected}
          onClose={() => closeDesk(selected)}
          onRecorded={(rec, name) => {
            const paid = rec.grossPaise > 0;
            setBanner({
              tone: "ok",
              text: paid
                ? `Recorded ${rec.code}: ${rupees(rec.netPaise)} to ${name} for ${rec.posts} post${rec.posts === 1 ? "" : "s"}. We're emailing them the details.`
                : `Recorded ${rec.code}: ${rec.posts} post${rec.posts === 1 ? "" : "s"} marked not paid. No money moved; the creator sees your reason.`,
            });
            void mutateGlobal("/admin/creator-payouts/due");
            void mutateGlobal(isHistoryKey);
            closeDesk(selected);
          }}
        />
      )}
      {tab === "history" && <History onBanner={setBanner} />}
    </div>
  );
}

// ── Due list ──────────────────────────────────────────────────────────────────────────────────

function DueList({ onOpen }: { onOpen: (creatorId: string) => void }) {
  const { data, error, isLoading, mutate } = useDueCreators(true);
  const { data: settings } = useMarketplaceSettings(true);
  // Most overdue first; with no pay date set, the oldest waiting post first (as the API sends it).
  const rows = useMemo(
    () =>
      [...(data ?? [])].sort(
        (a, b) =>
          (b.daysLate ?? -1) - (a.daysLate ?? -1) ||
          (a.oldestPostedAt ? +new Date(a.oldestPostedAt) : Infinity) - (b.oldestPostedAt ? +new Date(b.oldestPostedAt) : Infinity),
      ),
    [data],
  );

  return (
    <div className="grid gap-4">
      {settings && settings.payoutDays == null && (
        <Note tone="info">
          No pay date is set, so nothing shows as late and creators see no expected date. Set payout days in{" "}
          <Link href="/creators/marketplace" className="underline hover:text-ds-text">Marketplace settings</Link>.
        </Note>
      )}
      {error && !data && (
        <div className="grid gap-3">
          <ErrorBar message={errorText(error, "Couldn't load who is owed.")} />
          <div><button type="button" className={BTN_GHOST} onClick={() => mutate()}>Try again</button></div>
        </div>
      )}
      <section className={`${CARD} overflow-hidden`}>
        {!data && isLoading && <div className="py-14 text-center text-ds-t3 text-[13px]">Loading…</div>}
        {data && rows.length === 0 && (
          <div className="py-14 text-center text-ds-t3 text-[13px]">Nothing to pay right now. A creator&apos;s post appears here once it is live.</div>
        )}
        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-[13px] min-w-[920px]">
              <thead>
                <tr className="text-left text-[11.5px] uppercase tracking-[.06em] text-ds-t3 border-b border-[#132430]">
                  <th className="px-5 py-3 font-semibold">Creator</th>
                  <th className="px-3 py-3 font-semibold text-right">Posts</th>
                  <th className="px-3 py-3 font-semibold text-right">Owed</th>
                  <th className="px-3 py-3 font-semibold">Oldest post</th>
                  <th className="px-3 py-3 font-semibold">Pay by</th>
                  <th className="px-3 py-3 font-semibold">Paid to</th>
                  <th className="px-3 py-3 font-semibold">Tax</th>
                  <th className="px-5 py-3 font-semibold"><span className="sr-only">Open</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => <DueRow key={r.creator.id} r={r} onOpen={onOpen} />)}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function DueRow({ r, onOpen }: { r: DueCreator; onOpen: (id: string) => void }) {
  return (
    <tr className="border-b border-[#132430] last:border-0 hover:bg-ds-hover transition-colors align-top">
      <td className="px-5 py-3 max-w-[260px]">
        <button type="button" onClick={() => onOpen(r.creator.id)} className="font-semibold text-ds-text hover:text-ds-gold truncate block text-left max-w-full" title={r.creator.name ?? undefined}>
          {r.creator.name ?? "Unknown creator"}
        </button>
        <div className="text-[11.5px] text-ds-t3 truncate">{r.creator.email ?? "—"}</div>
        {r.creator.status && r.creator.status !== "approved" && <div className="mt-1"><CreatorStatusPill status={r.creator.status} /></div>}
      </td>
      <td className="px-3 py-3 text-right tabular-nums text-ds-text">
        {r.posts}
        {r.checkingPosts > 0 && <div className="text-[11.5px] text-ds-gold whitespace-nowrap">+{r.checkingPosts} to decide</div>}
      </td>
      <td className="px-3 py-3 text-right tabular-nums font-semibold text-ds-text">{rupees(r.grossPaise)}</td>
      <td className="px-3 py-3 text-ds-t2 whitespace-nowrap">{fmtInstantDay(r.oldestPostedAt)}</td>
      <td className="px-3 py-3 whitespace-nowrap"><LateLabel expectedBy={r.expectedBy} days={r.daysLate} /></td>
      <td className="px-3 py-3">
        {r.payoutAccount ? (
          <>
            <div className="text-ds-t2 whitespace-nowrap">{r.payoutAccount.hint}</div>
            {r.payoutAccount.changedRecently && <div className="text-[11.5px] text-ds-gold">Changed in the last 7 days</div>}
          </>
        ) : (
          <span className="text-ds-gold">No payout details</span>
        )}
      </td>
      <td className="px-3 py-3 whitespace-nowrap">{r.tax ? <span className="text-ds-t2">{r.tax.hint ?? (r.tax.route === "gst" ? "GST registered" : "PAN on file")}</span> : <span className="text-ds-gold">No PAN or GSTIN</span>}</td>
      <td className="px-5 py-3 text-right">
        <button type="button" className={BTN_GHOST} onClick={() => onOpen(r.creator.id)}>Open</button>
      </td>
    </tr>
  );
}

// ── One creator's desk ────────────────────────────────────────────────────────────────────────

type RowState = { ticked: boolean; amount: string; reason: string };
type Line = {
  item: DeskItem;
  decision: boolean;
  full: number;
  /** Parsed amount in paise; null when what was typed isn't an amount. */
  amount: number | null;
  reason: string;
  needsReason: boolean;
  problem: string | null;
};

const fullOf = (i: DeskItem) => (i.payoutPaise != null && i.payoutPaise > 0 ? i.payoutPaise : 0);

function Desk({
  creatorId, onClose, onRecorded,
}: { creatorId: string; onClose: () => void; onRecorded: (rec: PayoutRecord, name: string) => void }) {
  const { data: desk, error, isLoading, isValidating, mutate } = usePayoutDesk(creatorId);
  const [rows, setRows] = useState<Record<string, Partial<RowState>>>({});
  const [gstTyped, setGstTyped] = useState<string | null>(null);
  const [tds, setTds] = useState("");
  const [tdsSection, setTdsSection] = useState("");
  const [invoiceRef, setInvoiceRef] = useState("");
  const [invoiceDate, setInvoiceDate] = useState("");
  const [paidOn, setPaidOn] = useState(() => localTodayYmd());
  const [mode, setMode] = useState<PayoutMode | null>(null);
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  /** Set by the first press of Record: from then on the problems list follows every change. */
  const [tried, setTried] = useState(false);
  const [serverProblems, setServerProblems] = useState<string[]>([]);
  const [apiErr, setApiErr] = useState<{ text: string; reload: boolean } | null>(null);
  const [rowErr, setRowErr] = useState<Record<string, string>>({});
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const today = localTodayYmd();

  if (error && !desk) {
    return (
      <div className="grid gap-3">
        <button type="button" onClick={onClose} className="justify-self-start inline-flex items-center gap-1 text-[12.5px] text-ds-t3 hover:text-ds-text"><ChevronLeft className="h-4 w-4" />Back to the list</button>
        <ErrorBar message={errorText(error, "Couldn't open this creator's payouts.")} />
        <div><button type="button" className={BTN_GHOST} onClick={() => mutate()}>Try again</button></div>
      </div>
    );
  }
  if (!desk) return <div className="text-ds-t3 text-[13px]">{isLoading ? "Loading…" : ""}</div>;

  const gstRoute = desk.tax?.route === "gst";
  const account = desk.payoutAccount;
  const details = account?.details ?? null;
  const defaultMode: PayoutMode = details?.kind === "upi" ? "upi" : details?.kind === "bank" ? "bank_transfer" : "other";
  const modeNow: PayoutMode = mode ?? defaultMode;

  const stateOf = (i: DeskItem, decision: boolean): RowState => ({
    ticked: rows[i.itemId]?.ticked ?? !decision,
    amount: rows[i.itemId]?.amount ?? rupeesText(fullOf(i)),
    reason: rows[i.itemId]?.reason ?? "",
  });
  const patchRow = (id: string, patch: Partial<RowState>) => {
    setRows((r) => ({ ...r, [id]: { ...r[id], ...patch } }));
    setRowErr((e) => {
      if (!e[id]) return e;
      const next = { ...e };
      delete next[id];
      return next;
    });
  };

  const lineOf = (i: DeskItem, decision: boolean): Line => {
    const s = stateOf(i, decision);
    const full = fullOf(i);
    const parsed = parseRupees(s.amount);
    const amount = parsed === undefined ? null : parsed ?? null;
    let problem: string | null = null;
    if (amount == null) problem = "Enter the amount in rupees (0 = not paid).";
    else if (amount > full) problem = full === 0 ? "This post has no payout amount, so it can only be marked not paid (0)." : `At most ${rupees(full)} — the post's payout.`;
    const needsReason = amount != null && amount <= full && (amount < full || amount === 0);
    if (!problem && needsReason) {
      const len = s.reason.trim().length;
      if (len < 10) problem = `Say why it's ${amount === 0 ? "not paid" : "paid less"} (at least 10 characters) — the creator sees this.`;
      else if (len > 300) problem = "Keep the reason under 300 characters.";
    }
    return { item: i, decision, full, amount, reason: s.reason, needsReason, problem };
  };

  const allLines = [...desk.items.map((i) => lineOf(i, false)), ...desk.needsDecision.map((i) => lineOf(i, true))];
  const ticked = allLines.filter((l) => stateOf(l.item, l.decision).ticked);
  const gross = ticked.reduce((s, l) => s + (l.amount != null && !l.problem ? l.amount : 0), 0);
  const amountsOk = ticked.every((l) => !l.problem);
  const withholding = ticked.length > 0 && amountsOk && gross === 0;

  // GST follows 18% of the ticked amounts until someone types their own figure (the invoice's).
  const gstSuggestion = gstRoute ? ticked.reduce((s, l) => s + (l.amount != null && !l.problem ? Math.round((l.amount * GST_RATE_PCT) / 100) : 0), 0) : 0;
  const gstText = withholding || !gstRoute ? "0" : gstTyped ?? rupeesText(gstSuggestion);
  const gstParsed = parseRupees(gstText);
  const gst = withholding || !gstRoute ? 0 : gstParsed === undefined ? null : gstParsed ?? 0;
  const tdsParsed = parseRupees(tds);
  const tdsVal = withholding ? 0 : tdsParsed === undefined ? null : tdsParsed;
  const net = gross + (gst ?? 0) - (tdsVal ?? 0);
  const fyCur = desk.fy.current;
  const fyPrev = desk.fy.previous;

  const validate = (): string[] => {
    const out: string[] = [];
    if (ticked.length === 0) out.push("Tick at least one post.");
    if (!amountsOk) out.push("Check the amounts marked in red.");
    if (!withholding) {
      if (gst == null) out.push("Enter the GST in rupees.");
      else {
        if (gst > gross) out.push("GST can't be more than the amount paid for the posts.");
        if (gst > 0 && !invoiceRef.trim()) out.push("Add the creator's invoice number — GST is paid against their invoice.");
        if (gst > 0 && !YMD_RE.test(invoiceDate)) out.push("Add the invoice date.");
        if (gst > 0 && invoiceDate > today) out.push("The invoice date can't be after today.");
      }
      if (tds.trim() === "") out.push("Enter the TDS you deducted — 0 if none.");
      else if (tdsVal == null) out.push("Enter the TDS in rupees.");
      else {
        if (tdsVal > gross) out.push("TDS can't be more than the amount paid for the posts.");
        if (tdsVal > 0 && !tdsSection) out.push("Pick the TDS section.");
      }
      if (gst != null && tdsVal != null && net < 0) out.push("TDS is more than the payment — check the figures.");
      if (gross + (gst ?? 0) > PAYOUT_MAX_PAISE) out.push("That is more than one payment record can hold. Split it into two payments.");
      if (modeNow === "upi" && details?.kind !== "upi") out.push("There's no readable UPI id on file. Choose Bank transfer or Other.");
      if (modeNow === "bank_transfer" && details?.kind !== "bank") out.push("There's no readable bank account on file. Choose UPI or Other.");
      if (desk.changedRecently && !confirmed) out.push("Tick the box under “Where to pay” to confirm you checked the changed details with the creator.");
    }
    if (!YMD_RE.test(paidOn)) out.push("Pick the day the money was sent.");
    else if (paidOn > today) out.push("The payment date can't be after today.");
    else if (paidOn < PAYOUT_FLOOR_DAY) out.push(`The payment date can't be before ${fmtDay(PAYOUT_FLOOR_DAY)}, when creator payments began.`);
    if (reference.trim().length > 80) out.push("Keep the reference under 80 characters.");
    if (note.trim().length > 300) out.push("Keep the note under 300 characters.");
    return out;
  };

  const bodyOf = (): RecordPayoutBody => ({
    creatorId: desk.creator.id,
    items: ticked.map((l) => ({ itemId: l.item.itemId, amountPaise: l.amount ?? 0, adjustReason: l.needsReason ? l.reason.trim() : null })),
    confirmItemIds: ticked.filter((l) => l.decision).map((l) => l.item.itemId),
    paidOn,
    mode: withholding ? "other" : modeNow,
    reference: reference.trim() || null,
    gstPaise: withholding ? 0 : gst ?? 0,
    tdsPaise: withholding ? 0 : tdsVal ?? 0,
    tdsSection: !withholding && (tdsVal ?? 0) > 0 ? tdsSection || null : null,
    invoiceRef: !withholding && (gst ?? 0) > 0 ? invoiceRef.trim() : null,
    invoiceDate: !withholding && (gst ?? 0) > 0 ? invoiceDate : null,
    payoutAccountSeenAt: account?.updatedAt ?? null,
    taxSeenAt: desk.taxChangedAt ?? null,
    confirmedRecentChange: desk.changedRecently ? confirmed : false,
    note: note.trim() || null,
  });

  const problems = tried ? [...validate(), ...serverProblems] : serverProblems;

  const startReview = () => {
    setApiErr(null);
    setServerProblems([]);
    setTried(true);
    if (validate().length === 0) setReviewing(true);
  };

  const submit = async () => {
    const body = bodyOf();
    setBusy(true);
    setApiErr(null);
    try {
      const rec = await recordPayout(body);
      onRecorded(rec, desk.creator.name);
    } catch (e) {
      setReviewing(false);
      const t = payoutErrorText(e);
      setApiErr(t);
      // The API names the post that failed: items.<n>.* — point at that post.
      if (e instanceof MarketplaceApiError) {
        const marks: Record<string, string> = {};
        for (const d of e.details) {
          const m = /^items\.(\d+)\./.exec(d.field);
          const it = m ? body.items[Number(m[1])] : undefined;
          if (it) marks[it.itemId] = e.message;
        }
        if (Object.keys(marks).length) setRowErr(marks);
        else if (e.code === "VALIDATION_ERROR" && e.details.length) setServerProblems(e.details.map((d) => d.message));
      }
    } finally {
      setBusy(false);
    }
  };

  const reloadDesk = async () => {
    setApiErr(null);
    setConfirmed(false);
    await mutate();
  };

  const quickTds = (bp: number) => {
    setTds(rupeesText(roundToRupee(tdsAt(gross, bp))));
    const s = sectionForRate(bp);
    if (s) setTdsSection(s);
  };

  const changedWhat = [account?.changedRecently ? "payout details" : "", desk.changedRecently && !account?.changedRecently ? "tax details" : ""].filter(Boolean).join(" and ") || "details";

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={onClose} className="inline-flex items-center gap-1 text-[12.5px] text-ds-t3 hover:text-ds-text"><ChevronLeft className="h-4 w-4" />Back to the list</button>
        <span className="flex-1" />
        <button type="button" className={BTN_GHOST} disabled={isValidating} onClick={reloadDesk}><RefreshCw className={`h-4 w-4 ${isValidating ? "animate-spin" : ""}`} />Reload details</button>
      </div>

      <section className={`${CARD} p-5`}>
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-[20px] font-bold text-ds-text truncate">
              <Link href={`/creators/${desk.creator.id}`} className="hover:text-ds-gold">{desk.creator.name}</Link>
            </h2>
            <div className="text-[12.5px] text-ds-t3">
              {desk.creator.email} {desk.creator.emailVerified ? <span className="text-ds-teal">· verified</span> : <span className="text-ds-gold">· not verified</span>}
              {desk.creator.country ? ` · ${desk.creator.country}` : ""}
            </div>
          </div>
          <CreatorStatusPill status={desk.creator.status} />
        </div>
        {desk.warnings.length > 0 && (
          <ul className="mt-3 grid gap-1.5" aria-label="Check before paying">
            {desk.warnings.map((w) => (
              <li key={w} className="px-3 py-2 rounded-[8px] bg-[rgba(233,189,98,.08)] border border-[rgba(233,189,98,.35)] text-ds-gold text-[12.5px]">{w}</li>
            ))}
          </ul>
        )}
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className={`${CARD} p-5`} aria-labelledby="pay-to-title">
          <h3 id="pay-to-title" className="text-[15px] font-semibold text-ds-text mb-2">Where to pay</h3>
          {!account ? (
            <p className="text-[13px] text-ds-gold">
              No payout details on file. Ask the creator to add UPI or a bank account in Settings on creators.digitalsukoon.com — or, if you paid them another way, record it with mode Other.
            </p>
          ) : (
            <>
              {details?.kind === "upi" && <DetailRow label="UPI id" value={details.vpa} />}
              {details?.kind === "bank" && (
                <>
                  <DetailRow label="Name on account" value={details.holderName} />
                  <DetailRow label="Account number" value={details.accountNumber} mono />
                  <DetailRow label="IFSC" value={details.ifsc} mono />
                  <DetailRow label="Bank" value={details.bankName ?? "—"} copy={!!details.bankName} />
                </>
              )}
              {!details && <p className="text-[13px] text-[#FB7185]">{account.detailsError ?? "The saved payout details can't be read — ask the creator to enter them again."}</p>}
              <div className="mt-2 text-[12px] text-ds-t3">{account.hint} · saved {fmtInstantDay(account.updatedAt)}</div>
            </>
          )}
          {desk.changedRecently && (
            <div className="mt-3 grid gap-2">
              <Note tone="warn" role="alert">
                Their {changedWhat} changed in the last 7 days — confirm with the creator on a channel you already had (a call, or a chat you&apos;ve used before), never one given in the change itself.
              </Note>
              <label className="flex items-start gap-2 text-[12.5px] text-ds-text">
                <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#E9BD62]" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                <span>I confirmed the new details with the creator on a channel we already had.</span>
              </label>
            </div>
          )}
        </section>

        <section className={`${CARD} p-5`} aria-labelledby="tax-title">
          <h3 id="tax-title" className="text-[15px] font-semibold text-ds-text mb-2">Tax</h3>
          {desk.tax ? (
            <>
              <div className="text-[13px] text-ds-text mb-1">
                {desk.tax.route === "gst" ? "GST registered — pay the posts plus GST, against their invoice." : "Not GST registered — no GST; deduct TDS."}
              </div>
              <DetailRow label="Legal name" value={desk.tax.legalName} />
              {desk.tax.gstin && <DetailRow label="GSTIN" value={desk.tax.gstin} mono />}
              <DetailRow label="PAN" value={desk.tax.pan} mono />
              {desk.taxChangedAt && <div className="mt-2 text-[12px] text-ds-t3">Saved {fmtInstantDay(desk.taxChangedAt)}</div>}
            </>
          ) : (
            <p className="text-[13px] text-ds-gold">No GSTIN or PAN on file — TDS may be due at a higher rate. Ask the creator to add their tax details in Settings.</p>
          )}
          {desk.taxError && <p className="mt-2 text-[13px] text-[#FB7185]">{desk.taxError}</p>}
        </section>
      </div>

      <section className={`${CARD} overflow-hidden`} aria-labelledby="posts-title">
        <div className="px-5 pt-5 pb-3">
          <h3 id="posts-title" className="text-[15px] font-semibold text-ds-text">Posts to pay</h3>
          <p className="mt-1 text-[12.5px] text-ds-t3">
            Every live post is ticked. Each pays its full payout unless you change the amount: a lower amount needs a reason the creator will see, and 0 means not paid.
          </p>
        </div>
        {desk.items.length === 0 && <div className="px-5 pb-5 text-[13px] text-ds-t3 border-t border-[#132430] pt-4">No live posts waiting for payment.</div>}
        {desk.items.map((i) => (
          <PostRow key={i.itemId} item={i} line={lineOf(i, false)} state={stateOf(i, false)} today={desk.today} error={rowErr[i.itemId]} onChange={(p) => patchRow(i.itemId, p)} />
        ))}
        {desk.itemsTruncated && <div className="px-5 py-3 text-[12px] text-ds-t3 border-t border-[#132430]">Showing the oldest 500 posts. Pay these, then reload for the rest.</div>}
      </section>

      {desk.needsDecision.length > 0 && (
        <section className={`${CARD} overflow-hidden`} aria-labelledby="decide-title">
          <div className="px-5 pt-5 pb-3">
            <h3 id="decide-title" className="text-[15px] font-semibold text-ds-text">Needs a decision</h3>
            <p className="mt-1 text-[12.5px] text-ds-t3">
              Live posts we may not owe in full. They are not ticked, and the creator sees &ldquo;Our team is checking this post&rdquo; until you decide. Tick one to include it in this payment — at its full payout, less, or 0 with a reason.
            </p>
          </div>
          {desk.needsDecision.map((i) => (
            <PostRow key={i.itemId} item={i} decision={i} line={lineOf(i, true)} state={stateOf(i, true)} today={desk.today} error={rowErr[i.itemId]} onChange={(p) => patchRow(i.itemId, p)} />
          ))}
        </section>
      )}

      {desk.items.length + desk.needsDecision.length > 0 && (
      <section className={`${CARD} p-5`} aria-labelledby="money-title">
        <h3 id="money-title" className="text-[15px] font-semibold text-ds-text mb-3">Payment</h3>
        {withholding && (
          <div className="mb-3">
            <Note tone="info">Every ticked post is marked not paid, so no money moves: this records the decision. Mode is Other, with no GST and no TDS.</Note>
          </div>
        )}
        <div className="grid gap-5 lg:grid-cols-[1.3fr_1fr]">
          <div className="grid gap-4 content-start">
            <div>
              <label className="block">
                <span className="block text-[12px] text-ds-t3 mb-1.5">GST added ₹ {gstRoute && <span className="text-ds-t4">— enter the figure on the creator&apos;s invoice</span>}</span>
                <input
                  inputMode="decimal"
                  className={`${INPUT} max-w-[220px]`}
                  value={gstText}
                  disabled={withholding || !gstRoute}
                  aria-invalid={gst == null}
                  onChange={(e) => setGstTyped(e.target.value)}
                />
              </label>
              {!gstRoute && !withholding && <p className="mt-1 text-[11.5px] text-ds-t4">{desk.tax ? "Not GST registered — no GST is added." : "No GSTIN on file — no GST is added."}</p>}
              {gstRoute && !withholding && (
                <p className="mt-1 text-[11.5px] text-ds-t4">
                  {GST_RATE_PCT}% of the ticked amounts is {rupees(gstSuggestion)}.
                  {gstTyped != null && parseRupees(gstTyped) !== gstSuggestion && (
                    <> <button type="button" className="text-ds-gold hover:underline" onClick={() => setGstTyped(null)}>Use {rupees(gstSuggestion)}</button></>
                  )}
                </p>
              )}
              {!withholding && (gst ?? 0) > 0 && (
                <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-[460px]">
                  <label className="block">
                    <span className="block text-[12px] text-ds-t3 mb-1.5">Creator&apos;s invoice number</span>
                    <input className={INPUT} value={invoiceRef} maxLength={120} onChange={(e) => setInvoiceRef(e.target.value)} />
                  </label>
                  <label className="block">
                    <span className="block text-[12px] text-ds-t3 mb-1.5">Invoice date</span>
                    <input type="date" className={INPUT} value={invoiceDate} max={today} onChange={(e) => setInvoiceDate(e.target.value)} />
                  </label>
                </div>
              )}
            </div>

            <div>
              <label className="block">
                <span className="block text-[12px] text-ds-t3 mb-1.5">TDS deducted ₹</span>
                <input
                  inputMode="decimal"
                  className={`${INPUT} max-w-[220px]`}
                  value={withholding ? "0" : tds}
                  disabled={withholding}
                  placeholder="Enter 0 if none"
                  aria-invalid={tds.trim() !== "" && tdsVal == null}
                  onChange={(e) => setTds(e.target.value)}
                />
              </label>
              {!withholding && (
                <div className="mt-2 flex flex-wrap gap-1.5" aria-label="TDS at a rate of the gross">
                  {TDS_QUICK_BP.map((bp) => {
                    const hinted = desk.tdsHint?.rateBp === bp;
                    return (
                      <button
                        key={bp}
                        type="button"
                        disabled={gross === 0}
                        onClick={() => quickTds(bp)}
                        className={`h-7 px-2.5 rounded-full text-[12px] font-semibold border disabled:opacity-40 ${hinted ? "border-ds-gold text-ds-gold bg-[rgba(233,189,98,.1)]" : "border-ds-line2 text-ds-t2 hover:text-ds-text"}`}
                        title={hinted ? desk.tdsHint?.label : undefined}
                      >
                        {bp / 100}% · {rupees(roundToRupee(tdsAt(gross, bp)))}
                      </button>
                    );
                  })}
                </div>
              )}
              {!withholding && desk.tdsHint && <p className="mt-1.5 text-[11.5px] text-ds-gold">Likely {desk.tdsHint.label}.</p>}
              {!withholding && (tdsVal ?? 0) > 0 && (
                <label className="block mt-3 max-w-[300px]">
                  <span className="block text-[12px] text-ds-t3 mb-1.5">TDS section</span>
                  <select className={INPUT} value={tdsSection} onChange={(e) => setTdsSection(e.target.value)}>
                    <option value="">Pick a section</option>
                    {TDS_SECTIONS.map((s) => <option key={s} value={s}>{SECTION_LABEL[s] ?? s}</option>)}
                  </select>
                </label>
              )}
              <p className="mt-2 text-[12px] text-ds-t3">
                Already paid this financial year ({indianFyLabel(fyCur.fyStart)}): {rupees(fyCur.grossPaise)} gross · {rupees(fyCur.tdsPaise)} TDS
                {fyCur.payments > 0 ? ` · ${fyCur.payments} payment${fyCur.payments === 1 ? "" : "s"}` : ""}.
                {(fyPrev.grossPaise > 0 || fyPrev.payments > 0) && <> Last year ({indianFyLabel(fyPrev.fyStart)}): {rupees(fyPrev.grossPaise)} gross · {rupees(fyPrev.tdsPaise)} TDS.</>}
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
              <label className="block">
                <span className="block text-[12px] text-ds-t3 mb-1.5">Paid on</span>
                <input type="date" className={INPUT} value={paidOn} min={PAYOUT_FLOOR_DAY} max={today} onChange={(e) => setPaidOn(e.target.value)} />
              </label>
              <label className="block">
                <span className="block text-[12px] text-ds-t3 mb-1.5">Mode</span>
                <select className={INPUT} value={withholding ? "other" : modeNow} disabled={withholding} onChange={(e) => setMode(e.target.value as PayoutMode)}>
                  {PAYOUT_MODES.map((m) => <option key={m} value={m}>{PAYOUT_MODE_LABELS[m]}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="block text-[12px] text-ds-t3 mb-1.5">Reference <span className="text-ds-t4">— UTR or transaction id; the creator sees it</span></span>
                <input className={INPUT} value={reference} maxLength={80} onChange={(e) => setReference(e.target.value)} />
              </label>
              <label className="block">
                <span className="block text-[12px] text-ds-t3 mb-1.5">Note <span className="text-ds-t4">— for our team only</span></span>
                <input className={INPUT} value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
              </label>
            </div>
          </div>

          <div className="rounded-[12px] bg-ds-inset p-4 content-start grid gap-2 text-[13px] self-start" aria-live="polite">
            <SumRow label={`Posts (${ticked.length} ticked)`} value={rupees(gross)} />
            <SumRow label="+ GST" value={gst == null ? "—" : rupees(gst)} />
            <SumRow label="− TDS" value={tdsVal == null ? "—" : rupees(tdsVal)} />
            <div className="h-px bg-ds-line2 my-1" />
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-ds-t2 font-semibold">Net to the creator</span>
              <span className={`tabular-nums text-[20px] font-bold ${net < 0 ? "text-[#FB7185]" : "text-ds-text"}`}>{gst == null || tdsVal == null ? "—" : rupees(net)}</span>
            </div>
            {net < 0 && <p role="alert" className="text-[12px] text-[#FB7185]">TDS is more than the payment — check the figures.</p>}
            <p className="text-[11.5px] text-ds-t4">A preview: the server adds up the posts again when you record.</p>
          </div>
        </div>

        {problems.length > 0 && (
          <ul role="alert" className="mt-4 grid gap-1 text-[12.5px] text-[#FB7185] list-disc pl-5">
            {problems.map((p) => <li key={p}>{p}</li>)}
          </ul>
        )}
        {apiErr && (
          <div className="mt-4 grid gap-2">
            <ErrorBar message={apiErr.text} onClose={() => setApiErr(null)} />
            {apiErr.reload && <div><button type="button" className={BTN_GHOST} disabled={isValidating} onClick={reloadDesk}><RefreshCw className="h-4 w-4" />Reload details</button></div>}
          </div>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button type="button" className={BTN_GOLD} disabled={busy || ticked.length === 0 || net < 0} onClick={startReview}>
            {withholding ? "Record as not paid…" : "Record payment…"}
          </button>
          <span className="text-[12px] text-ds-t3">You&apos;ll see a summary before anything is saved.</span>
        </div>
      </section>
      )}

      {reviewing && (
        <ConfirmRecord
          desk={desk}
          body={bodyOf()}
          lines={ticked}
          gross={gross}
          net={net}
          busy={busy}
          onCancel={() => setReviewing(false)}
          onConfirm={submit}
        />
      )}
    </div>
  );
}

function DetailRow({ label, value, mono = false, copy = true }: { label: string; value: string; mono?: boolean; copy?: boolean }) {
  return (
    <div className="flex items-center gap-3 py-1.5 border-b border-[#132430] last:border-0 text-[13px]">
      <div className="w-[130px] shrink-0 text-ds-t3">{label}</div>
      <div className={`min-w-0 flex-1 text-ds-text break-all ${mono ? "font-mono tracking-wide" : ""}`}>{value}</div>
      {copy && value !== "—" && <CopyButton text={value} label="Copy" />}
    </div>
  );
}

function SumRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-ds-t3">{label}</span>
      <span className="tabular-nums text-ds-text">{value}</span>
    </div>
  );
}

function statsText(s: DeskItem["stats"], postedAt: string | null): string {
  if (!s) return "No post numbers yet.";
  const has = s.views != null || s.likes != null || s.comments != null;
  if (!has) return s.error ? `Couldn't measure: ${s.error}` : "No post numbers yet.";
  const when = measuredAfterText(postedAt, s.measuredAt);
  return `Views ${compact(s.views)} · likes ${compact(s.likes)} · comments ${compact(s.comments)}${when ? ` — ${when}` : ""}`;
}

function PostRow({
  item: i, decision, line, state, today, error, onChange,
}: { item: DeskItem; decision?: DecisionItem; line: Line; state: RowState; today: string; error?: string; onChange: (p: Partial<RowState>) => void }) {
  const late = lateDays(i.expectedBy, today);
  const label = `${i.page.name} (${i.formatLabel})`;
  return (
    <div className={`px-5 py-3.5 border-t border-[#132430] ${state.ticked ? "" : "opacity-75"}`}>
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          className="mt-1 h-4 w-4 accent-[#E9BD62] shrink-0"
          checked={state.ticked}
          onChange={(e) => onChange({ ticked: e.target.checked })}
          aria-label={`${decision ? "Include" : "Pay"} ${label}`}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-semibold text-ds-text">{i.page.name}</span>
            {i.page.handle && <span className="text-[12px] text-ds-t3">@{i.page.handle}</span>}
            <span className="text-[12px] text-ds-t3">· {i.formatLabel} on {CAMPAIGN_PLATFORM_LABELS[i.platform as keyof typeof CAMPAIGN_PLATFORM_LABELS] ?? i.platform}</span>
          </div>
          <div className="text-[12px] text-ds-t3">{i.campaign.brand} — {i.campaign.name}</div>
          <div className="text-[12px] text-ds-t2 mt-0.5 flex flex-wrap gap-x-2">
            <span>Live {fmtInstantDay(i.postedAt)}{i.daysLive != null ? ` · ${i.daysLive} day${i.daysLive === 1 ? "" : "s"}` : ""}</span>
            {i.permalink ? (
              <a href={i.permalink} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-ds-gold hover:underline">Open post<ExternalLink className="h-3 w-3" /></a>
            ) : (
              <span className="text-ds-gold">No post link</span>
            )}
            {i.expectedBy && <span>· <LateLabel expectedBy={i.expectedBy} days={late} /></span>}
          </div>
          <div className="text-[12px] text-ds-t3">{statsText(i.stats, i.postedAt)}</div>
          {decision && <div className="mt-1 text-[12px] text-ds-gold">Why it needs a decision: {decision.reason}</div>}
        </div>
        <div className="text-right shrink-0">
          <div className="text-[10.5px] uppercase tracking-[.08em] text-ds-t3">Payout</div>
          <div className="tabular-nums font-semibold text-ds-text">{i.payoutPaise != null && i.payoutPaise > 0 ? rupees(i.payoutPaise) : "—"}</div>
        </div>
      </div>
      {state.ticked && (
        <div className="mt-2.5 pl-7 flex flex-wrap items-start gap-3">
          <label className="block w-[150px]">
            <span className="block text-[11.5px] text-ds-t3 mb-1">Amount ₹</span>
            <input
              inputMode="decimal"
              className={`${INPUT} h-9`}
              value={state.amount}
              aria-invalid={!!line.problem && line.amount == null}
              onChange={(e) => onChange({ amount: e.target.value })}
              aria-label={`Amount for ${label}`}
            />
          </label>
          {line.needsReason && (
            <label className="block flex-1 min-w-[240px]">
              <span className="block text-[11.5px] text-ds-t3 mb-1">{line.amount === 0 ? "Why it isn't paid" : "Why it's paid less"} — the creator sees this</span>
              <input
                className={`${INPUT} h-9`}
                value={state.reason}
                maxLength={300}
                onChange={(e) => onChange({ reason: e.target.value })}
                aria-label={`Reason for ${label}`}
              />
            </label>
          )}
          {line.amount === 0 && !line.problem && <span className="self-center text-[12px] text-ds-gold">Not paid — recorded with your reason.</span>}
        </div>
      )}
      {state.ticked && line.problem && <div role="alert" className="mt-1.5 pl-7 text-[12px] text-[#FB7185]">{line.problem}</div>}
      {error && <div role="alert" className="mt-1.5 pl-7 text-[12px] text-[#FB7185]">{error}</div>}
    </div>
  );
}

function ConfirmRecord({
  desk, body, lines, gross, net, busy, onCancel, onConfirm,
}: { desk: PayoutDesk; body: RecordPayoutBody; lines: Line[]; gross: number; net: number; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) onCancel(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);
  const withheld = lines.filter((l) => l.amount === 0).length;
  const reduced = lines.filter((l) => l.amount != null && l.amount > 0 && l.amount < l.full).length;
  const moneyMoves = gross > 0;
  const paidTo = body.mode === "other" ? "Other (not through the details on file)" : desk.payoutAccount?.hint ?? "—";
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onCancel(); }}>
      {/* Capped at the screen and scrolls inside: on a short screen (a phone held sideways) the
          buttons at the end of a long summary stayed below the edge, out of reach. */}
      <div role="dialog" aria-modal="true" aria-labelledby="record-title" className={`${CARD} w-full max-w-[520px] max-h-[calc(100dvh-2rem)] overflow-y-auto p-5`}>
        <h2 id="record-title" className="text-[16px] font-semibold text-ds-text">{moneyMoves ? "Record this payment?" : "Record these posts as not paid?"}</h2>
        <dl className="mt-3 grid gap-1.5 text-[13px]">
          <SumKv k="Creator" v={`${desk.creator.name} (${desk.creator.email})`} />
          <SumKv k="Posts" v={`${lines.length}${reduced ? ` · ${reduced} paid less` : ""}${withheld ? ` · ${withheld} not paid` : ""}`} />
          {moneyMoves && (
            <>
              <SumKv k="Posts total" v={rupees(gross)} />
              <SumKv k="GST added" v={rupees(body.gstPaise)} />
              <SumKv k="TDS deducted" v={`${rupees(body.tdsPaise)}${body.tdsSection ? ` (${body.tdsSection})` : ""}`} />
              <SumKv k="Net paid" v={<span className="font-bold">{rupees(net)}</span>} />
              <SumKv k="Paid to" v={paidTo} />
            </>
          )}
          <SumKv k="Paid on" v={fmtDay(body.paidOn)} />
          <SumKv k="Mode" v={PAYOUT_MODE_LABELS[body.mode]} />
          {body.reference && <SumKv k="Reference" v={body.reference} />}
          {body.invoiceRef && <SumKv k="Invoice" v={`${body.invoiceRef} · ${fmtDay(body.invoiceDate)}`} />}
        </dl>
        <p className="mt-3 text-[12.5px] text-ds-t2">
          {moneyMoves
            ? "We email the creator a summary: the posts, the amounts and the reference. A post paid less or not paid shows your reason."
            : "No money moves. The creator sees these posts as not paid, with your reason."}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className={BTN_GHOST} onClick={onCancel} disabled={busy}>Go back</button>
          <button type="button" className={BTN_GOLD} onClick={onConfirm} disabled={busy}>{busy ? "Recording…" : moneyMoves ? "Record payment" : "Record as not paid"}</button>
        </div>
      </div>
    </div>
  );
}

function SumKv({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[110px_1fr] gap-3">
      <dt className="text-ds-t3">{k}</dt>
      <dd className="text-ds-text min-w-0 break-words">{v}</dd>
    </div>
  );
}

// ── History ───────────────────────────────────────────────────────────────────────────────────

function History({ onBanner }: { onBanner: (b: { tone: "ok" | "warn"; text: string } | null) => void }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [q, setQ] = useState("");
  const rangeBad = !!from && !!to && from > to;
  const filter: HistoryFilter = useMemo(
    () => (rangeBad ? {} : { from: YMD_RE.test(from) ? from : undefined, to: YMD_RE.test(to) ? to : undefined }),
    [from, to, rangeBad],
  );
  const { data, error, isLoading, mutate } = usePayoutHistory(filter, !rangeBad);
  const [voiding, setVoiding] = useState<PayoutRecord | null>(null);
  const [csvBusy, setCsvBusy] = useState(false);
  const [csvErr, setCsvErr] = useState("");

  const term = q.trim().toLowerCase();
  const rows = (data ?? []).filter(
    (r) => !term || r.code.toLowerCase().includes(term) || (r.creator?.name ?? "").toLowerCase().includes(term) || (r.creator?.email ?? "").toLowerCase().includes(term) || (r.reference ?? "").toLowerCase().includes(term),
  );

  const download = async () => {
    setCsvErr("");
    setCsvBusy(true);
    try {
      await downloadPayoutsCsv(filter);
    } catch (e) {
      setCsvErr(errorText(e, "Couldn't download the CSV."));
    } finally {
      setCsvBusy(false);
    }
  };

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="block">
          <span className="block text-[12px] text-ds-t3 mb-1.5">Paid from</span>
          <input type="date" className={`${INPUT} w-[170px]`} value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label className="block">
          <span className="block text-[12px] text-ds-t3 mb-1.5">to</span>
          <input type="date" className={`${INPUT} w-[170px]`} value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <label className="block flex-1 min-w-[200px] max-w-[320px]">
          <span className="block text-[12px] text-ds-t3 mb-1.5">Find</span>
          <input type="search" className={INPUT} value={q} placeholder="Name, email, code or reference" onChange={(e) => setQ(e.target.value)} />
        </label>
        <span className="hidden sm:block flex-1" />
        <button type="button" className={BTN_GHOST} disabled={csvBusy || rangeBad} onClick={download}>
          <Download className="h-4 w-4" />{csvBusy ? "Preparing…" : "Download CSV"}
        </button>
      </div>
      <p className="text-[12px] text-ds-t4 -mt-2">The CSV covers the dates above for every creator, with the tax details frozen on each record. Cancelled records keep their row with the money left blank.</p>
      {rangeBad && <ErrorBar message="The end day is before the start day." />}
      {csvErr && <ErrorBar message={csvErr} onClose={() => setCsvErr("")} />}
      {error && !data && (
        <div className="grid gap-3">
          <ErrorBar message={errorText(error, "Couldn't load the payment history.")} />
          <div><button type="button" className={BTN_GHOST} onClick={() => mutate()}>Try again</button></div>
        </div>
      )}

      <section className={`${CARD} overflow-hidden`}>
        {!data && isLoading && <div className="py-14 text-center text-ds-t3 text-[13px]">Loading…</div>}
        {data && rows.length === 0 && (
          <div className="py-14 text-center text-ds-t3 text-[13px]">{term ? `Nothing matches “${q.trim()}”.` : "No payments recorded for these dates."}</div>
        )}
        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-[13px] min-w-[980px]">
              <thead>
                <tr className="text-left text-[11.5px] uppercase tracking-[.06em] text-ds-t3 border-b border-[#132430]">
                  <th className="px-5 py-3 font-semibold">Record</th>
                  <th className="px-3 py-3 font-semibold">Paid on</th>
                  <th className="px-3 py-3 font-semibold">Creator</th>
                  <th className="px-3 py-3 font-semibold text-right">Posts</th>
                  <th className="px-3 py-3 font-semibold text-right">Gross</th>
                  <th className="px-3 py-3 font-semibold text-right">GST</th>
                  <th className="px-3 py-3 font-semibold text-right">TDS</th>
                  <th className="px-3 py-3 font-semibold text-right">Net</th>
                  <th className="px-3 py-3 font-semibold">How</th>
                  <th className="px-3 py-3 font-semibold">Status</th>
                  <th className="px-5 py-3 font-semibold"><span className="sr-only">Void</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => <HistoryRow key={r.id} r={r} onVoid={() => setVoiding(r)} />)}
              </tbody>
            </table>
          </div>
        )}
        {data && data.length >= 500 && <div className="px-5 py-3 text-[12px] text-ds-t3 border-t border-[#132430]">Showing the newest 500 records — narrow the dates to see older ones.</div>}
      </section>

      {voiding && (
        <VoidDialog
          record={voiding}
          onCancel={() => setVoiding(null)}
          onVoided={(res) => {
            setVoiding(null);
            onBanner({
              tone: res.warning ? "warn" : "ok",
              text: `Voided ${res.code}. Its ${res.posts} post${res.posts === 1 ? " is" : "s are"} payable again.${res.warning ? ` ${res.warning}` : ""}`,
            });
            void mutateGlobal(isHistoryKey);
            void mutateGlobal("/admin/creator-payouts/due");
          }}
        />
      )}
    </div>
  );
}

function HistoryRow({ r, onVoid }: { r: PayoutRecord; onVoid: () => void }) {
  const voided = r.status === "voided";
  const money = (p: number) => <span className={voided ? "line-through text-ds-t4" : ""}>{rupees(p)}</span>;
  const withholding = r.grossPaise === 0;
  return (
    <tr className="border-b border-[#132430] last:border-0 align-top">
      <td className="px-5 py-3">
        <div className="font-mono font-semibold text-ds-text whitespace-nowrap">{r.code}</div>
        <div className="text-[11.5px] text-ds-t3">
          {withholding ? "Posts not paid — no money moved" : r.emailedAt ? "Creator emailed" : voided ? "" : "Email not sent yet"}
        </div>
      </td>
      <td className="px-3 py-3 whitespace-nowrap text-ds-t2">{fmtDay(r.paidOn)}</td>
      <td className="px-3 py-3 max-w-[220px]">
        {r.creator ? (
          <>
            <Link href={`/creators/${r.creator.id}`} className="font-semibold text-ds-text hover:text-ds-gold truncate block">{r.creator.name}</Link>
            <div className="text-[11.5px] text-ds-t3 truncate">{r.creator.email}</div>
          </>
        ) : (
          <span className="text-ds-t3">—</span>
        )}
        {r.taxHint && <div className="text-[11.5px] text-ds-t4">{r.taxHint}</div>}
      </td>
      <td className="px-3 py-3 text-right tabular-nums text-ds-t2">{r.posts}</td>
      <td className="px-3 py-3 text-right tabular-nums">{money(r.grossPaise)}</td>
      <td className="px-3 py-3 text-right tabular-nums">{money(r.gstPaise)}</td>
      <td className="px-3 py-3 text-right tabular-nums">
        {money(r.tdsPaise)}
        {r.tdsSection && !voided && <div className="text-[11px] text-ds-t4">{r.tdsSection}{r.tdsRateBp != null ? ` · ${(r.tdsRateBp / 100).toFixed(2)}%` : ""}</div>}
      </td>
      <td className="px-3 py-3 text-right tabular-nums font-semibold text-ds-text">{money(r.netPaise)}</td>
      <td className="px-3 py-3 max-w-[220px]">
        <div className="text-ds-t2">{r.paidToHint?.startsWith(`${r.modeLabel} `) ? r.paidToHint : `${r.modeLabel}${r.paidToHint ? ` · ${r.paidToHint}` : ""}`}</div>
        {r.reference && <div className="text-[11.5px] text-ds-t3 break-all">Ref {r.reference}</div>}
        {r.invoiceRef && <div className="text-[11.5px] text-ds-t3">Invoice {r.invoiceRef}{r.invoiceDate ? ` · ${fmtDay(r.invoiceDate)}` : ""}</div>}
        {r.note && <div className="text-[11.5px] text-ds-t4" title="Our team's note — the creator doesn't see it">Note: {r.note}</div>}
      </td>
      <td className="px-3 py-3 max-w-[240px]">
        {voided ? (
          <>
            <Pill label="Voided" color="#A7B3C2" />
            <div className="mt-1 text-[11.5px] text-ds-t3">{fmtInstantDay(r.voidedAt)}{r.voidReason ? ` — ${r.voidReason}` : ""}</div>
            <div className="text-[11px] text-ds-t4">The reason is for our team only.</div>
          </>
        ) : (
          <Pill label="Recorded" color="#00D7A0" />
        )}
      </td>
      <td className="px-5 py-3 text-right">
        {!voided && <button type="button" className="text-[12px] text-ds-redsoft hover:underline" onClick={onVoid}>Void</button>}
      </td>
    </tr>
  );
}

function VoidDialog({ record, onCancel, onVoided }: { record: PayoutRecord; onCancel: () => void; onVoided: (r: PayoutRecord & { warning?: string | null }) => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const tooShort = reason.trim().length < 5;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) onCancel(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);
  const run = async () => {
    setBusy(true);
    setErr("");
    try {
      onVoided(await voidPayout(record.id, reason.trim()));
    } catch (e) {
      setErr(errorText(e, "That didn't work."));
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onCancel(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby="void-title" className={`${CARD} w-full max-w-[480px] max-h-[calc(100dvh-2rem)] overflow-y-auto p-5`}>
        <h2 id="void-title" className="text-[16px] font-semibold text-ds-text">Void {record.code}?</h2>
        <p className="mt-1.5 text-[13px] text-ds-t2">
          The record stays, marked as cancelled, and its {record.posts} post{record.posts === 1 ? " becomes" : "s become"} payable again. Only void a record that was made by mistake — money already sent isn&apos;t reversed.
        </p>
        <p className="mt-1.5 text-[12.5px] text-ds-t3">
          {record.emailedAt
            ? "The creator was emailed about this payment, so they get one more email: “This payment record was cancelled. The posts are waiting for payment again.”"
            : "The creator wasn't emailed about this payment, so they get no email."}
        </p>
        <label className="block mt-4">
          <span className="block text-[12px] text-ds-t3 mb-1.5">Why — for our team only; the creator sees a fixed sentence</span>
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} rows={3} autoFocus className={`${INPUT} h-auto py-2 resize-y`} />
          <span className="block mt-1 text-[11.5px] text-ds-t4">Required — at least 5 characters.</span>
        </label>
        {err && <div className="mt-3"><ErrorBar message={err} /></div>}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className={BTN_GHOST} onClick={onCancel} disabled={busy}>Keep it</button>
          <button type="button" className={BTN_RED} disabled={busy || tooShort} onClick={run}>{busy ? "Voiding…" : "Void record"}</button>
        </div>
      </div>
    </div>
  );
}
