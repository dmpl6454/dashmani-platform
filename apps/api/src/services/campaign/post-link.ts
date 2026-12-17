import { type Prisma } from "@dashmani/db";
import { canonicalKey, LIVE_ITEM_STATUSES } from "@dashmani/shared";
import { AppError } from "../../middleware/error-handler";
import { facebookIdsFromUrl } from "./item-stats.service";

type Tx = Prisma.TransactionClient;

/**
 * One key per post, however its link is written: the shared canonical key for Instagram, YouTube
 * and Facebook reels; a Facebook post or video by its id (/posts/<id>, permalink.php?story_fbid=,
 * /videos/<id>); else host and path without "www." or a trailing slash (a query never names the
 * post there). Pure.
 */
export function postLinkKey(url: string | null | undefined): string {
  const key = canonicalKey(url);
  if (/^(ig|yt|fb):/.test(key)) return key;
  const fb = facebookIdsFromUrl(url);
  if (fb?.video) return `fb:${fb.video}`;
  if (fb?.post) return `fbpost:${fb.post}`;
  try {
    const u = new URL((url ?? "").trim());
    return `${u.hostname.toLowerCase().replace(/^(www\.|m\.|mobile\.|web\.)/, "")}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return key;
  }
}

/**
 * One post is the post of one booking only. A link already recorded on another live booking of
 * the same page — the same post, however its link is written (postLinkKey) — is refused: two
 * brands would each be told their own post is live, and a creator would be paid twice for one
 * post. Call it inside the transaction that records the link: the per-page lock makes two records
 * at the same moment wait for each other, so neither can slip past the check.
 */
export async function assertPostLinkFree(tx: Tx, item: { id: string; targetType: string; targetId: string }, url: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`post-link:${item.targetType}:${item.targetId}`}))`;
  const key = postLinkKey(url);
  const others = await tx.campaignBookingItem.findMany({
    where: { targetType: item.targetType, targetId: item.targetId, id: { not: item.id }, status: { in: [...LIVE_ITEM_STATUSES] }, permalink: { not: null } },
    select: { permalink: true, booking: { select: { brand: true } } },
    take: 1000,
  });
  const same = others.find((o) => postLinkKey(o.permalink) === key);
  if (same) {
    throw new AppError(
      409,
      "SAME_POST_LINK",
      `This link is already recorded for another booking on this page (${same.booking.brand}). Each booking needs its own post — paste the link of the post made for this one.`,
    );
  }
}

/**
 * Of these posts, the ones whose link is the same post as another live post's on the same page
 * (recorded before the check above existed, or straight in the database). Pure.
 */
export function sameLinkIds(rows: Array<{ id: string; targetType: string; targetId: string; permalink: string | null }>): Set<string> {
  const byKey = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.permalink?.trim()) continue;
    const k = `${r.targetType}|${r.targetId}|${postLinkKey(r.permalink)}`;
    byKey.set(k, [...(byKey.get(k) ?? []), r.id]);
  }
  const out = new Set<string>();
  for (const ids of byKey.values()) if (ids.length > 1) for (const id of ids) out.add(id);
  return out;
}
