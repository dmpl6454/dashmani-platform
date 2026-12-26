import { describe, it, expect } from "vitest";
import {
  DEFAULT_MARKETPLACE_SETTINGS,
  bankHint,
  expectedPayDay,
  indianFyLabel,
  indianFyStart,
  payoutAccountProblem,
  payoutNetPaise,
  rateFor,
  upiHint,
  type MarketplaceSettings,
} from "@dashmani/shared/src/campaign/marketplace";
import {
  accountCouponSchema,
  campaignPlanSchema,
  campaignTrackingSchema,
  marketplaceSettingsSchema,
  payoutAccountSchema,
  recordPayoutSchema,
  targetTagsSchema,
  voidPayoutSchema,
} from "@dashmani/shared/src/validators/marketplace";

// Pure rules behind the marketplace settings, creator payouts and the request validators of the
// four marketplace features. No DB.

const settings: MarketplaceSettings = {
  ratePerThousand: { reel: 12_000, post: 8_000, carousel: null },
  categoryRates: [{ category: "Bollywood news", reel: 15_000, post: null, carousel: 9_000 }],
  payoutDays: 15,
};

describe("rateFor", () => {
  it("uses the category's own rate when it has one, else the default", () => {
    expect(rateFor(settings, "bollywood  NEWS", "reel")).toBe(15_000);
    expect(rateFor(settings, "Bollywood news", "post")).toBe(8_000); // no category rate for posts → default
    expect(rateFor(settings, "Bollywood news", "carousel")).toBe(9_000);
    expect(rateFor(settings, "Food", "reel")).toBe(12_000);
    expect(rateFor(settings, null, "reel")).toBe(12_000);
  });

  it("is null when nothing is set, for an unknown format, or without settings", () => {
    expect(rateFor(settings, null, "carousel")).toBeNull();
    expect(rateFor(settings, null, "story")).toBeNull();
    expect(rateFor(DEFAULT_MARKETPLACE_SETTINGS, "Food", "reel")).toBeNull();
    expect(rateFor(null, "Food", "reel")).toBeNull();
  });
});

describe("expected pay day and financial years", () => {
  it("counts days from the IST day the post went live", () => {
    // 20:00 UTC on 3 Dec is 01:30 IST on 4 Dec.
    expect(expectedPayDay("2026-12-03T20:00:00Z", 15)).toBe("2026-12-19");
    expect(expectedPayDay(new Date("2026-12-03T10:00:00Z"), 15)).toBe("2026-12-18");
    expect(expectedPayDay("2027-02-20T10:00:00Z", 10)).toBe("2027-03-02");
  });

  it("promises nothing when no payout days are set or the post has no date", () => {
    expect(expectedPayDay("2026-12-03T10:00:00Z", null)).toBeNull();
    expect(expectedPayDay(null, 15)).toBeNull();
    expect(expectedPayDay("not a date", 15)).toBeNull();
  });

  it("finds the Indian financial year (April to March)", () => {
    expect(indianFyStart("2026-04-01")).toBe("2026-04-01");
    expect(indianFyStart("2027-03-31")).toBe("2026-04-01");
    expect(indianFyStart("2026-12-14")).toBe("2026-04-01");
    expect(indianFyStart("2026-03-31")).toBe("2025-04-01");
    expect(indianFyLabel("2026-12-14")).toBe("2026-27");
    expect(indianFyLabel("2099-05-01")).toBe("2099-00");
  });
});

describe("payout amounts and hints", () => {
  it("adds GST and takes off TDS", () => {
    expect(payoutNetPaise(1_000_000, 180_000, 100_000)).toBe(1_080_000);
    expect(payoutNetPaise(500_000, 0, 0)).toBe(500_000);
  });

  it("hides all but a hint of the UPI id and account number", () => {
    expect(upiHint("Riya.S@okhdfc")).toBe("UPI ri••••@okhdfc");
    expect(upiHint("broken")).toBe("UPI ••••");
    expect(bankHint("1234 5678 9012", "hdfc0001234")).toBe("A/c ••••9012 · HDFC0001234");
  });

  it("explains what is wrong with payout details, field by field", () => {
    expect(payoutAccountProblem({ kind: "upi", vpa: "riya.s@okhdfc" })).toBeNull();
    expect(payoutAccountProblem({ kind: "upi", vpa: "riya" })?.field).toBe("vpa");
    expect(payoutAccountProblem({ kind: "upi", vpa: "" })?.field).toBe("vpa");
    const bank = { kind: "bank" as const, holderName: "Riya Sharma", accountNumber: "123456789012", ifsc: "HDFC0001234" };
    expect(payoutAccountProblem(bank)).toBeNull();
    expect(payoutAccountProblem({ ...bank, holderName: "R" })?.field).toBe("holderName");
    expect(payoutAccountProblem({ ...bank, accountNumber: "12AB" })?.field).toBe("accountNumber");
    expect(payoutAccountProblem({ ...bank, ifsc: "HDFC1234567" })?.field).toBe("ifsc"); // 5th character must be 0
    // 11 characters in the wrong shape says what the shape is; a wrong length asks for 11 characters.
    expect(payoutAccountProblem({ ...bank, ifsc: "1234HDFC567" })?.message).toMatch(/^That isn't an IFSC — it's 4 letters, then 0/);
    expect(payoutAccountProblem({ ...bank, ifsc: "HDFC00012" })?.message).toBe("Enter the 11-character IFSC, like HDFC0001234");
    expect(payoutAccountProblem({ ...bank, accountNumber: "1234-5678-9012" })).toBeNull();
  });
});

describe("validators", () => {
  it("marketplace settings: rates in paise per 1,000 views, or none", () => {
    expect(marketplaceSettingsSchema.safeParse(settings).success).toBe(true);
    expect(marketplaceSettingsSchema.safeParse({ ...settings, ratePerThousand: { reel: 50, post: null, carousel: null } }).success).toBe(false);
    expect(marketplaceSettingsSchema.safeParse({ ...settings, payoutDays: 0 }).success).toBe(false);
    expect(marketplaceSettingsSchema.safeParse({ ...settings, categoryRates: [{ category: "", reel: null, post: null, carousel: null }] }).success).toBe(false);
  });

  it("page tags: known languages only, at most four, category cleared with null", () => {
    expect(targetTagsSchema.parse({ languages: ["mr", "HI"] })).toEqual({ languages: ["hi", "mr"], category: undefined });
    expect(targetTagsSchema.parse({ languages: [], category: "" })).toEqual({ languages: [], category: null });
    expect(targetTagsSchema.parse({ languages: [], category: " Food <b>x</b> " }).category).toBe("Food x");
    expect(targetTagsSchema.safeParse({ languages: ["xx"] }).success).toBe(false);
    expect(targetTagsSchema.safeParse({ languages: ["hi", "en", "bn", "mr", "te"] }).success).toBe(false);
  });

  it("payout account: one of UPI or bank, checked like the form", () => {
    expect(payoutAccountSchema.safeParse({ kind: "upi", vpa: "riya@okaxis" }).success).toBe(true);
    const bad = payoutAccountSchema.safeParse({ kind: "bank", holderName: "Riya", accountNumber: "1", ifsc: "X" });
    expect(bad.success).toBe(false);
    if (!bad.success) expect(bad.error.issues[0].path).toEqual(["accountNumber"]);
  });

  it("record payout: posts listed once, a real day, amounts not negative, GST needs an invoice, TDS a section", () => {
    const item = "22222222-2222-4222-8222-222222222222";
    const ok = { creatorId: "11111111-1111-4111-8111-111111111111", items: [{ itemId: item }], paidOn: "2026-12-14", mode: "upi", gstPaise: 0, tdsPaise: 0, payoutAccountSeenAt: null };
    expect(recordPayoutSchema.safeParse(ok).success).toBe(true);
    expect(recordPayoutSchema.parse(ok).confirmItemIds).toEqual([]);
    expect(recordPayoutSchema.safeParse({ ...ok, items: [{ itemId: item }, { itemId: item }] }).success).toBe(false);
    expect(recordPayoutSchema.safeParse({ ...ok, items: [] }).success).toBe(false);
    expect(recordPayoutSchema.safeParse({ ...ok, items: [{ itemId: item, amountPaise: -1 }] }).success).toBe(false);
    expect(recordPayoutSchema.safeParse({ ...ok, items: [{ itemId: item, amountPaise: 0, adjustReason: "Post was removed after a day" }] }).success).toBe(true);
    expect(recordPayoutSchema.safeParse({ ...ok, tdsPaise: -1 }).success).toBe(false);
    expect(recordPayoutSchema.safeParse({ ...ok, paidOn: "14/12/2026" }).success).toBe(false);
    expect(recordPayoutSchema.safeParse({ ...ok, paidOn: "2026-02-31" }).success).toBe(false); // not a real day
    expect(recordPayoutSchema.safeParse({ ...ok, paidOn: "2025-06-01" }).success).toBe(false); // before payments began
    expect(recordPayoutSchema.safeParse({ ...ok, mode: "cash" }).success).toBe(false);
    // TDS needs its section; GST needs the creator's invoice number and date.
    expect(recordPayoutSchema.safeParse({ ...ok, tdsPaise: 5_000 }).success).toBe(false);
    expect(recordPayoutSchema.safeParse({ ...ok, tdsPaise: 5_000, tdsSection: "194C" }).success).toBe(true);
    expect(recordPayoutSchema.safeParse({ ...ok, gstPaise: 9_000 }).success).toBe(false);
    expect(recordPayoutSchema.safeParse({ ...ok, gstPaise: 9_000, invoiceRef: "RS/26/014" }).success).toBe(false);
    expect(recordPayoutSchema.safeParse({ ...ok, gstPaise: 9_000, invoiceRef: "RS/26/014", invoiceDate: "2026-12-10" }).success).toBe(true);
    expect(recordPayoutSchema.safeParse({ ...ok, payoutAccountSeenAt: "yesterday" }).success).toBe(false);
    expect(voidPayoutSchema.safeParse({ reason: "oops" }).success).toBe(false);
    expect(voidPayoutSchema.safeParse({ reason: "Paid twice by mistake" }).success).toBe(true);
  });

  it("tracking: a public web link and a plain coupon code, either may be cleared", () => {
    expect(campaignTrackingSchema.parse({ landingUrl: " https://brand.in/x ", couponCode: "RIYA10" })).toEqual({ landingUrl: "https://brand.in/x", couponCode: "RIYA10" });
    expect(campaignTrackingSchema.parse({ landingUrl: "", couponCode: null })).toEqual({ landingUrl: null, couponCode: null });
    expect(campaignTrackingSchema.safeParse({ landingUrl: "javascript:alert(1)", couponCode: null }).success).toBe(false);
    expect(campaignTrackingSchema.safeParse({ landingUrl: null, couponCode: "HAS SPACE" }).success).toBe(false);
    expect(accountCouponSchema.safeParse({ targetType: "creator_asset", targetId: "abc", couponCode: "RIYA10" }).success).toBe(true);
    expect(accountCouponSchema.safeParse({ targetType: "nonsense", targetId: "abc", couponCode: null }).success).toBe(false);
  });

  it("plan: a budget of at least ₹100, optional filters", () => {
    expect(campaignPlanSchema.parse({ budgetPaise: 5_000_000 })).toMatchObject({ budgetPaise: 5_000_000, source: "all" });
    expect(campaignPlanSchema.safeParse({ budgetPaise: 9_999 }).success).toBe(false);
    expect(campaignPlanSchema.safeParse({ budgetPaise: 5_000_000.5 }).success).toBe(false);
    expect(campaignPlanSchema.safeParse({ budgetPaise: 5_000_000, platforms: ["tiktok"] }).success).toBe(false);
    // ₹1.8 crore before GST is the most one campaign can hold with GST added.
    expect(campaignPlanSchema.safeParse({ budgetPaise: 1_800_000_000 }).success).toBe(true);
    expect(campaignPlanSchema.safeParse({ budgetPaise: 1_800_000_001 }).success).toBe(false);
  });
});
