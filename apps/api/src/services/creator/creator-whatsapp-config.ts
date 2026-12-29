// WhatsApp booking requests for creators (Meta WhatsApp Cloud API) — runtime configuration.
// Every knob is env-driven and read at CALL time (tests flip them per case).
//
// Dark unless WHATSAPP_ENABLED=1 AND the number id, token, app secret and verify token are all
// set: nothing is queued or sent, the webhook answers 503 and the portal hides the option.

function envNum(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

const digits = (s: string | undefined) => (s ?? "").replace(/\D/g, "");

export const whatsappConfig = {
  phoneNumberId: () => (process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim(),
  accessToken: () => (process.env.WHATSAPP_ACCESS_TOKEN || "").trim(),
  /** The Meta app's secret: Meta signs every webhook delivery with it (X-Hub-Signature-256). */
  appSecret: () => (process.env.WHATSAPP_APP_SECRET || "").trim(),
  /** The string typed into the Meta dashboard's "Verify token" box when the webhook is set up. */
  verifyToken: () => (process.env.WHATSAPP_VERIFY_TOKEN || "").trim(),
  /** Our WhatsApp number, digits with the country code — for the "Connect WhatsApp" wa.me link. */
  displayNumber: () => digits(process.env.WHATSAPP_DISPLAY_NUMBER),
  graphVersion: () => process.env.WHATSAPP_GRAPH_VERSION || "v21.0",
  /** Approved template names (WhatsApp Manager): one with a VIDEO header, one with an IMAGE header. */
  videoTemplate: () => process.env.WHATSAPP_OFFER_TEMPLATE_VIDEO || "creator_booking_video",
  imageTemplate: () => process.env.WHATSAPP_OFFER_TEMPLATE_IMAGE || "creator_booking_image",
  templateLang: () => process.env.WHATSAPP_TEMPLATE_LANG || "en",
  /**
   * The booking-request templates' language. Defaults to WHATSAPP_TEMPLATE_LANG, which the employee
   * posting alerts also use: set this when the two were created in different English variants
   * (en vs en_US), or one of the two features fails with error 132001.
   */
  offerTemplateLang: () => process.env.WHATSAPP_OFFER_TEMPLATE_LANG || process.env.WHATSAPP_TEMPLATE_LANG || "en",
  /**
   * Send a request the moment it is queued instead of at the next minute's tick (2026-12-01: a
   * creator accepted in the portal 14 s after the offer and the WhatsApp request was skipped).
   * The minute tick still retries anything this misses. "0" turns it off (tests drive the tick).
   */
  sendOnQueue: () => process.env.WHATSAPP_SEND_ON_QUEUE !== "0",
  /**
   * How long a request may wait for a quiet minute (load and free memory, the render worker's
   * rule) before its preview is made anyway. 0 = never wait.
   */
  busyWaitMinutes: () => envNum("WHATSAPP_BUSY_WAIT_MIN", 10, 0),
  /** Below this much free memory the preview waits however long (a 2 GB box: never risk the OOM killer). */
  previewMinFreeMb: () => envNum("WHATSAPP_PREVIEW_MIN_FREE_MB", 150, 0),
  /** Offers sent per worker tick (the tick runs every minute; each may run one small ffmpeg job). */
  batch: () => envNum("WHATSAPP_SEND_BATCH", 3, 1),
  /** How long a creator has to send the reason after tapping Decline before it is saved without one. */
  declineReasonMinutes: () => envNum("WHATSAPP_DECLINE_REASON_MIN", 120, 1),
  enabled(): boolean {
    return (
      process.env.WHATSAPP_ENABLED === "1" &&
      !!this.phoneNumberId() && !!this.accessToken() && !!this.appSecret() && !!this.verifyToken()
    );
  },
};

/** "+91 98123-45678" → "919812345678"; null when it is not a plausible international number. */
export function normaliseWhatsappNumber(raw: string | null | undefined): string | null {
  const d = digits(raw ?? undefined);
  return d.length >= 8 && d.length <= 15 ? d : null;
}

/** "919812345678" → "••••5678" (never show a full number back). */
export const whatsappHint = (n: string | null) => (n ? `••••${n.slice(-4)}` : null);

/** What the creator portal shows. Never the full number. */
export function whatsappSummary(c: { whatsappNumber: string | null; whatsappOptInAt: Date | null }) {
  return {
    available: whatsappConfig.enabled() && !!whatsappConfig.displayNumber(),
    connected: !!c.whatsappNumber && !!c.whatsappOptInAt,
    numberHint: c.whatsappOptInAt ? whatsappHint(c.whatsappNumber) : null,
    /** The verified number "Continue with WhatsApp" signs in with (kept after requests stop). */
    signInHint: whatsappHint(c.whatsappNumber),
  };
}

