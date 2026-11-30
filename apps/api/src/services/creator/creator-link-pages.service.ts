import crypto from "crypto";
import { prisma } from "@dashmani/db";
import type { CreatorLinkPlatform } from "@dashmani/shared/src/validators/creator";
import { AppError } from "../../middleware/error-handler";
import { invalidateCatalogueCache } from "../campaign/rate-card.service";
import { lookupPublicInstagramProfile } from "../social-insights/meta-followers";
import { resolveYouTubeChannel } from "../social-insights/youtube-followers";
import { adminAlert } from "./creator-email";
import { LIVE_CONNECTION_STATUSES, toAssetView } from "./creator-view";

// Creator pages added by LINK (owner, 2026-11-30): Instagram, YouTube and X without Facebook login.
//
// The creator pastes their profile link; we look the profile up (Instagram professional accounts
// through Meta's business lookup, YouTube through the Data API, X by handle only) and give them a
// short code. They put the code in their bio / channel description and press "Check" — we read it
// for Instagram and YouTube; an X page is checked by our team (we have no X API access).
//
// ⚠️ RULES:
//  • Ownership is the bio code (or a staff check for X). Nothing else verifies a link page: an
//    unverified page can't be priced, switched on or count for review.
//  • A page proven by another creator (code or Facebook login) is never taken: 409, write to us.
//    An unproven claim (code not in the bio yet) can be taken by the next person who adds it.
//  • A page with booking lines on it never moves to another creator (recording a post checks
//    the page is still that creator's).
//  • Our own network pages are flagged (networkDuplicateOf) and can never be booked.
//  • The creator posts every booking on a link page themselves (no token): publish.service sends
//    those to the creator with LINK_PAGE_REASON.

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L
const MAX_LINK_PAGES = 20;
const CHECK_COOLDOWN_MS = 15_000;
const lastCheck = new Map<string, number>();

const KIND_OF: Record<CreatorLinkPlatform, "instagram_account" | "youtube_channel" | "x_account"> = {
  instagram: "instagram_account",
  youtube: "youtube_channel",
  x: "x_account",
};

const newCode = () => `DS-${Array.from(crypto.randomBytes(6), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("")}`;
const clip = (s: string | null | undefined, n: number) => (s ? s.slice(0, n) : null);

// ── Parsing what the creator pasted ─────────────────────────────────────────────────────────

const IG_RESERVED = new Set(["p", "reel", "reels", "tv", "stories", "explore", "accounts", "direct"]);
const X_RESERVED = new Set(["home", "i", "search", "intent", "explore", "settings", "messages", "notifications", "share", "hashtag"]);

function hostAndPath(raw: string): { host: string; segs: string[] } | null {
  const t = raw.trim();
  // A link, not a handle: a scheme, a path, or a bare site name. "@ravi.eats" / "ravi.eats" are
  // handles — Instagram usernames may contain dots.
  if (t.startsWith("@")) return null;
  if (!/^https?:\/\//i.test(t) && !t.includes("/") && !/^(www\.|m\.)?(instagram|x|twitter|youtube)\.com$/i.test(t)) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
    return { host: u.hostname.toLowerCase().replace(/^(www\.|m\.|mobile\.)/, ""), segs: u.pathname.split("/").filter(Boolean) };
  } catch {
    return null;
  }
}

/** "@name", "name" or "instagram.com/name" → the username; null when it isn't a profile link. */
export function parseInstagram(raw: string): string | null {
  const hp = hostAndPath(raw);
  let name: string | undefined;
  if (hp) {
    if (hp.host !== "instagram.com") return null;
    name = hp.segs[0];
    if (!name || IG_RESERVED.has(name.toLowerCase())) return null;
  } else {
    name = raw.trim().replace(/^@/, "");
  }
  return /^[A-Za-z0-9._]{1,30}$/.test(name) ? name.toLowerCase() : null;
}

/** "@name", "name", "x.com/name" or "twitter.com/name" → the handle; null when it isn't a profile link. */
export function parseX(raw: string): string | null {
  const hp = hostAndPath(raw);
  let name: string | undefined;
  if (hp) {
    if (hp.host !== "x.com" && hp.host !== "twitter.com") return null;
    name = hp.segs[0];
    if (!name || X_RESERVED.has(name.toLowerCase())) return null;
  } else {
    name = raw.trim().replace(/^@/, "");
  }
  return /^[A-Za-z0-9_]{1,15}$/.test(name) ? name.toLowerCase() : null;
}

/** A YouTube channel link or @handle (a /channel/UC… link, a /@handle link, @handle or a UC… id). */
export function looksLikeYouTube(raw: string): boolean {
  const hp = hostAndPath(raw);
  if (!hp) return /^@?[A-Za-z0-9._-]{3,100}$/.test(raw.trim());
  if (hp.host !== "youtube.com") return false;
  return hp.segs[0]?.startsWith("@") || hp.segs[0] === "channel";
}

// ── Our own network ─────────────────────────────────────────────────────────────────────────

async function ourNetworkCopy(kind: string, metaId: string, handle: string | null): Promise<string | null> {
  if (kind === "instagram_account") {
    const m = await prisma.metaAsset.findFirst({ where: { kind: "INSTAGRAM_ACCOUNT", metaId }, select: { id: true } });
    if (m) return m.id;
  }
  const slug = kind === "youtube_channel" ? "youtube" : kind === "x_account" ? "x" : "instagram";
  const or: Array<Record<string, unknown>> = [];
  if (handle) or.push({ handle: { equals: handle, mode: "insensitive" } }, { handle: { equals: `@${handle}`, mode: "insensitive" } });
  if (kind === "youtube_channel") or.push({ profileUrl: { contains: metaId } });
  if (or.length === 0) return null;
  const s = await prisma.socialAccount.findFirst({ where: { platform: { slug }, OR: or as never }, select: { id: true } });
  return s?.id ?? null;
}

// ── Adding a page ───────────────────────────────────────────────────────────────────────────

interface Resolved {
  kind: "instagram_account" | "youtube_channel" | "x_account";
  metaId: string;
  name: string;
  username: string | null;
  followers: number | null;
  pictureUrl: string | null;
  profileUrl: string;
}

async function resolveLink(platform: CreatorLinkPlatform, link: string): Promise<Resolved> {
  if (platform === "instagram") {
    const username = parseInstagram(link);
    if (!username) throw new AppError(400, "BAD_LINK", "That isn't an Instagram profile link. Paste the link to your profile (instagram.com/yourname) or your @username.");
    const p = await lookupPublicInstagramProfile(username);
    if (p.status === "unavailable") throw new AppError(503, "LOOKUP_BUSY", "We couldn't reach Instagram just now. Please try again in a few minutes.");
    if (p.status === "not_found") {
      throw new AppError(
        400,
        "IG_NOT_PROFESSIONAL",
        `We couldn't find @${username} as an Instagram professional account. Check the spelling, and switch the account to Professional (Creator or Business) in Instagram's settings — it's free.`,
      );
    }
    return {
      kind: "instagram_account",
      metaId: p.id,
      name: p.name || `@${p.username}`,
      username: p.username,
      followers: p.followers,
      pictureUrl: p.pictureUrl,
      profileUrl: `https://www.instagram.com/${p.username}/`,
    };
  }
  if (platform === "youtube") {
    if (!looksLikeYouTube(link)) throw new AppError(400, "BAD_LINK", "That isn't a YouTube channel link. Paste your channel link (youtube.com/@yourname) or your @handle.");
    const ch = await resolveYouTubeChannel(link);
    if (!ch) throw new AppError(400, "YT_NOT_FOUND", "We couldn't find that YouTube channel. Paste the link from your channel page (youtube.com/@yourname).");
    return {
      kind: "youtube_channel",
      metaId: ch.channelId,
      name: ch.title,
      username: ch.handle,
      followers: ch.subscribers,
      pictureUrl: ch.thumbnailUrl,
      profileUrl: ch.handle ? `https://www.youtube.com/@${ch.handle}` : `https://www.youtube.com/channel/${ch.channelId}`,
    };
  }
  const handle = parseX(link);
  if (!handle) throw new AppError(400, "BAD_LINK", "That isn't an X profile link. Paste the link to your profile (x.com/yourname) or your @handle.");
  return { kind: "x_account", metaId: handle, name: `@${handle}`, username: handle, followers: null, pictureUrl: null, profileUrl: `https://x.com/${handle}` };
}

export async function listLinkPages(creatorId: string) {
  const rows = await prisma.creatorAsset.findMany({
    where: { creatorId, source: "link", disconnectedAt: null },
    orderBy: [{ kind: "asc" }, { createdAt: "asc" }],
  });
  return rows.map(toAssetView);
}

export async function addLinkPage(creatorId: string, input: { platform: CreatorLinkPlatform; link: string }) {
  const count = await prisma.creatorAsset.count({ where: { creatorId, source: "link", disconnectedAt: null } });
  if (count >= MAX_LINK_PAGES) throw new AppError(409, "TOO_MANY_PAGES", `You can add up to ${MAX_LINK_PAGES} pages by link. Remove one first.`);

  const r = await resolveLink(input.platform, input.link);
  const network = await ourNetworkCopy(r.kind, r.metaId, r.username);
  const existing = await prisma.creatorAsset.findUnique({
    where: { kind_metaId: { kind: r.kind, metaId: r.metaId } },
    select: {
      id: true, creatorId: true, source: true, verifiedAt: true, disconnectedAt: true,
      creator: { select: { status: true } },
      connection: { select: { status: true, revokedAt: true } },
    },
  });

  if (existing && existing.creatorId === creatorId && !existing.disconnectedAt) {
    throw new AppError(409, "ALREADY_ADDED", existing.source === "meta" ? "This page is already on your Pages through Facebook." : "You've already added this page — it's on your list below.");
  }
  if (existing && existing.creatorId !== creatorId) {
    const holderLive =
      !existing.disconnectedAt &&
      existing.creator.status !== "closed" &&
      (existing.source === "link"
        ? existing.verifiedAt != null
        : !!existing.connection && !existing.connection.revokedAt && (LIVE_CONNECTION_STATUSES as readonly string[]).includes(existing.connection.status));
    if (holderLive) {
      throw new AppError(409, "CLAIMED_ELSEWHERE", "This page is already connected to another creator account. If it's yours, write to creators@digitalsukoon.com.");
    }
    const booked = await prisma.campaignBookingItem.count({ where: { targetType: "creator_asset", targetId: existing.id } });
    if (booked > 0) {
      throw new AppError(409, "CLAIMED_ELSEWHERE", "This page has bookings under another creator account. Write to creators@digitalsukoon.com and we'll sort it out.");
    }
  }

  const data = {
    creatorId,
    connectionId: null,
    source: "link",
    name: clip(r.name, 300)!,
    username: r.username,
    followerCount: r.followers,
    pictureUrl: r.pictureUrl,
    profileUrl: r.profileUrl,
    verifyCode: newCode(),
    verifiedAt: null,
    verifiedById: null,
    verifyError: null,
    networkDuplicateOf: network,
    canPublish: false,
    publishProbeError: null,
    pageTokenEnc: null,
    parentPageId: null,
    tasks: [],
    enabled: false,
    enabledById: null,
    enabledAt: null,
    disconnectedAt: null,
  };
  let row;
  if (existing) {
    // Re-adding a page this creator removed, or taking over an unproven / lapsed claim. The
    // previous holder's prices are theirs, not the new creator's: they go.
    row = await prisma.$transaction(async (tx) => {
      if (existing.creatorId !== creatorId) await tx.creatorPagePrice.deleteMany({ where: { assetId: existing.id } });
      return tx.creatorAsset.update({ where: { id: existing.id }, data });
    });
  } else {
    try {
      row = await prisma.creatorAsset.create({ data: { kind: r.kind, metaId: r.metaId, ...data } });
    } catch (e: any) {
      if (e?.code === "P2002") throw new AppError(409, "CLAIMED_ELSEWHERE", "This page was just added by another account. If it's yours, write to creators@digitalsukoon.com.");
      throw e;
    }
  }
  invalidateCatalogueCache();
  return toAssetView(row);
}

// ── Checking the code ───────────────────────────────────────────────────────────────────────

async function ownLinkPage(creatorId: string, assetId: string) {
  const a = await prisma.creatorAsset.findFirst({ where: { id: assetId, creatorId, source: "link", disconnectedAt: null } });
  if (!a) throw new AppError(404, "NOT_FOUND", "Page not found");
  return a;
}

export async function checkLinkPage(creatorId: string, assetId: string) {
  const a = await ownLinkPage(creatorId, assetId);
  if (a.verifiedAt) return toAssetView(a);
  const last = lastCheck.get(a.id) ?? 0;
  if (Date.now() - last < CHECK_COOLDOWN_MS) throw new AppError(429, "TOO_SOON", "Give it a few seconds, then check again.");
  lastCheck.set(a.id, Date.now());
  if (lastCheck.size > 5000) lastCheck.clear();

  const code = (a.verifyCode ?? "").toUpperCase();
  let found = false;
  let refresh: { name?: string; followerCount?: number | null; pictureUrl?: string | null } = {};
  let error: string;

  if (a.kind === "instagram_account") {
    const p = await lookupPublicInstagramProfile(a.username ?? "");
    if (p.status === "unavailable") throw new AppError(503, "LOOKUP_BUSY", "We couldn't reach Instagram just now. Please try again in a few minutes.");
    if (p.status === "ok" && p.id !== a.metaId) {
      error = "This username now belongs to a different Instagram account. Remove this page and add it again.";
    } else {
      found = p.status === "ok" && p.biography.toUpperCase().includes(code);
      if (p.status === "ok") refresh = { name: p.name || `@${p.username}`, followerCount: p.followers, pictureUrl: p.pictureUrl };
      error = `We couldn't find ${code} in your Instagram bio yet. Add it to your bio, save, and check again — it can take a minute to show.`;
    }
  } else if (a.kind === "youtube_channel") {
    const ch = await resolveYouTubeChannel(a.metaId);
    if (!ch) throw new AppError(503, "LOOKUP_BUSY", "We couldn't reach YouTube just now. Please try again in a few minutes.");
    found = ch.description.toUpperCase().includes(code);
    refresh = { name: ch.title, followerCount: ch.subscribers, pictureUrl: ch.thumbnailUrl };
    error = `We couldn't find ${code} in your channel description yet. Add it (YouTube Studio → Customisation → Basic info → Description), publish, and check again.`;
  } else {
    // X: no API access — our team checks the bio by hand and marks the page verified.
    const alreadyAsked = (a.verifyError ?? "").startsWith("Our team");
    error = "Our team checks X profiles by hand — usually within a working day. Keep the code in your bio until this page shows Verified.";
    if (!alreadyAsked) {
      const c = await prisma.creator.findUnique({ where: { id: creatorId }, select: { name: true, email: true } });
      void adminAlert(
        "Creator X profile to check",
        [
          { label: "Creator", value: `${c?.name ?? ""} <${c?.email ?? ""}>` },
          { label: "X profile", value: a.profileUrl ?? `https://x.com/${a.username}` },
          { label: "Code to find in the bio", value: code },
          { label: "Then", value: "Open the creator in the staff portal → their X page → Mark verified." },
        ],
        `/creators/${creatorId}`,
      ).catch(() => undefined);
    }
  }

  const row = await prisma.creatorAsset.update({
    where: { id: a.id },
    data: found
      ? { ...refresh, verifiedAt: new Date(), verifyError: null }
      : { ...refresh, verifyError: error.slice(0, 300) },
  });
  if (found) invalidateCatalogueCache();
  return toAssetView(row);
}

export async function removeLinkPage(creatorId: string, assetId: string) {
  const a = await ownLinkPage(creatorId, assetId);
  await prisma.creatorAsset.update({ where: { id: a.id }, data: { disconnectedAt: new Date(), enabled: false, enabledById: null, enabledAt: null } });
  invalidateCatalogueCache();
  return { removed: true };
}

// ── Staff: verify an X page by hand (or undo a verification) ─────────────────────────────────

export async function setLinkPageVerified(creatorId: string, assetId: string, verified: boolean, staffId: string) {
  const a = await prisma.creatorAsset.findFirst({ where: { id: assetId, creatorId, source: "link" }, select: { id: true } });
  if (!a) throw new AppError(404, "NOT_FOUND", "That page wasn't added by link.");
  await prisma.creatorAsset.update({
    where: { id: a.id },
    data: verified
      ? { verifiedAt: new Date(), verifiedById: staffId, verifyError: null }
      : { verifiedAt: null, verifiedById: null, enabled: false, enabledById: null, enabledAt: null },
  });
  invalidateCatalogueCache();
}
