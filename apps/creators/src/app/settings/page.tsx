"use client";
import { useEffect, useState } from "react";
import useSWR from "swr";
import { creatorProfileSchema } from "@dashmani/shared/src/validators/creator";
import { apiFetch, ApiError, clearSession, fetcher, storeTokens } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { errorSentence } from "@/lib/messages";
import { countries } from "@/lib/countries";
import type { CreatorMe, CreatorMeWithChecklist } from "@/lib/types";
import { Banner, FieldError, Loading, Modal, PageHead } from "@/components/ui";
import { OpenBookingsWarning } from "@/components/open-bookings-warning";

// Settings: profile (PUT /v1/creator/me), password (PUT /v1/creator/me/password) and closing the
// account (DELETE /v1/creator/me, behind a typed confirmation). Also WhatsApp booking requests
// (POST /v1/creator/me/whatsapp/link, DELETE /v1/creator/me/whatsapp).

export default function SettingsPage() {
  const { data: me, error, isLoading, mutate } = useSWR<CreatorMeWithChecklist>("/creator/me", fetcher, { revalidateOnFocus: false });

  if (isLoading && !me) return <Loading label="Loading your settings…" />;
  if (error && !me) {
    return (
      <Banner tone="danger" role="alert" title="We couldn't load your settings." action={<button className="btn btn-sm" onClick={() => mutate()}>Try again</button>}>
        {errorSentence(error)}
      </Banner>
    );
  }
  if (!me) return null;

  return (
    <div className="flex flex-col gap-8">
      <PageHead kicker="Settings" title="Your account." />
      <ProfileForm me={me} onSaved={(c) => mutate({ ...me, ...c }, { revalidate: false })} />
      <TaxForm me={me} onSaved={(tax) => mutate({ ...me, tax }, { revalidate: false })} />
      {me.whatsapp?.available && <WhatsappCard me={me} onChanged={() => mutate()} />}
      <PasswordForm />
      <CloseAccount />
    </div>
  );
}

function Section({ id, title, children, intro }: { id?: string; title: string; intro?: React.ReactNode; children: React.ReactNode }) {
  // `id`: the Overview's onboarding steps link straight to a card (/settings#whatsapp, #payout).
  return (
    <section id={id} className="card p-5 sm:p-7 scroll-mt-24">
      <h2 className="text-xl font-extrabold tracking-[-0.03em]">{title}</h2>
      {intro && <div className="mt-1 text-sm text-ink-3 leading-relaxed max-w-2xl">{intro}</div>}
      <div className="mt-5">{children}</div>
    </section>
  );
}

function ProfileForm({ me, onSaved }: { me: CreatorMe; onSaved: (c: CreatorMe) => void }) {
  const { updateCreator } = useAuth();
  const [name, setName] = useState(me.name);
  const [country, setCountry] = useState(me.country ?? "");
  const [phone, setPhone] = useState(me.phone ?? "");
  const [errors, setErrors] = useState<{ name?: string; country?: string; phone?: string }>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  // Intl names are built after mount so the static HTML and the first client render agree.
  const [list, setList] = useState<Array<{ code: string; name: string }>>([]);
  useEffect(() => setList(countries()), []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setMsg(null);
    const parsed = creatorProfileSchema.safeParse({ name, country, phone });
    if (!parsed.success) {
      const next: typeof errors = {};
      for (const i of parsed.error.issues) {
        const f = i.path[0] as keyof typeof errors;
        if (!next[f]) next[f] = f === "phone" ? "Keep the phone number under 32 characters" : i.message;
      }
      setErrors(next);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      const r = await apiFetch<CreatorMe>("/creator/me", {
        method: "PUT",
        body: JSON.stringify({ name: name.trim(), country, phone: phone.trim() }),
      });
      updateCreator(r.data);
      onSaved(r.data);
      setMsg({ tone: "success", text: "Saved." });
    } catch (err) {
      setMsg({ tone: "danger", text: errorSentence(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title="Profile" intro="Our team sees these details when reviewing your profile.">
      <form onSubmit={save} noValidate className="grid gap-4 sm:grid-cols-2">
        <label className="field sm:col-span-2" htmlFor="pemail">
          <span className="field-label">Email</span>
          <input id="pemail" className="input opacity-70" value={me.email} readOnly aria-describedby="pemail-hint" />
          <span id="pemail-hint" className="text-xs text-ink-4">To change your email, write to creators@digitalsukoon.com.</span>
        </label>
        <label className="field sm:col-span-2" htmlFor="pname">
          <span className="field-label">Name</span>
          <input id="pname" className="input" value={name} autoComplete="name" onChange={(e) => { setName(e.target.value); setErrors((x) => ({ ...x, name: undefined })); }}
            aria-invalid={!!errors.name} aria-describedby={errors.name ? "pname-err" : undefined} />
          {errors.name && <FieldError id="pname-err">{errors.name}</FieldError>}
        </label>
        <label className="field" htmlFor="pcountry">
          <span className="field-label">Country</span>
          <select id="pcountry" className="input" value={country} autoComplete="country" onChange={(e) => { setCountry(e.target.value); setErrors((x) => ({ ...x, country: undefined })); }}
            aria-invalid={!!errors.country} aria-describedby={errors.country ? "pcountry-err" : undefined}>
            <option value="">Not set</option>
            {/* Keep the stored value selectable while the list builds after mount. */}
            {list.length === 0 && country && <option value={country}>{country}</option>}
            {list.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
          </select>
          {errors.country && <FieldError id="pcountry-err">{errors.country}</FieldError>}
        </label>
        <label className="field" htmlFor="pphone">
          <span className="field-label">Phone (optional)</span>
          <input id="pphone" className="input" type="tel" inputMode="tel" autoComplete="tel" value={phone} placeholder="+44 7700 900123"
            onChange={(e) => { setPhone(e.target.value); setErrors((x) => ({ ...x, phone: undefined })); }}
            aria-invalid={!!errors.phone} aria-describedby={errors.phone ? "pphone-err" : undefined} />
          {errors.phone && <FieldError id="pphone-err">{errors.phone}</FieldError>}
        </label>
        <div className="sm:col-span-2 flex flex-wrap items-center gap-3">
          <button type="submit" className="btn btn-sm" disabled={busy}>{busy ? <><span className="spinner" aria-hidden /> Saving…</> : "Save profile"}</button>
          <span aria-live="polite" className={`text-sm ${msg?.tone === "danger" ? "text-danger" : "text-success"}`}>{msg?.text}</span>
        </div>
      </form>
    </Section>
  );
}

/** How you're paid (G72): GST registered → GSTIN, else PAN (TDS is deducted). Only a masked hint comes back. */
function TaxForm({ me, onSaved }: { me: CreatorMe; onSaved: (tax: CreatorMe["tax"]) => void }) {
  const [route, setRoute] = useState<"gst" | "pan" | "">(me.tax?.route ?? "");
  const [number, setNumber] = useState("");
  const [legalName, setLegalName] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!route) { setMsg({ tone: "danger", text: "Choose whether you are GST registered." }); return; }
    setBusy(true);
    setMsg(null);
    try {
      const body = route === "gst" ? { route, gstin: number, legalName } : { route, pan: number, legalName };
      const r = await apiFetch<CreatorMe["tax"]>("/creator/me/tax", { method: "PUT", body: JSON.stringify(body) });
      onSaved(r.data);
      setNumber("");
      setLegalName("");
      setMsg({ tone: "success", text: "Saved." });
    } catch (err) {
      setMsg({ tone: "danger", text: errorSentence(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section
      id="payout"
      title="How you're paid"
      intro={<>Digital Sukoon Private Limited pays you in Indian rupees after each post is live and checked. We need this before your first payment.
        <ul className="list-disc pl-5 mt-2 space-y-1">
          <li><strong>GST registered:</strong> send us a GST invoice for each post; we pay your price plus GST.</li>
          <li><strong>Not GST registered:</strong> give us your PAN; TDS is deducted from your payout as the Income Tax Act requires, and we send you the TDS certificate.</li>
        </ul>
        <span className="block mt-2">Outside India? Write to creators@digitalsukoon.com and we&apos;ll tell you what we need.</span></>}
    >
      {me.tax && <p className="text-sm mb-4">On file: <strong>{me.tax.route === "gst" ? "GST registered" : "Not GST registered"}</strong> · {me.tax.hint}. Fill the form below only to change it.</p>}
      <form onSubmit={save} noValidate className="grid gap-4 sm:grid-cols-2">
        <fieldset className="sm:col-span-2 flex flex-wrap gap-4">
          <legend className="field-label mb-2">Are you registered for GST?</legend>
          <label className="inline-flex items-center gap-2 text-sm"><input type="radio" name="taxroute" checked={route === "gst"} onChange={() => setRoute("gst")} /> Yes, I have a GSTIN</label>
          <label className="inline-flex items-center gap-2 text-sm"><input type="radio" name="taxroute" checked={route === "pan"} onChange={() => setRoute("pan")} /> No — I&apos;ll give my PAN</label>
        </fieldset>
        {route && (
          <>
            <label className="field" htmlFor="taxno">
              <span className="field-label">{route === "gst" ? "GSTIN" : "PAN"}</span>
              <input id="taxno" className="input uppercase" value={number} autoComplete="off" maxLength={route === "gst" ? 15 : 10}
                placeholder={route === "gst" ? "27ABCDE1234F1Z5" : "ABCDE1234F"} onChange={(e) => setNumber(e.target.value)} />
            </label>
            <label className="field" htmlFor="taxname">
              <span className="field-label">{route === "gst" ? "Legal name on the GST certificate" : "Name on the PAN card"}</span>
              <input id="taxname" className="input" value={legalName} autoComplete="off" onChange={(e) => setLegalName(e.target.value)} />
            </label>
          </>
        )}
        <div className="sm:col-span-2 flex flex-wrap items-center gap-3">
          <button type="submit" className="btn btn-sm" disabled={busy || !route}>{busy ? <><span className="spinner" aria-hidden /> Saving…</> : "Save payment details"}</button>
          <span aria-live="polite" className={`text-sm ${msg?.tone === "danger" ? "text-danger" : "text-success"}`}>{msg?.text}</span>
        </div>
      </form>
    </Section>
  );
}

/** POST /creator/me/whatsapp/link: a one-time code to send us from the creator's own WhatsApp. */
type WhatsappLink = { code: string; text: string; url: string; expiresAt: string };

/**
 * Booking requests on WhatsApp. The number is never typed here: the creator sends us a code FROM
 * their WhatsApp, which proves the number is theirs. While a code is open we re-check /creator/me
 * every few seconds so the card turns to "Connected" by itself.
 */
function WhatsappCard({ me, onChanged }: { me: CreatorMe; onChanged: () => void }) {
  const wa = me.whatsapp!;
  const [link, setLink] = useState<WhatsappLink | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!link || wa.connected) return;
    // Only while the tab is on screen: a tab left open in the background asked every 4 s for
    // 30 minutes (450 requests). Coming back to the tab checks at once.
    const t = setInterval(() => { if (document.visibilityState === "visible") onChanged(); }, 4000);
    const back = () => { if (document.visibilityState === "visible") onChanged(); };
    document.addEventListener("visibilitychange", back);
    // The code lasts 30 minutes; stop asking after that.
    const stop = setTimeout(() => setLink(null), Math.max(0, new Date(link.expiresAt).getTime() - Date.now()));
    return () => { clearInterval(t); clearTimeout(stop); document.removeEventListener("visibilitychange", back); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link, wa.connected]);

  useEffect(() => { if (wa.connected) setLink(null); }, [wa.connected]);

  async function start() {
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await apiFetch<WhatsappLink>("/creator/me/whatsapp/link", { method: "POST" });
      setLink(r.data);
    } catch (e) {
      setErr(errorSentence(e));
    } finally {
      setBusy(false);
    }
  }

  async function disconnect(forget = false) {
    if (busy) return;
    if (forget && !window.confirm("Remove this number? You won't be able to sign in with WhatsApp until you connect it again. Sign in with your email or Google instead.")) return;
    setBusy(true);
    setErr(null);
    try {
      await apiFetch(`/creator/me/whatsapp${forget ? "?forget=1" : ""}`, { method: "DELETE" });
      onChanged();
    } catch (e) {
      setErr(errorSentence(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section
      id="whatsapp"
      title="Booking requests on WhatsApp"
      intro={<>Get each booking request on WhatsApp too: a small preview of the video or image, the page, the brand, the caption and your payout, with <strong>Approve</strong> and <strong>Decline</strong> buttons. Approving there is the same as accepting here. Requests still arrive by email and under Bookings. A connected number also lets you sign in with <strong>Continue with WhatsApp</strong>.</>}
    >
      {wa.connected ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm">Connected to the WhatsApp number ending <strong>{wa.numberHint?.replace(/•/g, "")}</strong>.</p>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => disconnect()} disabled={busy}>{busy ? "Turning off…" : "Turn off"}</button>
        </div>
      ) : link ? (
        <div className="flex flex-col gap-3">
          <ol className="list-decimal pl-5 text-sm space-y-1">
            <li>Open WhatsApp on the phone you want requests on.</li>
            <li>Send us this message exactly: <strong className="font-mono">{link.text}</strong></li>
          </ol>
          <div className="flex flex-wrap items-center gap-3">
            <a className="btn btn-sm" href={link.url} target="_blank" rel="noreferrer">Open WhatsApp with the message</a>
            <span className="text-sm text-ink-3" aria-live="polite">Waiting for your message… the code works for 30 minutes.</span>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <button type="button" className="btn btn-sm w-fit" onClick={start} disabled={busy}>{busy ? <><span className="spinner" aria-hidden /> One moment…</> : "Connect WhatsApp"}</button>
          {wa.signInHint && (
            // Requests are off, but the verified number still signs in with "Continue with WhatsApp".
            <div className="flex flex-wrap items-center gap-3 text-sm text-ink-3">
              <span>You can still sign in with WhatsApp on the number ending <strong>{wa.signInHint.replace(/•/g, "")}</strong>.</span>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => disconnect(true)} disabled={busy}>Remove number</button>
            </div>
          )}
        </div>
      )}
      {err && <p className="text-sm text-danger mt-3" role="alert">{err}</p>}
    </Section>
  );
}

/** PUT /creator/me/password: the new tokens for this device. */
type PasswordChanged = { changed: true; accessToken: string; refreshToken: string };

function PasswordForm() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setMsg(null);
    if (!current) { setMsg({ tone: "danger", text: "Enter your current password." }); return; }
    if (next.length < 8) { setMsg({ tone: "danger", text: "Use at least 8 characters for the new password." }); return; }
    setBusy(true);
    try {
      // The API signs out every device (all refresh tokens deleted) and issues this one a fresh
      // pair; keep it, or this tab is signed out when its current access token expires.
      const r = await apiFetch<PasswordChanged>("/creator/me/password", {
        method: "PUT",
        body: JSON.stringify({ currentPassword: current, newPassword: next }),
      });
      if (r.data?.accessToken && r.data.refreshToken) storeTokens(r.data.accessToken, r.data.refreshToken);
      setCurrent(""); setNext("");
      setMsg({ tone: "success", text: "Password changed. Your other devices will need to sign in again." });
    } catch (err) {
      setMsg({ tone: "danger", text: errorSentence(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title="Password" intro="Signed up with Google or WhatsApp? Use “Forgot password” on the sign-in page to set one first.">
      <form onSubmit={save} noValidate className="grid gap-4 sm:grid-cols-2">
        <label className="field" htmlFor="cur">
          <span className="field-label">Current password</span>
          <input id="cur" className="input" type={show ? "text" : "password"} autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
        </label>
        <label className="field" htmlFor="newpw">
          <span className="field-label">New password</span>
          <input id="newpw" className="input" type={show ? "text" : "password"} autoComplete="new-password" value={next} placeholder="At least 8 characters" onChange={(e) => setNext(e.target.value)} />
        </label>
        <label className="sm:col-span-2 flex items-center gap-2 text-sm text-ink-3 cursor-pointer w-fit">
          <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} className="accent-[#403cfa] w-4 h-4" />
          Show passwords
        </label>
        <div className="sm:col-span-2 flex flex-wrap items-center gap-3">
          <button type="submit" className="btn btn-sm" disabled={busy}>{busy ? <><span className="spinner" aria-hidden /> Saving…</> : "Change password"}</button>
          <span aria-live="polite" className={`text-sm ${msg?.tone === "danger" ? "text-danger" : "text-success"}`}>{msg?.text}</span>
        </div>
      </form>
    </Section>
  );
}

const CONFIRM_WORD = "CLOSE";

function CloseAccount() {
  const [open, setOpen] = useState(false);
  return (
    <Section
      title="Close your account"
      intro={<>Closing your account disconnects Facebook, deletes our copy of your Facebook access, takes your pages off Digital Sukoon Creators and signs you out everywhere. It can&apos;t be undone from here.</>}
    >
      <button type="button" className="btn btn-danger btn-sm" onClick={() => setOpen(true)}>Close my account</button>
      {open && <CloseModal onClose={() => setOpen(false)} />}
    </Section>
  );
}

function CloseModal({ onClose }: { onClose: () => void }) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [closed, setClosed] = useState(false);

  async function closeAccount(e: React.FormEvent) {
    e.preventDefault();
    if (typed.trim().toUpperCase() !== CONFIRM_WORD || busy) return;
    setBusy(true);
    setError("");
    try {
      await apiFetch("/creator/me", { method: "DELETE" });
      clearSession();
      setClosed(true);
    } catch (err) {
      setError(err instanceof ApiError ? errorSentence(err) : "Something went wrong. Please try again.");
      setBusy(false);
    }
  }

  if (closed) {
    return (
      <Modal title="Your account is closed." onClose={() => { window.location.href = "/"; }}>
        <p className="text-sm text-ink-3 leading-relaxed">
          We&apos;ve disconnected Facebook and signed you out. To also remove our app from Facebook, go to Facebook → Settings → Business
          integrations. For anything else, email creators@digitalsukoon.com.
        </p>
        <button type="button" className="btn btn-sm self-end" onClick={() => { window.location.href = "/"; }}>Done</button>
      </Modal>
    );
  }

  return (
    <Modal title="Close your account?" onClose={onClose}>
      <form onSubmit={closeAccount} className="flex flex-col gap-4" noValidate>
        <p className="text-sm text-ink-3 leading-relaxed">
          Type <span className="font-mono text-white">{CONFIRM_WORD}</span> to confirm. Your pages come off Digital Sukoon Creators at once.
        </p>
        <OpenBookingsWarning action="close" />
        <label className="field" htmlFor="closeword">
          <span className="field-label">Confirmation</span>
          <input id="closeword" className="input" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
        </label>
        {error && <Banner tone="danger" role="alert">{error}</Banner>}
        <div className="flex flex-wrap gap-2 justify-end">
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>Keep my account</button>
          <button type="submit" className="btn btn-danger btn-sm" disabled={typed.trim().toUpperCase() !== CONFIRM_WORD || busy}>
            {busy ? <><span className="spinner" aria-hidden /> Closing…</> : "Close my account"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
