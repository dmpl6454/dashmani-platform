import { renderNext } from "../services/campaign/render.service";
import { runCampaignRetention } from "../services/campaign/retention.service";
import { runPublishTick } from "../services/campaign/publish.service";
import { runCreatorOfferExpiry } from "../services/creator/creator-offers.service";
import { alertPassedWindows } from "../services/campaign/review.service";
import { runWhatsappTick } from "../services/creator/creator-whatsapp.service";

// Campaign booking background work:
//  • render worker — every 30 s, at most ONE file per tick (renderNext has its own overlap
//    guard and skips when the box is busy). Kill switch: CAMPAIGN_RENDER_ENABLED=0.
//  • retention — every 6 h, first run 20 min after boot.
//  • publish (Phase 2) — every 60 s, first run 3 min after boot; a no-op unless
//    CAMPAIGN_PUBLISH_ENABLED=1. runPublishTick has its own overlap guard.
// Neither ever throws into the event loop.

let retentionRunning = false;

export function startCampaignCrons() {
  if (process.env.CAMPAIGN_CRONS_ENABLED === "0") return;

  const renderTick = () => {
    renderNext().catch((err) => console.error("[campaign-render] tick failed:", err));
  };
  setTimeout(() => {
    renderTick();
    setInterval(renderTick, 30_000);
  }, 60_000);

  const publishTick = () => {
    runPublishTick().catch((err) => console.error("[campaign-publish] tick failed:", err));
  };
  setTimeout(() => {
    publishTick();
    setInterval(publishTick, 60_000);
  }, 3 * 60_000);

  // Creator marketplace: an offer nobody answered by its deadline becomes "declined" and staff
  // are told. Every 10 min, ≤50 rows per run; its own overlap guard.
  const offerExpiryTick = () => {
    runCreatorOfferExpiry()
      .then((n) => { if (n) console.log(`[creator-offers] ${n} offer(s) expired`); })
      .catch((err) => console.error("[creator-offers] tick failed:", err));
  };
  setTimeout(() => {
    offerExpiryTick();
    setInterval(offerExpiryTick, 10 * 60_000);
  }, 4 * 60_000);

  // WhatsApp booking requests: send what approval queued, and remind once about a Decline whose reason
  // hasn't come. Every minute; a no-op unless WhatsApp is configured (WHATSAPP_ENABLED=1); own overlap guard.
  const whatsappTick = () => {
    runWhatsappTick()
      .then((r) => { if (r.sent || r.reminded) console.log(`[creator-whatsapp] sent=${r.sent} reminded=${r.reminded}`); })
      .catch((err) => console.error("[creator-whatsapp] tick failed:", err));
  };
  setTimeout(() => {
    whatsappTick();
    setInterval(whatsappTick, 60_000);
  }, 5 * 60_000);

  // An approved campaign whose posting window closed with posts still open: staff are emailed
  // once per booking. Hourly; the event record makes a re-run (or a restart) a no-op.
  const windowTick = () => {
    alertPassedWindows()
      .then((n) => { if (n) console.log(`[campaign] ${n} posting-window alert(s)`); })
      .catch((err) => console.error("[campaign] window alert failed:", err));
  };
  setTimeout(() => {
    windowTick();
    setInterval(windowTick, 3600_000);
  }, 25 * 60_000);

  const retentionTick = async () => {
    if (retentionRunning) return;
    retentionRunning = true;
    try {
      const s = await runCampaignRetention();
      if (Object.values(s).some((n) => n > 0)) console.log("[campaign-retention]", JSON.stringify(s));
    } catch (err) {
      console.error("[campaign-retention] failed:", err);
    } finally {
      retentionRunning = false;
    }
  };
  setTimeout(() => {
    void retentionTick();
    setInterval(() => void retentionTick(), 6 * 3600_000);
  }, 20 * 60_000);
}
