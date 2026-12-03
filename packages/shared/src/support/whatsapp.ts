// One support WhatsApp number for every domain and subdomain (owner, 2026-12-03; the client
// portal's number since 2026-10-27). A change is one edit here.
export const SUPPORT_WHATSAPP_NUMBER = "919930761000";
export const SUPPORT_WHATSAPP_DISPLAY = "+91 99307 61000";
export const BUG_REPORT_URL = "https://digitalsukoon.com/report-bug";

/** wa.me link that opens WhatsApp (app or web) with a short message already typed. */
export function supportWhatsappUrl(text: string): string {
  return `https://wa.me/${SUPPORT_WHATSAPP_NUMBER}?text=${encodeURIComponent(text)}`;
}
