// Outreach — the watchlist: Instagram accounts whose NEW posts are read through Meta's business
// discovery and classified. A post that looks paid becomes a lead; everything else is not stored.
import { prisma, Prisma } from "@dashmani/db";
import { outreach as O } from "@dashmani/shared";
import { AppError } from "../../middleware/error-handler";

const view = (w: Prisma.OutreachWatchGetPayload<Record<string, never>>): O.OutreachWatchRow => ({
  id: w.id,
  igHandle: w.igHandle,
  label: w.label,
  kind: w.kind as O.WatchKind,
  active: w.active,
  lastScanAt: w.lastScanAt?.toISOString() ?? null,
  lastScanStatus: w.lastScanStatus,
  lastError: w.lastError,
  nextScanAt: w.nextScanAt?.toISOString() ?? null,
  leadsFound: w.leadsFound,
  createdAt: w.createdAt.toISOString(),
});

export async function listWatch(): Promise<O.OutreachWatchRow[]> {
  return (await prisma.outreachWatch.findMany({ orderBy: [{ active: "desc" }, { igHandle: "asc" }], take: O.OUTREACH_LIMITS.watchMax })).map(view);
}

export async function addWatch(input: { igHandle: string; label?: string | null; kind?: O.WatchKind }, actorId: string): Promise<O.OutreachWatchRow> {
  if ((await prisma.outreachWatch.count()) >= O.OUTREACH_LIMITS.watchMax) throw new AppError(409, "WATCH_FULL", `The watchlist holds at most ${O.OUTREACH_LIMITS.watchMax} accounts — remove one first`);
  try {
    // next_scan_at = now: the first scan happens on the worker's next tick.
    return view(await prisma.outreachWatch.create({ data: { igHandle: input.igHandle, label: input.label ?? null, kind: input.kind ?? "creator", nextScanAt: new Date(), createdById: actorId } }));
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new AppError(409, "WATCH_EXISTS", `@${input.igHandle} is already on the watchlist`);
    throw e;
  }
}

export async function updateWatch(id: string, input: { label?: string | null; kind?: O.WatchKind; active?: boolean }): Promise<O.OutreachWatchRow> {
  const cur = await prisma.outreachWatch.findUnique({ where: { id } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That account isn't on the watchlist");
  return view(
    await prisma.outreachWatch.update({
      where: { id },
      data: {
        ...(input.label !== undefined ? { label: input.label ?? null } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        // Switching back on scans soon, and only looks at posts made from now on... minus the usual look-back.
        ...(input.active !== undefined ? { active: input.active, ...(input.active && !cur.active ? { nextScanAt: new Date(), lastError: null } : {}) } : {}),
      },
    }),
  );
}

export async function removeWatch(id: string): Promise<void> {
  await prisma.outreachWatch.deleteMany({ where: { id } });
}

/** Scan on the worker's next tick instead of waiting for the schedule. */
export async function scanWatchNow(id: string): Promise<O.OutreachWatchRow> {
  const cur = await prisma.outreachWatch.findUnique({ where: { id } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That account isn't on the watchlist");
  if (!cur.active) throw new AppError(409, "WATCH_OFF", "Switch this account on first");
  return view(await prisma.outreachWatch.update({ where: { id }, data: { nextScanAt: new Date(), leaseUntil: null } }));
}
