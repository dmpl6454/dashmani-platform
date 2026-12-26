import { prisma } from "@dashmani/db";
import { DEFAULT_MARKETPLACE_SETTINGS, type MarketplaceSettings } from "@dashmani/shared/src/campaign/marketplace";
import { categoryKey } from "@dashmani/shared/src/campaign/categories";
import { marketplaceSettingsSchema, type MarketplaceSettingsInput } from "@dashmani/shared/src/validators/marketplace";
import { AppError } from "../../middleware/error-handler";
import { createSingleFlightMemo } from "../../utils/single-flight-memo";
import { invalidateCatalogueCache } from "./rate-card.service";

// Creator marketplace settings (2026-12-14), one JSON document in system_settings:
//  • the standard creator price per 1,000 typical views, per kind of post (reel / post / carousel),
//    with optional rates for a category on top. A creator's SUGGESTED price for a post is the
//    page's typical views of that kind × this rate ÷ 1,000 (creator-pricing getOwnPrices). Only
//    the creator and staff ever see a suggestion — never a brand: it would reveal our rate;
//  • how many days after a post goes live we aim to pay the creator (null = no date shown).
//
// ⚠️ system_settings is NOT truncated between tests: test files clear SETTINGS_KEY themselves.

export const SETTINGS_KEY = "marketplace.settings";

const memo = createSingleFlightMemo({ ttlMs: 60_000, maxEntries: 2 });

const defaults = (): MarketplaceSettings => JSON.parse(JSON.stringify(DEFAULT_MARKETPLACE_SETTINGS)) as MarketplaceSettings;

/**
 * The saved settings, or the defaults (every rate null, no payout days) when none are saved or
 * the stored JSON no longer reads as valid settings (a warning is logged; the next save fixes it).
 * A database error is NOT swallowed here: the staff settings screen must never show the defaults
 * for a failed read — saving that screen would wipe the real rates. Read-only callers that can
 * live without settings (the creator Prices page) catch it themselves.
 */
export async function getMarketplaceSettings(): Promise<MarketplaceSettings> {
  return memo.memo("settings", async () => {
    const row = await prisma.systemSetting.findUnique({ where: { key: SETTINGS_KEY } });
    if (!row) return defaults();
    let raw: unknown;
    try {
      raw = JSON.parse(row.value);
    } catch {
      console.warn(`[marketplace-settings] ${SETTINGS_KEY} is not valid JSON; using the defaults until staff save the settings again`);
      return defaults();
    }
    const parsed = marketplaceSettingsSchema.safeParse(raw);
    if (!parsed.success) {
      console.warn(`[marketplace-settings] ${SETTINGS_KEY} no longer matches the settings shape; using the defaults until staff save the settings again`);
      return defaults();
    }
    return parsed.data as MarketplaceSettings;
  });
}

/** Staff save the settings (the route validates; validated again here so no caller can skip it). */
export async function saveMarketplaceSettings(input: MarketplaceSettingsInput, staffId: string): Promise<MarketplaceSettings> {
  const parsed = marketplaceSettingsSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      "Invalid request data",
      parsed.error.errors.map((e) => ({ field: e.path.join("."), message: e.message })),
    );
  }
  const settings = parsed.data as MarketplaceSettings;
  // One rate per category: "Food" and " food " are the same category (matched like the picker tabs).
  const seen = new Map<string, number>();
  settings.categoryRates.forEach((c, i) => {
    const key = categoryKey(c.category);
    if (!key) {
      throw new AppError(400, "VALIDATION_ERROR", "Invalid request data", [{ field: `categoryRates.${i}.category`, message: "Name the category" }]);
    }
    if (seen.has(key)) {
      throw new AppError(400, "DUPLICATE_CATEGORY", `${c.category} is listed twice.`, [{ field: `categoryRates.${i}.category`, message: "This category is already listed" }]);
    }
    seen.set(key, i);
  });
  const value = JSON.stringify(settings);
  await prisma.systemSetting.upsert({ where: { key: SETTINGS_KEY }, create: { key: SETTINGS_KEY, value }, update: { value } });
  memo.clear();
  console.info(`[marketplace-settings] saved by staff ${staffId}`);
  // The catalogue never shows a rate, but it is rebuilt at once so nothing derived lags a save.
  invalidateCatalogueCache();
  return settings;
}

/** Tests only: forget the memoised settings. */
export function invalidateMarketplaceSettingsCache(): void {
  memo.clear();
}
