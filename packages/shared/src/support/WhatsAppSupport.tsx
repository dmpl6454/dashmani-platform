"use client";
import { useEffect, useId, useRef, useState } from "react";
import { BUG_REPORT_URL, SUPPORT_WHATSAPP_DISPLAY, supportWhatsappUrl } from "./whatsapp";

// Floating WhatsApp support button for every domain and subdomain (owner, 2026-12-03).
// Self-contained: inline styles + one scoped <style>, no Tailwind or icon library, so the same
// file renders the same way in all eight apps. Import by path (it is React; the shared barrel is
// also used by the API):  import { WhatsAppSupport } from "@dashmani/shared/src/support/WhatsAppSupport";

const GREEN = "#25D366";

function WaIcon({ size = 26 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M16.04 3C9.1 3 3.46 8.62 3.46 15.55c0 2.21.58 4.37 1.69 6.27L3.36 28.5l6.86-1.79a12.6 12.6 0 0 0 5.82 1.42h.01c6.93 0 12.58-5.63 12.58-12.56C28.63 8.62 22.98 3 16.04 3Zm0 22.98h-.01a10.45 10.45 0 0 1-5.32-1.46l-.38-.23-4.07 1.06 1.09-3.96-.25-.41a10.4 10.4 0 0 1-1.6-5.55c0-5.76 4.7-10.45 10.54-10.45 2.81 0 5.46 1.09 7.44 3.08a10.37 10.37 0 0 1 3.09 7.38c0 5.77-4.7 10.47-10.53 10.47Zm5.77-7.83c-.32-.16-1.87-.92-2.16-1.03-.29-.11-.5-.16-.71.16-.21.32-.82 1.03-1 1.24-.18.21-.37.24-.69.08-.32-.16-1.33-.49-2.54-1.56-.94-.83-1.57-1.86-1.76-2.18-.18-.32-.02-.49.14-.65.14-.14.32-.37.48-.56.16-.18.21-.32.32-.53.11-.21.05-.4-.03-.56-.08-.16-.71-1.71-.98-2.34-.26-.62-.52-.53-.71-.54h-.61c-.21 0-.56.08-.85.4-.29.32-1.11 1.08-1.11 2.64s1.14 3.06 1.3 3.27c.16.21 2.24 3.41 5.42 4.78.76.33 1.35.52 1.81.67.76.24 1.45.21 2 .13.61-.09 1.87-.76 2.14-1.5.26-.74.26-1.37.18-1.5-.08-.13-.29-.21-.61-.37Z"
      />
    </svg>
  );
}

export function WhatsAppSupport({
  site,
  reportHref,
  offsetBottom = 20,
  side = "right",
}: {
  /** What the person is using, in the prefilled message: "the client portal", "digitalsukoon.com"… */
  site: string;
  /** Where "Report a problem" goes. Default: digitalsukoon.com/report-bug with this site and page. */
  reportHref?: string;
  /** Pixels from the bottom edge (clear of a page's own fixed bottom bar). */
  offsetBottom?: number;
  side?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<{ host: string; url: string } | null>(null);
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);

  // Read the page only in the browser (no hydration mismatch; static exports have no request).
  useEffect(() => {
    if (open) setPage({ host: window.location.host, url: window.location.href.split("#")[0] });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    const onDown = (e: PointerEvent) => { if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("pointerdown", onDown); };
  }, [open]);

  const message = `Hi Digital Sukoon, I need help with ${site}.${page ? `\nPage: ${page.url}` : ""}`;
  const report = reportHref ?? `${BUG_REPORT_URL}?site=${encodeURIComponent(page?.host ?? "")}&page=${encodeURIComponent(page?.url ?? "")}`;
  const pos: React.CSSProperties = {
    position: "fixed",
    zIndex: 45,
    bottom: `calc(${offsetBottom}px + env(safe-area-inset-bottom, 0px))`,
    [side]: 20,
    display: "flex",
    flexDirection: "column",
    alignItems: side === "right" ? "flex-end" : "flex-start",
    gap: 10,
    fontFamily: "inherit",
  };

  return (
    <div ref={rootRef} style={pos} className="ds-wa-support" data-print-hide>
      <style>{`
        .ds-wa-support a, .ds-wa-support button { font-family: inherit; }
        .ds-wa-fab { transition: transform .15s ease, box-shadow .15s ease; }
        .ds-wa-fab:hover { transform: translateY(-2px); box-shadow: 0 10px 28px rgba(0,0,0,.35); }
        .ds-wa-fab:focus-visible, .ds-wa-panel a:focus-visible, .ds-wa-close:focus-visible { outline: 3px solid #fff; outline-offset: 2px; box-shadow: 0 0 0 5px #111; }
        .ds-wa-label { display: none; }
        @media (min-width: 768px) { .ds-wa-label { display: inline; } }
        @media (prefers-reduced-motion: reduce) { .ds-wa-fab { transition: none; } .ds-wa-fab:hover { transform: none; } }
        @media print { .ds-wa-support { display: none !important; } }
      `}</style>

      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label="Support"
          className="ds-wa-panel"
          style={{ width: 292, maxWidth: "calc(100vw - 40px)", background: "#fff", color: "#111", borderRadius: 14, boxShadow: "0 18px 48px rgba(0,0,0,.35)", overflow: "hidden", border: "1px solid rgba(0,0,0,.08)" }}
        >
          <div style={{ background: "#075E54", color: "#fff", padding: "14px 16px", display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ color: GREEN, display: "inline-flex" }}><WaIcon size={28} /></span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: 15, lineHeight: 1.2 }}>Digital Sukoon support</div>
              <div style={{ fontSize: 12, opacity: 0.85 }}>{SUPPORT_WHATSAPP_DISPLAY}</div>
            </div>
            <button type="button" className="ds-wa-close" onClick={() => setOpen(false)} aria-label="Close" style={{ background: "transparent", border: 0, color: "#fff", fontSize: 22, lineHeight: 1, cursor: "pointer", padding: 4 }}>
              ×
            </button>
          </div>
          <div style={{ padding: 16, display: "grid", gap: 10, fontSize: 14, lineHeight: 1.45 }}>
            <p style={{ margin: 0, color: "#333" }}>Questions or stuck on something? Message our team on WhatsApp. We&apos;ll attach this page so we know where you are.</p>
            <a
              href={supportWhatsappUrl(message)}
              target="_blank"
              rel="noopener noreferrer"
              style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, height: 44, borderRadius: 10, background: GREEN, color: "#0b2e13", fontWeight: 700, textDecoration: "none" }}
            >
              <WaIcon size={20} /> Chat on WhatsApp
            </a>
            <a
              href={report}
              target={reportHref ? undefined : "_blank"}
              rel="noopener noreferrer"
              style={{ display: "flex", alignItems: "center", justifyContent: "center", height: 40, borderRadius: 10, border: "1.5px solid #d0d0d0", color: "#111", fontWeight: 600, textDecoration: "none", fontSize: 14 }}
            >
              Report a problem
            </a>
          </div>
        </div>
      )}

      <button
        type="button"
        className="ds-wa-fab"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={open ? "Close support" : "WhatsApp support"}
        onClick={() => setOpen((o) => !o)}
        style={{ display: "inline-flex", alignItems: "center", gap: 8, height: 52, minWidth: 52, padding: "0 14px", borderRadius: 999, border: 0, background: GREEN, color: "#fff", cursor: "pointer", boxShadow: "0 6px 20px rgba(0,0,0,.3)", fontWeight: 700, fontSize: 15 }}
      >
        <WaIcon />
        <span className="ds-wa-label">Help</span>
      </button>
    </div>
  );
}
