// Client support on WhatsApp (owner, 2026-10-27). One place for the number, so a change is one edit.
// Since 2026-12-03 the number lives in packages/shared (one support number for every domain).
import { SUPPORT_WHATSAPP_NUMBER, SUPPORT_WHATSAPP_DISPLAY } from "@dashmani/shared/src/support/whatsapp";
export { SUPPORT_WHATSAPP_NUMBER, SUPPORT_WHATSAPP_DISPLAY };

/** wa.me link that opens WhatsApp (app or web) with a short message already typed. */
export function whatsappSupportUrl(context?: string): string {
  const text = context ? `Hi Digital Sukoon, I need help with ${context}.` : "Hi Digital Sukoon, I need help with my client portal.";
  return `https://wa.me/${SUPPORT_WHATSAPP_NUMBER}?text=${encodeURIComponent(text)}`;
}
