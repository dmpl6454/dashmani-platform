import { prisma } from "@dashmani/db";
import type { Creator, CreatorAsset, CreatorConnection, Prisma } from "@dashmani/db";
import { CREATOR_STATUSES, type CreatorStatus } from "@dashmani/shared/src/validators/creator";
import { AppError } from "../../middleware/error-handler";
import { likeLiteral } from "../../utils/like-literal";
import { scrubSecrets } from "../../utils/token-crypto";
import { readCreatorTax } from "./creator-tax.service";
import { toAssetView, toConnectionView, toCreatorMe, isPublishable, usablePageWhere, LIVE_CONNECTION_STATUSES } from "./creator-view";
import { syncNetworkDuplicates } from "./creator-discovery.service";
import { sendCreatorEmail, esc, button, creatorLink } from "./creator-email";
import { invalidateCatalogueCache } from "../campaign/rate-card.service";
import { AUDIENCE_HINT_TEXT, audienceHints, type AudienceHint } from "@dashmani/shared/src/campaign/stats";
import { getTargetProfiles, profileKey, statsNoteFor, statsSummary } from "../campaign/target-stats.service";

// Staff review queue for the creator portal (internal portal → /creators).
// ⚠️ Every response goes through creator-view.ts builders plus the admin extras below — never a
// token column (*_enc), the password hash or payout details. Status changes are guarded
// `updateMany WHERE status IN (…)` + count, so two staff clicking at once cannot both win.

/** At most this many creators per list call (the tabs narrow it further). */
const LIST_LIMIT = 500;

const ASSET_LIST_SELECT = {
  kind: true,
  followerCount: true,
  canPublish: true,
  source: true,
  verifiedAt: true,
  networkDuplicateOf: true,
  disconnectedAt: true,
} as const;

/** The connection that describes the creator now: the newest live grant, else the newest at all. */
function currentConnection<T extends Pick<CreatorConnection, "status" | "createdAt">>(rows: T[]): T | null {
  if (rows.length === 0) return null;
  const byNewest = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return byNewest.find((c) => c.status !== "REVOKED") ?? byNewest[0];
}

function searchWhere(q: string | undefined) {
  const term = q?.trim().slice(0, 120);
  if (!term) return {};
  // Prisma sends `contains` + insensitive as ILIKE '%v%' WITHOUT escaping % and _ (see like-literal.ts).
  const pattern = likeLiteral(term);
  return {
    OR: [
      { name: { contains: pattern, mode: "insensitive" as const } },
      { email: { contains: pattern, mode: "insensitive" as const } },
    ],
  };
}

export async function listCreators(opts: { status?: string; q?: string }) {
  const status = opts.status && (CREATOR_STATUSES as readonly string[]).includes(opts.status) ? opts.status : undefined;
  const search = searchWhere(opts.q);

  const [rows, grouped] = await Promise.all([
    prisma.creator.findMany({
      where: { ...search, ...(status ? { status } : {}) },
      orderBy: { createdAt: "desc" },
      take: LIST_LIMIT,
      select: {
        id: true,
        name: true,
        email: true,
        country: true,
        status: true,
        submittedAt: true,
        createdAt: true,
        assets: { select: ASSET_LIST_SELECT },
        connections: { select: { status: true, createdAt: true } },
      },
    }),
    // Tab counts follow the search box but not the selected tab.
    prisma.creator.groupBy({ by: ["status"], where: search, _count: { _all: true } }),
  ]);

  const counts = Object.fromEntries(CREATOR_STATUSES.map((s) => [s, 0])) as Record<CreatorStatus, number>;
  for (const g of grouped) {
    if ((CREATOR_STATUSES as readonly string[]).includes(g.status)) counts[g.status as CreatorStatus] = g._count._all;
  }

  const creators = rows.map((c) => {
    const live = c.assets.filter((a) => a.disconnectedAt == null);
    return {
      id: c.id,
      name: c.name,
      email: c.email,
      country: c.country,
      status: c.status,
      submittedAt: c.submittedAt ? c.submittedAt.toISOString() : null,
      createdAt: c.createdAt.toISOString(),
      pages: live.length,
      publishablePages: live.filter(isPublishable).length,
      followers: live.reduce((sum, a) => sum + (a.followerCount ?? 0), 0),
      connectionStatus: currentConnection(c.connections)?.status ?? null,
    };
  });
  // The review queue first; otherwise newest first (Array.sort is stable, so createdAt order holds).
  creators.sort((a, b) => Number(b.status === "in_review") - Number(a.status === "in_review"));

  return { creators, counts };
}

function toAdminCreator(c: Creator, reviewedByName: string | null, fullTax: boolean) {
  return {
    ...toCreatorMe(c),
    // Staff always see the last review note (the creator only sees it while it explains their state).
    reviewNote: c.reviewNote,
    reviewedAt: c.reviewedAt ? c.reviewedAt.toISOString() : null,
    reviewedById: c.reviewedById,
    reviewedByName,
    closedAt: c.closedAt ? c.closedAt.toISOString() : null,
    // Admins pay the creator, so they see the full GSTIN / PAN. The Sales role reads this same
    // detail (routes/sales.routes.ts) and gets null (DESIGN-CHANGES C3): the masked hint in `tax`
    // is enough to review a creator.
    taxDetails: fullTax ? readCreatorTax(c) : null,
  };
}

async function toAdminAssetViews(assets: CreatorAsset[]) {
  const dupIds = [...new Set(assets.map((a) => a.networkDuplicateOf).filter((x): x is string => !!x))];
  const network = dupIds.length
    ? await prisma.metaAsset.findMany({ where: { id: { in: dupIds } }, select: { id: true, name: true } })
    : [];
  const nameOf = new Map(network.map((n) => [n.id, n.name]));
  // Formats a brand can book on each page right now: an active creator rate card exists only
  // while the creator has a price AND staff set a margin (syncCreatorCards). Shown to staff so
  // "switched on" is never read as "listed".
  const cards = assets.length
    ? await prisma.campaignRateCard.findMany({
        where: { targetType: "creator_asset", targetId: { in: assets.map((a) => a.id) }, active: true },
        select: { targetId: true, format: true },
      })
    : [];
  const listedOf = new Map<string, string[]>();
  for (const c of cards) listedOf.set(c.targetId, [...(listedOf.get(c.targetId) ?? []), c.format]);
  // Typical views, tags and vetting hints — STAFF ONLY (these views are served to admins and the
  // Sales role, never to creators: creators see their own numbers only through getOwnPrices, and
  // never the hints). Fail-open: an unreadable profile shows no figures, never a failed page.
  const ids = assets.map((a) => a.id);
  const [profiles, categoryCards] = await Promise.all([
    getTargetProfiles(ids.map((id) => ({ targetType: "creator_asset", targetId: id }))),
    ids.length
      ? prisma.campaignRateCard.findMany({ where: { targetType: "creator_asset", targetId: { in: ids }, category: { not: null } }, select: { targetId: true, category: true } })
      : [],
  ]);
  const staffCategoryOf = new Map<string, string>();
  for (const c of categoryCards) if (c.category && !staffCategoryOf.has(c.targetId)) staffCategoryOf.set(c.targetId, c.category);
  const now = new Date();
  return assets.map((a) => {
    const profile = profiles.get(profileKey("creator_asset", a.id));
    const stats = statsSummary(profile, now);
    // Hints need measured figures: a page never measured has none (not "too few posts").
    const hints: AudienceHint[] = stats
      ? audienceHints({ followers: a.followerCount, medianViews: stats.medianViews, medianEngagements: stats.medianEngagements, postsSampled: stats.postsSampled })
      : [];
    return {
      ...toAssetView(a),
      listedFormats: (listedOf.get(a.id) ?? []).sort(),
      tasks: a.tasks,
      // "Already on our network": the duplicate exists even when its network row has since gone.
      networkDuplicateOfName: a.networkDuplicateOf ? nameOf.get(a.networkDuplicateOf) ?? null : null,
      /** Content languages (codes) — set by the creator or by staff. */
      languages: profile?.languages ?? [],
      /** The creator's own category suggestion ("Creator suggests: Food"). Brands never see it. */
      profileCategory: profile?.category ?? null,
      /** The category staff set on the rate card — what brands see. */
      staffCategory: staffCategoryOf.get(a.id) ?? null,
      /** Typical views (as of stats.fetchedAt). null = not measured yet. */
      stats,
      /** Why the last measurement failed (staff only; the last good figures are kept). */
      statsError: profile?.statsError ?? null,
      statsAttemptedAt: profile?.statsAttemptedAt ? profile.statsAttemptedAt.toISOString() : null,
      /** A label the figures need (business discovery reel views), else null. */
      statsNote: statsNoteFor(profile),
      /** Things to check before listing the page — reasons to look, never proof. */
      hints,
      hintText: hints.map((h) => AUDIENCE_HINT_TEXT[h]),
    };
  });
}
export type AdminAssetView = Awaited<ReturnType<typeof toAdminAssetViews>>[number];

/**
 * The staff creator page. `fullTax` (default true, the admin route) includes the full GSTIN / PAN;
 * the Sales role's routes pass false.
 */
export async function getCreatorDetail(id: string, opts: { fullTax?: boolean } = {}) {
  const c = await prisma.creator.findUnique({
    where: { id },
    include: {
      connections: true,
      assets: { orderBy: [{ disconnectedAt: { sort: "asc", nulls: "first" } }, { kind: "asc" }, { name: "asc" }] },
    },
  });
  if (!c) throw new AppError(404, "NOT_FOUND", "Creator not found");
  const reviewer = c.reviewedById
    ? await prisma.user.findUnique({ where: { id: c.reviewedById }, select: { name: true } })
    : null;
  const { connections, assets, ...creator } = c;
  const conn = currentConnection(connections);
  return {
    creator: toAdminCreator(creator, reviewer?.name ?? null, opts.fullTax !== false),
    connection: conn ? toConnectionView(conn) : null,
    assets: await toAdminAssetViews(assets),
  };
}
export type AdminCreatorDetail = Awaited<ReturnType<typeof getCreatorDetail>>;

// ── Review transitions ────────────────────────────────────────────────────────

type ReviewAction = "approve" | "reject" | "suspend" | "reinstate";

const TRANSITIONS: Record<ReviewAction, { from: string[]; to: string }> = {
  // "draft" (Setting up, never submitted) too: staff may approve a creator they already know before
  // the creator presses Submit (owner, 2026-11-30). Safe because approval switches nothing on —
  // each page is still turned on by hand and only when it is connected and publishable.
  approve: { from: ["in_review", "draft"], to: "approved" },
  reject: { from: ["in_review"], to: "rejected" },
  suspend: { from: ["approved"], to: "suspended" },
  reinstate: { from: ["suspended"], to: "approved" },
};

const STATE_HINT: Record<ReviewAction, string> = {
  approve: "Only a creator in review or still setting up can be approved.",
  reject: "Only a creator in review can be rejected.",
  suspend: "Only an approved creator can be suspended.",
  reinstate: "Only a suspended creator can be reinstated.",
};

function noteBlock(note: string | null | undefined, label: string) {
  if (!note) return "";
  return `<p style="margin:16px 0 4px;font-weight:700">${esc(label)}</p><p style="margin:0;white-space:pre-wrap;background:#f4f4f6;padding:12px 14px">${esc(note)}</p>`;
}

/** What a creator approved while still setting up must still do (named in their email). */
type SetupGaps = { emailUnverified: boolean; noPublishablePage: boolean };

function setupNextSteps(gaps: SetupGaps | null) {
  if (!gaps || (!gaps.emailUnverified && !gaps.noPublishablePage)) return "";
  const items = [
    gaps.emailUnverified ? "Confirm your email address (use the link we sent you, or send a new one from your dashboard)." : null,
    gaps.noPublishablePage ? "Add your pages: connect Facebook, or add your Instagram, YouTube or X by link on the Pages screen." : null,
  ].filter(Boolean);
  return `<p style="margin:16px 0 4px;font-weight:700">Two minutes to finish setting up</p><ul style="margin:0;padding-left:20px">${items.map((i) => `<li style="margin:0 0 6px">${esc(i as string)}</li>`).join("")}</ul><p style="margin:8px 0 0">Once a page is connected, our team switches it on and brands can book it.</p>`;
}

function reviewEmail(action: ReviewAction, name: string, note: string | null, gaps: SetupGaps | null = null) {
  const hi = `<p style="margin:0 0 12px">Hi ${esc(name)},</p>`;
  const contact = `<p style="margin:16px 0 0">Questions? Reply to this email or write to creators@digitalsukoon.com.</p>`;
  switch (action) {
    case "approve":
      return {
        subject: "You're approved as a Digital Sukoon creator",
        title: "You're approved",
        body: `${hi}<p style="margin:0 0 12px">Good news — our team reviewed your pages and approved your creator account.</p>${noteBlock(note, "A note from our team")}${setupNextSteps(gaps)}<p style="margin:18px 0">${button(creatorLink("/dashboard"), "Open your dashboard")}</p>`,
      };
    case "reject":
      return {
        subject: "About your Digital Sukoon creator application",
        title: "Your application was not approved",
        body: `${hi}<p style="margin:0 0 12px">Thank you for applying. Our team reviewed your account and could not approve it this time.</p>${noteBlock(note, "Why")}<p style="margin:16px 0 0">You can fix what the note mentions and submit again from your dashboard.</p><p style="margin:18px 0">${button(creatorLink("/dashboard"), "Open your dashboard")}</p>${contact}`,
      };
    case "suspend":
      return {
        subject: "Your Digital Sukoon creator account is suspended",
        title: "Your account is suspended",
        body: `${hi}<p style="margin:0 0 12px">Our team has suspended your creator account. Your pages are no longer offered while it is suspended. You can still sign in and see your account.</p>${noteBlock(note, "Why")}${contact}`,
      };
    case "reinstate":
      return {
        subject: "Your Digital Sukoon creator account is active again",
        title: "Your account is active again",
        body: `${hi}<p style="margin:0 0 12px">Our team has lifted the suspension on your creator account.</p>${noteBlock(note, "A note from our team")}<p style="margin:16px 0 0">Your pages stay switched off until our team turns them on again.</p><p style="margin:18px 0">${button(creatorLink("/dashboard"), "Open your dashboard")}</p>`,
      };
  }
}

export async function reviewCreator(id: string, action: ReviewAction, staffId: string, note?: string | null, opts: { fullTax?: boolean } = {}) {
  const { from, to } = TRANSITIONS[action];
  const now = new Date();
  const reviewNote = note?.trim() || null;

  // Approving a creator who never submitted: their email names what is still left to do.
  let gaps: SetupGaps | null = null;
  if (action === "approve") {
    const before = await prisma.creator.findUnique({
      where: { id },
      select: { status: true, emailVerifiedAt: true, assets: { where: { disconnectedAt: null }, select: { canPublish: true, networkDuplicateOf: true, disconnectedAt: true, source: true, verifiedAt: true } } },
    });
    if (before?.status === "draft") {
      gaps = {
        emailUnverified: !before.emailVerifiedAt,
        noPublishablePage: !before.assets.some(isPublishable),
      };
    }
  }

  const count = await prisma.$transaction(async (tx) => {
    const res = await tx.creator.updateMany({
      where: { id, status: { in: from } },
      data: { status: to, reviewNote, reviewedById: staffId, reviewedAt: now },
    });
    // A suspended creator's pages stop being offered at once; reinstating does NOT turn them
    // back on (staff re-enable each page deliberately).
    if (res.count === 1 && action === "suspend") {
      await tx.creatorAsset.updateMany({
        where: { creatorId: id, enabled: true },
        data: { enabled: false, enabledById: null, enabledAt: null },
      });
    }
    return res.count;
  });

  // A suspended creator's pages leave the client catalogue now, not when the memo expires.
  if (count === 1) invalidateCatalogueCache();
  if (count === 0) {
    const exists = await prisma.creator.findUnique({ where: { id }, select: { status: true } });
    if (!exists) throw new AppError(404, "NOT_FOUND", "Creator not found");
    throw new AppError(409, "INVALID_STATE", `${STATE_HINT[action]} This creator is ${exists.status.replace("_", " ")}.`);
  }

  const c = await prisma.creator.findUnique({ where: { id }, select: { email: true, name: true } });
  let emailSent = false;
  if (c) {
    const mail = reviewEmail(action, c.name, reviewNote, gaps);
    // The status change stands even when the email cannot be sent (no SMTP, Gmail refusing).
    // sendEmail answers null for both; the staff screen says so instead of claiming delivery.
    try {
      emailSent = (await sendCreatorEmail(c.email, mail.subject, mail.title, mail.body)) != null;
    } catch (e) {
      console.warn(`[creator-admin] ${action} email failed for ${id}: ${scrubSecrets(e instanceof Error ? e.message : String(e))}`);
    }
    if (!emailSent) console.warn(`[creator-admin] ${action} email for ${id} was not sent`);
  }

  return { ...(await getCreatorDetail(id, opts)), emailSent };
}

// ── Page (asset) switch ───────────────────────────────────────────────────────

type BlockReason = "creator_not_approved" | "disconnected" | "connection_not_live" | "network_duplicate" | "cannot_publish" | "not_verified";

const BLOCK_MESSAGE: Record<BlockReason, string> = {
  creator_not_approved: "The creator must be approved before their pages can be turned on.",
  disconnected: "This page is disconnected — the creator must reconnect it first.",
  connection_not_live: "The creator's Facebook connection has lapsed — they must reconnect it first.",
  network_duplicate: "This page is already on our network, so it can't be offered as a creator page.",
  cannot_publish: "We can't publish to this page through the API yet (see the probe error).",
  not_verified: "This page was added by link and isn't verified yet — the code isn't in its bio (an X page is verified by our team).",
};

type AssetGate = Pick<CreatorAsset, "disconnectedAt" | "networkDuplicateOf" | "canPublish" | "source" | "verifiedAt"> & {
  creator: { status: string };
  connection: { status: string; revokedAt: Date | null } | null;
};
const GATE_SELECT = {
  disconnectedAt: true,
  networkDuplicateOf: true,
  canPublish: true,
  source: true,
  verifiedAt: true,
  creator: { select: { status: true } },
  connection: { select: { status: true, revokedAt: true } },
} as const;

function blockReason(a: AssetGate): BlockReason | null {
  if (a.creator.status !== "approved") return "creator_not_approved";
  if (a.disconnectedAt) return "disconnected";
  if (a.networkDuplicateOf) return "network_duplicate";
  // A page added by link: proven ownership is what a live connection + publish probe are for
  // a Facebook-login page. The creator posts bookings on it themselves.
  if (a.source === "link") return a.verifiedAt ? null : "not_verified";
  if (!a.connection || a.connection.revokedAt || !(LIVE_CONNECTION_STATUSES as readonly string[]).includes(a.connection.status)) {
    return "connection_not_live";
  }
  if (!a.canPublish) return "cannot_publish";
  return null;
}

function notEnableable(reason: BlockReason): never {
  throw new AppError(409, "NOT_ENABLEABLE", BLOCK_MESSAGE[reason], [{ field: "reason", message: reason }]);
}

export async function setAssetEnabled(creatorId: string, assetId: string, enabled: boolean, staffId: string) {
  const exists = await prisma.creatorAsset.findFirst({ where: { id: assetId, creatorId }, select: { id: true } });
  if (!exists) throw new AppError(404, "NOT_FOUND", "Page not found");
  let switchedOn = false;

  if (enabled) {
    // The stored duplicate flag is only as fresh as the creator's last discovery: re-check it
    // against our network NOW, so a page staff connected since can never be switched on here.
    await syncNetworkDuplicates([assetId]);
    const asset = await prisma.creatorAsset.findFirst({ where: { id: assetId, creatorId }, select: GATE_SELECT });
    if (!asset) throw new AppError(404, "NOT_FOUND", "Page not found");
    const reason = blockReason(asset);
    if (reason) notEnableable(reason);
    // Re-assert every condition in the write itself: a suspend, a disconnect or a re-discovery
    // that lands between the read above and this write must win.
    const gate = {
      id: assetId,
      creatorId,
      networkDuplicateOf: null,
      disconnectedAt: null,
      creator: { status: "approved" },
      ...usablePageWhere,
    } satisfies Prisma.CreatorAssetWhereInput;
    const data = { enabled: true, enabledById: staffId, enabledAt: new Date() };
    // OFF → ON first: only that change tells the creator. Saving an already-on page again (the
    // second write) passes the same gate and sends nothing.
    switchedOn = (await prisma.creatorAsset.updateMany({ where: { ...gate, enabled: false }, data })).count === 1;
    const res = switchedOn ? { count: 1 } : await prisma.creatorAsset.updateMany({ where: gate, data });
    if (res.count === 0) {
      const now = await prisma.creatorAsset.findFirst({ where: { id: assetId, creatorId }, select: GATE_SELECT });
      if (!now) throw new AppError(404, "NOT_FOUND", "Page not found");
      notEnableable(blockReason(now) ?? "cannot_publish");
    }
  } else {
    await prisma.creatorAsset.updateMany({
      where: { id: assetId, creatorId },
      data: { enabled: false, enabledById: null, enabledAt: null },
    });
  }

  invalidateCatalogueCache();
  const row = await prisma.creatorAsset.findUnique({ where: { id: assetId } });
  if (!row) throw new AppError(404, "NOT_FOUND", "Page not found");
  if (switchedOn) void sendPageOnEmail(creatorId, row.name);
  return (await toAdminAssetViews([row]))[0];
}

/**
 * Tells the creator a page is switched on for booking. A format is listed for brands only once it
 * also has the creator's price and our team's margin, so the email points at the Prices page (which
 * shows each format's listing) rather than promising bookings. Fire-and-forget: the switch stands even when the email cannot be sent.
 */
async function sendPageOnEmail(creatorId: string, pageName: string) {
  try {
    const c = await prisma.creator.findUnique({ where: { id: creatorId }, select: { email: true, name: true, status: true } });
    if (!c || c.status !== "approved") return;
    const body =
      `<p style="margin:0 0 12px">Hi ${esc(c.name)},</p>` +
      `<p style="margin:0 0 12px">Our team has switched on <strong>${esc(pageName)}</strong> for booking. Set your price for each type of post on the Prices page: each one shows when brands can book it, once our team has finished pricing it.</p>` +
      `<p style="margin:0 0 12px">Nothing is posted until you accept a booking.</p>` +
      `<p style="margin:18px 0">${button(creatorLink("/prices"), "Set your prices")}</p>`;
    const sent = await sendCreatorEmail(c.email, `${pageName} is switched on for booking`, "Your page is switched on", body);
    if (sent == null) console.warn(`[creator-admin] page-on email for creator ${creatorId} was not sent`);
  } catch (e) {
    console.warn(`[creator-admin] page-on email failed for creator ${creatorId}: ${scrubSecrets(e instanceof Error ? e.message : String(e))}`);
  }
}
