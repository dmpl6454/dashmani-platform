import { describe, it, expect } from "vitest";
import { prisma } from "@dashmani/db";
import { buildGap } from "../src/cron/ig-caption-backfill.cron";

// buildGap reads report_links in id-ordered batches (memory fix, 2026-12-17). These
// check it still finds exactly the accounts with Instagram links missing an 'ok'
// caption — with a batch size small enough that keys straddle batches.
const KEYS = ["ZZIGa1", "ZZIGa2", "ZZIGa3", "ZZIGb1"].map((c) => `ig:${c}`);

async function seed() {
  const uniq = `${Date.now()}`;
  const platform = await prisma.platform.create({ data: { name: `IG_${uniq}`, slug: `ig-${uniq}` } });
  const a = await prisma.socialAccount.create({ data: { handle: "@InstaOne", displayName: "One", platformId: platform.id } });
  const b = await prisma.socialAccount.create({ data: { handle: "insta_two", displayName: "Two", platformId: platform.id } });
  const user = await prisma.user.create({ data: { name: "ZZ Emp", email: `zz-ig-${uniq}@example.test`, passwordHash: "x", status: "ACTIVE" } });
  const report = await prisma.dailyReport.create({ data: { employeeId: user.id, date: new Date("2026-12-01") } });
  const link = (accountId: string, url: string, isScheduled = false) =>
    ({ reportId: report.id, accountId, url, platform: "instagram", isScheduled });
  await prisma.reportLink.createMany({
    data: [
      link(a.id, "https://www.instagram.com/reel/ZZIGa1/"),
      link(a.id, "https://instagram.com/p/ZZIGa2/?igsh=x"),
      link(a.id, "https://www.instagram.com/reel/ZZIGa2/"), // same post again
      link(a.id, "https://www.instagram.com/reel/ZZIGa3/"), // has a caption → not missing
      link(a.id, "https://www.instagram.com/reel/ZZIGa4/", true), // scheduled → ignored
      link(a.id, "https://www.youtube.com/watch?v=ZZTESTvid99"), // not Instagram
      link(b.id, "https://www.instagram.com/reel/ZZIGb1/"), // has a caption → b not in gap
    ],
  });
  await prisma.linkContent.createMany({
    data: [
      { canonicalKey: "ig:ZZIGa3", platform: "instagram", status: "ok" },
      { canonicalKey: "ig:ZZIGb1", platform: "instagram", status: "ok" },
      { canonicalKey: "ig:ZZIGa1", platform: "instagram", status: "pending" }, // not ok → still missing
    ],
  });
}

describe("ig caption backfill — buildGap", () => {
  it("lists only accounts with missing Instagram captions, the same at any batch size", async () => {
    await prisma.linkContent.deleteMany({ where: { canonicalKey: { in: KEYS } } });
    try {
      await seed();
      const expected = [{ handle: "InstaOne", missing: ["ig:ZZIGa1", "ig:ZZIGa2"] }];
      for (const batch of [1, 2, 3, 5000]) {
        const gap = (await buildGap(batch)).map((g) => ({ handle: g.handle, missing: [...g.missing].sort() }));
        expect(gap, `batch ${batch}`).toEqual(expected);
      }
    } finally {
      await prisma.linkContent.deleteMany({ where: { canonicalKey: { in: KEYS } } });
    }
  });
});
