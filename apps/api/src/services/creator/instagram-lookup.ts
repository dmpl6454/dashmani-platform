import { prisma } from "@dashmani/db";
import { decryptToken } from "../../utils/token-crypto";
import { oauthGraphFetch, type OauthGraphResult } from "../meta-oauth/oauth-graph";
import { lookupPublicInstagramProfile, type IgPublicProfile } from "../social-insights/meta-followers";

// Instagram profile lookup for creator "add by link" (2026-12-04).
//
// The first try is the System User token (lookupPublicInstagramProfile). When that path is
// unavailable (the token was invalidated — Meta 190/460 on 2026-12-03 — or rate-limited), the
// lookup falls back to a staff Facebook login (Account Growth → Connect): its user token can run
// the same business_discovery query from any Instagram account that connection manages. Without
// this fallback every creator saw "We couldn't reach Instagram just now" while the System User
// token was dead.
//
// ⚠️ Read-only: one business_discovery GET per try, never a write, never a creator's token.
// At most MAX_FALLBACK_TRIES (connection, IG node) pairs per lookup.

const MAX_FALLBACK_TRIES = 3;
const TIMEOUT_MS = 10_000;

type BusinessDiscovery = {
  business_discovery?: { id?: string; username?: string; name?: string; biography?: string; followers_count?: number; profile_picture_url?: string };
};

type OauthFetch = (path: string, params: Record<string, string>, token: string) => Promise<OauthGraphResult<BusinessDiscovery>>;

const defaultOauthFetch: OauthFetch = (path, params, token) =>
  oauthGraphFetch<BusinessDiscovery>(path, params, token, { timeoutMs: TIMEOUT_MS, label: "creator-ig-lookup" });

let oauthFetchImpl: OauthFetch = defaultOauthFetch;
/** Tests swap the staff-connection fetch so they need no network. */
export function __setInstagramLookupFetchForTesting(fn: OauthFetch | null): void {
  oauthFetchImpl = fn ?? defaultOauthFetch;
}

async function viaStaffConnection(username: string): Promise<IgPublicProfile> {
  const nodes = await prisma.metaAsset.findMany({
    where: {
      kind: "INSTAGRAM_ACCOUNT",
      disconnectedAt: null,
      connection: { revokedAt: null, userTokenEnc: { not: null }, status: { notIn: ["REVOKED", "NEEDS_REAUTH"] } },
    },
    select: { metaId: true, connectionId: true, connection: { select: { userTokenEnc: true } } },
    orderBy: { updatedAt: "desc" },
    take: 50,
  });
  // One node per connection: a second node of a connection whose token failed would fail too.
  const seen = new Set<string>();
  const tries = nodes.filter((n) => (seen.has(n.connectionId) ? false : (seen.add(n.connectionId), true))).slice(0, MAX_FALLBACK_TRIES);

  const fields = `business_discovery.username(${username}){id,username,name,biography,followers_count,profile_picture_url}`;
  for (const n of tries) {
    let token: string;
    try {
      token = decryptToken(n.connection!.userTokenEnc!);
    } catch {
      continue;
    }
    const res = await oauthFetchImpl(n.metaId, { fields }, token);
    // Our side failing (token, rate limit, Meta down, timeout): try the next connection.
    if (res.authInvalid || res.rateLimited || !res.status || res.status >= 500) continue;
    if (!res.ok) return { status: "not_found" }; // 400 code 110: no such professional account
    const d = res.data?.business_discovery;
    if (!d?.id) return { status: "not_found" };
    return {
      status: "ok",
      id: String(d.id),
      username: d.username ?? username,
      name: d.name ?? null,
      biography: d.biography ?? "",
      followers: typeof d.followers_count === "number" ? d.followers_count : null,
      pictureUrl: d.profile_picture_url ?? null,
    };
  }
  return { status: "unavailable" };
}

/** One Instagram professional account's public profile: System User token first, then a staff
 *  Facebook login. `unavailable` only when every path failed on our side. Never throws. */
export async function lookupInstagramProfile(handle: string): Promise<IgPublicProfile> {
  const first = await lookupPublicInstagramProfile(handle);
  if (first.status !== "unavailable") return first;
  const username = handle.trim().replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(username)) return { status: "not_found" };
  try {
    return await viaStaffConnection(username);
  } catch (e) {
    console.warn("[creator-ig-lookup] staff-connection fallback failed:", e instanceof Error ? e.message : e);
    return { status: "unavailable" };
  }
}
