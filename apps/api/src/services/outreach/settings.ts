// Outreach — settings (sender, approved claims, tone, who approves, email rules, templates), one
// JSON document under system_settings "sales.outreach". Read on every action; one PK lookup.
import { prisma } from "@dashmani/db";
import { outreach as O, outreachValidators as V } from "@dashmani/shared";
import { hasPermission } from "../../middleware/rbac";
import { outreachConfig } from "./config";

export const OUTREACH_SETTINGS_KEY = "sales.outreach";

const defaults = (): O.OutreachSettings => JSON.parse(JSON.stringify(O.DEFAULT_OUTREACH_SETTINGS)) as O.OutreachSettings;

/**
 * Stored settings, or the defaults. A document that no longer validates as a whole (a variable was
 * renamed, a limit tightened) is SALVAGED field by field rather than dropped: losing an admin's
 * sender and templates silently would send the next message under the wrong name.
 */
export async function getOutreachSettings(db: Pick<typeof prisma, "systemSetting"> = prisma): Promise<O.OutreachSettings> {
  const row = await db.systemSetting.findUnique({ where: { key: OUTREACH_SETTINGS_KEY } });
  if (!row) return defaults();
  let raw: unknown;
  try {
    raw = JSON.parse(row.value);
  } catch {
    return defaults();
  }
  const whole = V.outreachSettingsSchema.safeParse(raw);
  if (whole.success) return whole.data as O.OutreachSettings;
  const base = defaults();
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Record<string, unknown>;
  const templates = Array.isArray(r.templates)
    ? r.templates.map((t) => V.outreachTemplateSchema.safeParse(t)).filter((p) => p.success).map((p) => (p as { data: O.OutreachTemplate }).data)
    : base.templates;
  const candidate = { ...base, ...r, email: { ...base.email, ...(typeof r.email === "object" && r.email ? r.email : {}) }, watch: { ...base.watch, ...(typeof r.watch === "object" && r.watch ? r.watch : {}) }, templates };
  const again = V.outreachSettingsSchema.safeParse(candidate);
  return again.success ? (again.data as O.OutreachSettings) : { ...base, templates: templates.length ? templates : base.templates };
}

export async function saveOutreachSettings(input: V.OutreachSettingsInput, actorId: string): Promise<O.OutreachSettings> {
  const value = JSON.stringify(input);
  await prisma.$transaction([
    prisma.systemSetting.upsert({ where: { key: OUTREACH_SETTINGS_KEY }, create: { key: OUTREACH_SETTINGS_KEY, value }, update: { value } }),
    prisma.outreachEvent.create({ data: { actorId, action: "settings_saved", note: `${input.templates.length} template(s); sender ${input.senderName}` } }),
  ]);
  return input as O.OutreachSettings;
}

/** Who may approve a message for sending (the setting decides; admins always may). */
export async function canApprove(userId: string, settings: O.OutreachSettings): Promise<boolean> {
  if (await hasPermission(userId, "sales", "approve")) return true;
  return settings.approver === "sales" && (await hasPermission(userId, "sales", "manage"));
}

export async function capabilitiesFor(userId: string, settings: O.OutreachSettings): Promise<O.OutreachCapabilities> {
  const [canManage, canAdmin, igAssets] = await Promise.all([
    hasPermission(userId, "sales", "manage"),
    hasPermission(userId, "sales", "approve"),
    prisma.metaAsset.count({ where: { kind: "INSTAGRAM_ACCOUNT", disconnectedAt: null, connection: { revokedAt: null } } }),
  ]);
  return {
    canManage,
    canAdmin,
    canApprove: canAdmin || (settings.approver === "sales" && canManage),
    emailConfigured: outreachConfig.emailConfigured(),
    emailFrom: outreachConfig.emailConfigured() ? outreachConfig.fromAddress() : null,
    discoveryEnabled: outreachConfig.discoveryEnabled(),
    siteScanEnabled: outreachConfig.discoveryEnabled() && outreachConfig.siteScanEnabled(),
    metaConnected: igAssets > 0,
    brandedContentEnabled: outreachConfig.brandedContentEnabled(),
    aiConfigured: outreachConfig.aiConfigured(),
  };
}
