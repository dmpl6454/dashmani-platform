"use client";
/**
 * The Outreach line of the sales Dashboard (2026-12-02): what is waiting on a person today.
 * GET /sales/outreach/summary. Renders NOTHING while it loads, when the call fails, or when
 * outreach has never been used — the rest of the Dashboard never depends on it.
 */
import Link from "next/link";
import { useOutreachSummary } from "@/lib/outreach";

export function OutreachDashboard() {
  const { data, error } = useOutreachSummary();
  if (error || !data) return null;
  const total = Object.values(data.leads).reduce((s, n) => s + n, 0);
  if (!total) return null;
  const waiting = data.drafts + data.queuedDms + data.failed;
  const cells: Array<{ label: string; value: number; href: string; tone?: string }> = [
    { label: "New leads", value: data.leads.new, href: "/outreach" },
    { label: "Messages to approve or send", value: waiting, href: "/outreach/queue", tone: waiting ? "text-attention" : undefined },
    { label: "Replies this week", value: data.repliesThisWeek, href: "/outreach", tone: data.repliesThisWeek ? "text-success" : undefined },
    { label: "Opportunities", value: data.leads.opportunity, href: "/outreach", tone: data.leads.opportunity ? "text-success" : undefined },
  ];
  return (
    <section className="mb-8" aria-labelledby="dash-outreach">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
        <h2 id="dash-outreach" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold">Outreach</h2>
        <Link href="/outreach" className="text-xs underline text-ink-3 hover:text-white">Open outreach</Link>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {cells.map((c) => (
          <Link key={c.label} href={c.href} className="card p-4 min-w-0 hover:border-white/50">
            <p className="text-[11px] uppercase tracking-[0.12em] text-ink-3 mb-1">{c.label}</p>
            <p className={`text-2xl font-extrabold tabular-nums ${c.tone ?? ""}`}>{c.value}</p>
          </Link>
        ))}
      </div>
    </section>
  );
}
