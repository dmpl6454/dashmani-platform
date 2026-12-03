"use client";

import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useSearchParams } from "next/navigation";
// By path, not the @dashmani/shared barrel (the barrel pulls every validator into the bundle).
import { BUG_REPORT_SEVERITIES, BUG_REPORT_SITES, bugReportSchema, bugSiteForHost } from "@dashmani/shared/src/support/bug-report";
import { SUPPORT_WHATSAPP_DISPLAY, supportWhatsappUrl } from "@dashmani/shared/src/support/whatsapp";

const API_URL = process.env.NEXT_PUBLIC_API_URL || "https://api.digitalsukoon.com/v1";
type Status = "idle" | "sending" | "sent" | "error";

// Bug report form (2026-12-03, owner ask). The WhatsApp button on every portal links here with
// ?site=<host>&page=<url>, so the reporter only has to say what went wrong.
export default function BugReportForm() {
  const params = useSearchParams();
  const [site, setSite] = useState<string>(BUG_REPORT_SITES[0]);
  const [pageUrl, setPageUrl] = useState("");
  const [severity, setSeverity] = useState<string>(BUG_REPORT_SEVERITIES[1]);
  const [whatHappened, setWhatHappened] = useState("");
  const [steps, setSteps] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [website, setWebsite] = useState(""); // honeypot
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<Status>("idle");
  const [message, setMessage] = useState("");

  useEffect(() => {
    const fromHost = bugSiteForHost(params.get("site"));
    if (fromHost) setSite(fromHost);
    const p = params.get("page");
    if (p && /^https?:\/\//.test(p)) setPageUrl(p.slice(0, 500));
  }, [params]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (status === "sending" || status === "sent") return;
    const device = typeof window !== "undefined" ? `${navigator.userAgent.slice(0, 220)} · ${window.screen.width}×${window.screen.height}` : undefined;
    const payload = { site, pageUrl: pageUrl || undefined, severity, whatHappened, steps: steps || undefined, name: name || undefined, email, phone: phone || undefined, device, website };
    const parsed = bugReportSchema.safeParse(payload);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const i of parsed.error.issues) next[String(i.path[0])] ??= i.message;
      setErrors(next);
      document.getElementById(`rb-${Object.keys(next)[0]}`)?.focus();
      return;
    }
    setErrors({});
    setStatus("sending");
    setMessage("");
    try {
      const res = await fetch(`${API_URL}/public/bug-reports`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.success) return setStatus("sent");
      setStatus("error");
      setMessage(body?.error?.message || "Something went wrong. Please try again.");
    } catch {
      setStatus("error");
      setMessage("We couldn't reach our server. Check your connection and try again.");
    }
  }

  const err = (k: string) => (errors[k] ? <small className="rb-err" id={`rb-${k}-err`}>{errors[k]}</small> : null);

  return (
    <main className="rb-page">
      <div className="rb-wrap">
        <a href="/" className="rb-back">← digitalsukoon.com</a>
        <h1 className="rb-h1">Report a problem.</h1>
        <p className="rb-lede">
          Something broken or confusing on our website or one of our portals? Tell us what happened and our team will look at it. Need an answer right now?{" "}
          <a href={supportWhatsappUrl("Hi Digital Sukoon, I want to report a problem.")} target="_blank" rel="noopener noreferrer">WhatsApp {SUPPORT_WHATSAPP_DISPLAY}</a>.
        </p>

        {status === "sent" ? (
          <div className="rb-done" role="status">
            <h2>Thanks — we&apos;ve got it.</h2>
            <p>Your report reached our team. We&apos;ll reply to {email} if we need more detail or once it&apos;s fixed.</p>
            <button type="button" className="rb-btn rb-btn-ghost" onClick={() => { setStatus("idle"); setWhatHappened(""); setSteps(""); }}>Report another problem</button>
          </div>
        ) : (
          <form className="rb-form" onSubmit={submit} noValidate>
            <label className="rb-field">
              <span>Where did it happen?</span>
              <select id="rb-site" value={site} onChange={(e) => setSite(e.target.value)}>
                {BUG_REPORT_SITES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
            <label className="rb-field">
              <span>Page link <em>(optional)</em></span>
              <input id="rb-pageUrl" type="url" inputMode="url" value={pageUrl} onChange={(e) => setPageUrl(e.target.value)} placeholder="https://client.digitalsukoon.com/campaigns/…" />
            </label>
            <fieldset className="rb-field">
              <legend>How bad is it?</legend>
              <div className="rb-chips">
                {BUG_REPORT_SEVERITIES.map((s) => (
                  <label key={s} className={`rb-chip${severity === s ? " on" : ""}`}>
                    <input type="radio" name="severity" value={s} checked={severity === s} onChange={() => setSeverity(s)} />
                    {s}
                  </label>
                ))}
              </div>
            </fieldset>
            <label className="rb-field">
              <span>What went wrong?</span>
              <textarea id="rb-whatHappened" rows={5} value={whatHappened} onChange={(e) => setWhatHappened(e.target.value)} maxLength={3000}
                placeholder="What did you expect, and what happened instead? Copy any error message you saw." aria-invalid={!!errors.whatHappened} aria-describedby={errors.whatHappened ? "rb-whatHappened-err" : undefined} />
              {err("whatHappened")}
            </label>
            <label className="rb-field">
              <span>Steps to make it happen again <em>(optional)</em></span>
              <textarea id="rb-steps" rows={3} value={steps} onChange={(e) => setSteps(e.target.value)} maxLength={3000} placeholder={"1. Opened …\n2. Clicked …"} />
            </label>
            <div className="rb-row">
              <label className="rb-field">
                <span>Your name <em>(optional)</em></span>
                <input id="rb-name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" maxLength={120} />
              </label>
              <label className="rb-field">
                <span>WhatsApp / phone <em>(optional)</em></span>
                <input id="rb-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} autoComplete="tel" maxLength={30} />
              </label>
            </div>
            <label className="rb-field">
              <span>Email for our reply</span>
              <input id="rb-email" type="email" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" placeholder="you@example.com"
                aria-invalid={!!errors.email} aria-describedby={errors.email ? "rb-email-err" : undefined} />
              {err("email")}
            </label>
            <input className="rb-hp" tabIndex={-1} autoComplete="off" aria-hidden="true" value={website} onChange={(e) => setWebsite(e.target.value)} name="website" />
            {status === "error" && <p className="rb-err" role="alert">{message}</p>}
            <button type="submit" className="rb-btn" disabled={status === "sending"} aria-live="polite">{status === "sending" ? "Sending…" : "Send report"}</button>
            <p className="rb-fine">We send your browser type and screen size with the report so we can repeat the problem. Nothing else is collected.</p>
          </form>
        )}
      </div>
    </main>
  );
}
