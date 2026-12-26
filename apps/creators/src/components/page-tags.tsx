"use client";
import { useState } from "react";
import { CONTENT_LANGUAGES, MAX_PAGE_LANGUAGES, languagesText, normalizeLanguages } from "@dashmani/shared/src/campaign/languages";
import { apiFetch } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import type { CreatorPagePrices } from "@/lib/types";

// A page's languages and the creator's category suggestion (2026-12-14):
// PUT /v1/creator/pages/:assetId/tags {languages, category} → the page's row of GET /creator/prices.
// Brands can filter by language. The category brands see is the one our team sets on the page
// (`staffCategory`); the creator's own category is a suggestion our team reads.

const CATEGORY_MAX = 60;

export function PageTags({ page, readOnly, onSaved }: {
  page: CreatorPagePrices;
  /** Suspended accounts can't change tags (the API refuses too). */
  readOnly: boolean;
  onSaved: (row: CreatorPagePrices) => void;
}) {
  const saved = normalizeLanguages(page.languages ?? []);
  const savedCategory = page.category ?? "";
  const [open, setOpen] = useState(false);
  const [langs, setLangs] = useState<string[]>(saved);
  const [category, setCategory] = useState(savedCategory);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  const picked = normalizeLanguages(langs);
  const full = picked.length >= MAX_PAGE_LANGUAGES;
  const dirty = picked.join(",") !== saved.join(",") || category.trim() !== savedCategory.trim();
  const editorId = `tags-${page.assetId}`;

  function edit() {
    // Start from what is saved now (it may have changed since this card first rendered).
    setLangs(saved);
    setCategory(savedCategory);
    setMsg(null);
    setOpen(true);
  }

  function toggle(code: string) {
    setMsg(null);
    setLangs((cur) => (cur.includes(code) ? cur.filter((c) => c !== code) : cur.length >= MAX_PAGE_LANGUAGES ? cur : [...cur, code]));
  }

  async function save() {
    if (busy || !dirty) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await apiFetch<CreatorPagePrices>(`/creator/pages/${encodeURIComponent(page.assetId)}/tags`, {
        method: "PUT",
        body: JSON.stringify({ languages: picked, category: category.trim() || null }),
      });
      onSaved(r.data);
      setOpen(false);
      setMsg({ tone: "success", text: "Saved." });
    } catch (e) {
      setMsg({ tone: "danger", text: errorSentence(e) });
    } finally {
      setBusy(false);
    }
  }

  const staffNote = page.staffCategory ? <>Brands see this page under ‘{page.staffCategory}’ (set by our team).</> : null;

  if (!open) {
    return (
      <div className="flex flex-col gap-1.5 border-t-2 border-border pt-4 text-[13px]">
        <p className="text-ink-3">
          <span className="text-[12px] uppercase tracking-[0.1em]">Languages</span>{" "}
          <span className="text-white">{saved.length ? languagesText(saved) : "not set"}</span>
          <span aria-hidden> · </span>
          <span className="text-[12px] uppercase tracking-[0.1em]">Your category suggestion</span>{" "}
          <span className="text-white break-words">{savedCategory || "not set"}</span>
        </p>
        {staffNote && <p className="text-ink-3">{staffNote}</p>}
        <div className="flex flex-wrap items-center gap-3">
          {!readOnly && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={edit} aria-expanded={false} aria-controls={editorId}>
              {saved.length || savedCategory ? "Change languages and category" : "Add languages and category"}
            </button>
          )}
          <span role="status" className={`text-[13px] ${msg?.tone === "danger" ? "text-danger" : "text-success"}`}>{msg?.text}</span>
        </div>
      </div>
    );
  }

  return (
    <div id={editorId} className="flex flex-col gap-3 border-t-2 border-border pt-4">
      <div>
        <h3 className="font-extrabold">Languages and category</h3>
        <p className="text-[13px] text-ink-3">Brands can find your page by the languages it posts in.</p>
      </div>
      <div role="group" aria-label={`Languages ${page.name} posts in`} className="flex flex-wrap gap-2">
        {CONTENT_LANGUAGES.map((l) => {
          const on = picked.includes(l.code);
          return (
            <button
              key={l.code}
              type="button"
              aria-pressed={on}
              disabled={busy || (!on && full)}
              onClick={() => toggle(l.code)}
              className={`h-9 px-3 border-2 text-[13px] ${on ? "bg-indigo border-indigo text-white font-bold" : "border-border text-ink-3 hover:text-white hover:border-white/40"} disabled:opacity-40 disabled:cursor-not-allowed`}
            >
              {l.label}
            </button>
          );
        })}
      </div>
      <p className="text-[12px] text-ink-4" aria-live="polite">
        {full ? `That's ${MAX_PAGE_LANGUAGES} — the most a page can have. Unpick one to choose another.` : `Pick up to ${MAX_PAGE_LANGUAGES}.`}
      </p>
      <label className="field max-w-md" htmlFor={`${editorId}-cat`}>
        <span className="field-label">Your category suggestion</span>
        <input
          id={`${editorId}-cat`}
          className="input"
          value={category}
          maxLength={CATEGORY_MAX}
          placeholder="e.g. Food, Comedy, Fashion"
          disabled={busy}
          onChange={(e) => { setCategory(e.target.value); setMsg(null); }}
        />
        <span className="text-[12px] text-ink-4">{staffNote ?? "Our team reads it when they set the category brands see."}</span>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn btn-sm" onClick={save} disabled={busy || !dirty}>{busy ? "Saving…" : "Save languages and category"}</button>
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => { setOpen(false); setMsg(null); }} disabled={busy}>Cancel</button>
        <span role="status" className={`text-[13px] ${msg?.tone === "danger" ? "text-danger" : "text-success"}`}>{msg?.text}</span>
      </div>
    </div>
  );
}
