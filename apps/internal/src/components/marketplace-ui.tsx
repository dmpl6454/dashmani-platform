"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { CONTENT_LANGUAGES, MAX_PAGE_LANGUAGES } from "@dashmani/shared/src/campaign/languages";
import { copyText } from "@/lib/marketplace";

// Small pieces shared by the creator-marketplace staff screens (payout desk, marketplace
// settings, creator page, rate card, campaign booking). Dark "ds" look, like campaigns/_ds.tsx.

/** A copy button that says "Copied" for a moment (or "Couldn't copy" when the browser refused). */
export function CopyButton({ text, label = "Copy", className = "" }: { text: string; label?: string; className?: string }) {
  const [state, setState] = useState<"idle" | "ok" | "fail">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return (
    <button
      type="button"
      onClick={async () => {
        const ok = await copyText(text);
        setState(ok ? "ok" : "fail");
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setState("idle"), 1600);
      }}
      className={`inline-flex items-center gap-1 h-7 px-2 rounded-[8px] border border-ds-line2 text-[11.5px] font-semibold text-ds-t2 hover:text-ds-text hover:bg-ds-hover shrink-0 ${className}`}
      aria-label={`${label}: ${text}`}
    >
      {state === "ok" ? <Check className="h-3.5 w-3.5 text-ds-teal" /> : <Copy className="h-3.5 w-3.5" />}
      <span aria-live="polite">{state === "ok" ? "Copied" : state === "fail" ? "Couldn't copy" : label}</span>
    </button>
  );
}

/** Pick up to MAX_PAGE_LANGUAGES content languages as toggle chips. */
export function LanguageChips({
  value, onChange, disabled = false, idPrefix = "lang",
}: { value: string[]; onChange: (next: string[]) => void; disabled?: boolean; idPrefix?: string }) {
  const full = value.length >= MAX_PAGE_LANGUAGES;
  return (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label={`Languages (pick up to ${MAX_PAGE_LANGUAGES})`}>
      {CONTENT_LANGUAGES.map((l) => {
        const on = value.includes(l.code);
        const blocked = !on && full;
        return (
          <button
            key={l.code}
            id={`${idPrefix}-${l.code}`}
            type="button"
            aria-pressed={on}
            disabled={disabled || blocked}
            title={blocked ? `At most ${MAX_PAGE_LANGUAGES} languages` : undefined}
            onClick={() => onChange(on ? value.filter((c) => c !== l.code) : [...value, l.code])}
            className={`h-7 px-2.5 rounded-full text-[12px] font-semibold border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
              on ? "border-ds-gold text-ds-gold bg-[rgba(233,189,98,.1)]" : "border-ds-line2 text-ds-t2 hover:text-ds-text"
            }`}
          >
            {l.label}
          </button>
        );
      })}
    </div>
  );
}

/** A coloured note: "warn" (amber), "ok" (teal), "info" (blue). */
export function Note({ tone, children, role }: { tone: "warn" | "ok" | "info"; children: ReactNode; role?: "alert" | "status" }) {
  const cls =
    tone === "warn"
      ? "bg-[rgba(233,189,98,.08)] border-[rgba(233,189,98,.35)] text-ds-gold"
      : tone === "ok"
        ? "bg-[rgba(0,215,160,.08)] border-[rgba(0,215,160,.3)] text-ds-teal"
        : "bg-[rgba(35,139,255,.08)] border-[rgba(35,139,255,.3)] text-[#7DB8FF]";
  return <div role={role} className={`px-3.5 py-2.5 rounded-[8px] border text-[12.5px] ${cls}`}>{children}</div>;
}

/** Shown instead of an admin-only page to everyone else (the API refuses them anyway). */
export function AdminOnlyNotice({ what }: { what: string }) {
  return (
    <div className="pt-8">
      <Note tone="info">Only administrators can see {what}. Ask an admin if you need something here.</Note>
    </div>
  );
}
