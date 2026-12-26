"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertCircle, ArrowRight, MessageCircle, Smartphone } from "lucide-react";
import { creatorWhatsappCompleteSchema } from "@dashmani/shared/src/validators/creator";
import { apiFetch, ApiError } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import type { CreatorSession } from "@/lib/types";
import { AuthCheck, AuthCountry, AuthField } from "./shared";

/* "Continue with WhatsApp" on /login and /signup. Real wire, no mock:
   1. POST /v1/creator/auth/whatsapp/start → a code and a wa.me link with "LOGIN <code>" typed in;
   2. the creator sends it from WhatsApp; this page polls POST /whatsapp/status meanwhile;
   3. a number with an account confirms with Yes on WhatsApp → a session; a new number gets the
      profile step here → POST /whatsapp/complete creates the account.
   The button only appears while GET /whatsapp/config says it is switched on. */

type Phase =
  | { kind: "idle" }
  | { kind: "waiting"; pollToken: string; code: string; text: string; url: string; number: string }
  | { kind: "confirm"; pollToken: string; numberHint: string | null }
  | { kind: "profile"; pollToken: string; numberHint: string | null };

type StatusAnswer =
  | { status: "waiting" }
  | { status: "confirm_on_phone"; numberHint: string | null }
  | { status: "needs_profile"; numberHint: string | null }
  | { status: "signed_in"; session: CreatorSession };

type Field = "name" | "email" | "acceptTerms" | "confirmAdult";

const POLL_MS = 2500;

export function WhatsappSignIn({ mode, onSession, onActive, initialCountry, hidden }: {
  mode: "signin" | "signup";
  onSession: (s: CreatorSession) => void;
  /** Told when the WhatsApp steps open/close, so the page can hide its own form meanwhile. */
  onActive?: (active: boolean) => void;
  initialCountry?: string;
  hidden?: boolean;
}) {
  const [enabled, setEnabled] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [country, setCountry] = useState("");
  const [terms, setTerms] = useState(false);
  const [adult, setAdult] = useState(false);
  const [requests, setRequests] = useState(true);
  const [fieldErr, setFieldErr] = useState<Partial<Record<Field, string>>>({});

  const onSessionRef = useRef(onSession);
  onSessionRef.current = onSession;
  const onActiveRef = useRef(onActive);
  onActiveRef.current = onActive;
  const headRef = useRef<HTMLParagraphElement>(null);
  const polling = useRef(false);
  const pausedUntil = useRef(0);

  const active = phase.kind !== "idle";
  useEffect(() => { onActiveRef.current?.(active); }, [active]);
  useEffect(() => () => { onActiveRef.current?.(false); }, []);
  useEffect(() => { if (active) headRef.current?.focus(); }, [phase.kind, active]);

  useEffect(() => {
    let alive = true;
    apiFetch<{ enabled: boolean }>("/creator/auth/whatsapp/config")
      .then((r) => { if (alive) setEnabled(!!r.data.enabled); })
      .catch(() => { /* no button rather than a broken one */ });
    return () => { alive = false; };
  }, []);

  const reset = useCallback((message = "") => {
    setPhase({ kind: "idle" });
    setError(message);
    setFieldErr({});
  }, []);

  async function begin() {
    setBusy(true);
    setError("");
    try {
      const r = await apiFetch<{ pollToken: string; code: string; text: string; url: string; number: string }>(
        "/creator/auth/whatsapp/start",
        { method: "POST" },
      );
      setPhase({ kind: "waiting", ...r.data });
    } catch (err) {
      setError(errorSentence(err, "WhatsApp sign-in didn't start. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  const pollToken = phase.kind === "idle" ? null : phase.pollToken;
  const pollable = phase.kind === "waiting" || phase.kind === "confirm";

  const poll = useCallback(async () => {
    // Skipped while the tab is hidden (the visibility listener below polls on return) and for a
    // while after the server says "too many requests" (it used to keep asking every 2.5 s).
    if (!pollToken || polling.current || Date.now() < pausedUntil.current) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    polling.current = true;
    try {
      const r = await apiFetch<StatusAnswer>("/creator/auth/whatsapp/status", {
        method: "POST",
        body: JSON.stringify({ pollToken }),
      });
      const a = r.data;
      if (a.status === "signed_in") {
        onSessionRef.current(a.session);
      } else if (a.status === "confirm_on_phone") {
        setPhase((p) => (p.kind === "idle" ? p : { kind: "confirm", pollToken, numberHint: a.numberHint }));
      } else if (a.status === "needs_profile") {
        setCountry((c) => c || initialCountry || "");
        setPhase((p) => (p.kind === "idle" ? p : { kind: "profile", pollToken, numberHint: a.numberHint }));
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) pausedUntil.current = Date.now() + 15_000;
      else if (err instanceof ApiError && err.status && err.status < 500) reset(errorSentence(err));
      // A network blip or a restart: the next tick tries again.
    } finally {
      polling.current = false;
    }
  }, [pollToken, initialCountry, reset]);

  // Poll while waiting for the message or the Yes; at once when the creator comes back to the tab
  // (on a phone the browser sleeps while WhatsApp is open).
  useEffect(() => {
    if (!pollable) return;
    const t = window.setInterval(() => { void poll(); }, POLL_MS);
    const now = () => { if (document.visibilityState === "visible") void poll(); };
    document.addEventListener("visibilitychange", now);
    window.addEventListener("focus", now);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", now);
      window.removeEventListener("focus", now);
    };
  }, [pollable, poll]);

  async function complete(e: React.FormEvent) {
    e.preventDefault();
    if (phase.kind !== "profile" || busy) return;
    setError("");
    const body = { pollToken: phase.pollToken, name: name.trim(), email: email.trim(), ...(country ? { country } : {}), acceptTerms: terms, confirmAdult: adult, bookingRequests: requests };
    const parsed = creatorWhatsappCompleteSchema.safeParse(body);
    if (!parsed.success) {
      const next: Partial<Record<Field, string>> = {};
      for (const issue of parsed.error.issues) {
        const f = issue.path[0] as Field;
        if (!next[f]) next[f] = issue.message;
      }
      setFieldErr(next);
      const order: Field[] = ["name", "email", "acceptTerms", "confirmAdult"];
      const ids: Record<Field, string> = { name: "wname", email: "wemail", acceptTerms: "wterms", confirmAdult: "wadult" };
      const first = order.find((f) => next[f]);
      if (first) document.getElementById(ids[first])?.focus();
      return;
    }
    setFieldErr({});
    setBusy(true);
    try {
      const r = await apiFetch<CreatorSession>("/creator/auth/whatsapp/complete", { method: "POST", body: JSON.stringify(body) });
      onSessionRef.current(r.data);
    } catch (err) {
      if (err instanceof ApiError && err.code === "EMAIL_EXISTS") setFieldErr({ email: "There's already an account with this email." });
      if (err instanceof ApiError && err.status === 410) reset(errorSentence(err));
      else setError(errorSentence(err));
    } finally {
      setBusy(false);
    }
  }

  if (!enabled || hidden) return null;

  if (phase.kind === "idle") {
    return (
      <div className="auth-wa">
        <button type="button" className="auth-wa-btn" onClick={() => void begin()} disabled={busy}>
          <MessageCircle size={18} aria-hidden />
          <span>{busy ? "One moment…" : mode === "signup" ? "Sign up with WhatsApp" : "Continue with WhatsApp"}</span>
        </button>
        {error && <div role="alert" className="auth-err"><AlertCircle size={14} /> <span>{error}</span></div>}
      </div>
    );
  }

  if (phase.kind === "waiting") {
    return (
      <div className="auth-wa auth-wa-panel">
        <p ref={headRef} tabIndex={-1} className="auth-wa-head outline-none">Send one message on WhatsApp.</p>
        <ol className="auth-wa-steps">
          <li>Tap <strong>Open WhatsApp</strong>. The message <code>{phase.text}</code> is already typed for you.</li>
          <li>Send it. Don&apos;t change the code.</li>
          <li>Come back here. This page signs you in by itself.</li>
        </ol>
        <a className="auth-btn" href={phase.url} target="_blank" rel="noopener noreferrer">
          <MessageCircle size={17} aria-hidden /><span>Open WhatsApp</span>
        </a>
        <p className="auth-fine">
          <Smartphone size={12} aria-hidden className="inline align-[-1px]" /> No WhatsApp on this computer? From your phone, send <strong>{phase.text}</strong> to <strong>{phase.number}</strong>. The code works for 10 minutes.
        </p>
        <p className="auth-wa-wait" role="status" aria-live="polite"><span className="auth-spinner" aria-hidden /> Waiting for your message…</p>
        <div className="auth-row"><button type="button" className="auth-link" onClick={() => reset()}>Cancel</button></div>
      </div>
    );
  }

  if (phase.kind === "confirm") {
    return (
      <div className="auth-wa auth-wa-panel">
        <p ref={headRef} tabIndex={-1} className="auth-wa-head outline-none">Check WhatsApp{phase.numberHint ? ` on ${phase.numberHint}` : ""}.</p>
        <p className="auth-google-hello">This number already has a creator account. Tap <strong>Yes, sign me in</strong> in the message we just sent you.</p>
        <p className="auth-wa-wait" role="status" aria-live="polite"><span className="auth-spinner" aria-hidden /> Waiting for your answer…</p>
        <div className="auth-row"><button type="button" className="auth-link" onClick={() => reset()}>Cancel</button></div>
      </div>
    );
  }

  return (
    <form className="auth-form auth-google-profile" onSubmit={complete} noValidate>
      <p ref={headRef} tabIndex={-1} className="auth-google-hello outline-none">
        WhatsApp confirmed your number{phase.numberHint ? ` (${phase.numberHint})` : ""}. A few details to open your creator account.
      </p>
      <AuthField id="wname" label="Your name" autoComplete="name" placeholder="Full name"
        value={name} onChange={(v) => { setName(v); setFieldErr((f) => ({ ...f, name: undefined })); }} error={fieldErr.name ?? null} />
      <AuthField id="wemail" label="Email" type="email" inputMode="email" autoComplete="email" placeholder="you@example.com"
        value={email} onChange={(v) => { setEmail(v); setFieldErr((f) => ({ ...f, email: undefined })); }} error={fieldErr.email ?? null}
        hint="We send booking details and payout notes here. We'll email you a link to confirm it." />
      <AuthCountry id="wcountry" value={country} onChange={setCountry} error={null} />
      <AuthCheck id="wreq" checked={requests} onChange={setRequests} error={null}>
        Send me booking requests on WhatsApp too (you can turn this off any time).
      </AuthCheck>
      <AuthCheck id="wterms" checked={terms} onChange={(v) => { setTerms(v); setFieldErr((f) => ({ ...f, acceptTerms: undefined })); }} error={fieldErr.acceptTerms ?? null}>
        I agree to the <Link href="/terms" target="_blank">creator terms</Link> and the <Link href="/privacy" target="_blank">privacy policy</Link>.
      </AuthCheck>
      <AuthCheck id="wadult" checked={adult} onChange={(v) => { setAdult(v); setFieldErr((f) => ({ ...f, confirmAdult: undefined })); }} error={fieldErr.confirmAdult ?? null}>
        I am 18 or older.
      </AuthCheck>
      {error && <div role="alert" className="auth-err"><AlertCircle size={14} /> <span>{error}</span></div>}
      <button type="submit" disabled={busy} className="auth-btn" aria-live="polite">
        {busy ? (<><span className="auth-spinner" aria-hidden /><span>Setting things up…</span></>) : (<><span>Create my creator account</span><ArrowRight size={17} /></>)}
      </button>
      <div className="auth-row"><button type="button" className="auth-link" onClick={() => reset()}>Cancel</button></div>
    </form>
  );
}
