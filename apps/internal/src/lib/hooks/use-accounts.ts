import useSWR from "swr";
import { apiFetch } from "@/lib/api";

export function useAccounts(params?: { platformId?: string; status?: string; search?: string }) {
  const query = new URLSearchParams();
  if (params?.platformId) query.set("platformId", params.platformId);
  if (params?.status) query.set("status", params.status);
  if (params?.search) query.set("search", params.search);
  // Backend caps `limit` at 500 per page (apps/api/src/utils/pagination.ts). Prod passed
  // 500 accounts on 2026-12-09 (522), and the page silently lost the oldest 22 — they
  // could not be found or assigned. So follow the cursor until the server says there is
  // no more, and hand back one combined list.
  query.set("limit", "500");

  return useSWR(`/accounts?${query.toString()}`, fetchAllAccounts);
}

const MAX_ACCOUNT_PAGES = 20; // 10,000 accounts; a safety stop, never expected to be reached

async function fetchAllAccounts(url: string) {
  const all: any[] = [];
  let cursor: string | undefined;
  let hasMore = false;
  for (let page = 0; page < MAX_ACCOUNT_PAGES; page++) {
    const res: any = await apiFetch(cursor ? `${url}&cursor=${encodeURIComponent(cursor)}` : url);
    all.push(...(res?.data ?? []));
    hasMore = res?.meta?.has_more === true;
    cursor = res?.meta?.cursor;
    if (!hasMore || !cursor) break;
  }
  return { success: true, data: all, meta: { has_more: hasMore && !!cursor } };
}

export function useAccount(id: string) {
  return useSWR(id ? `/accounts/${id}` : null, (url) => apiFetch(url));
}

export function usePlatforms() {
  return useSWR("/platforms", (url) => apiFetch(url));
}

export function useWorkload() {
  return useSWR("/workload", (url) => apiFetch(url));
}

export function useAccountLinkStats(id?: string, startDate?: string, endDate?: string) {
  const params = new URLSearchParams();
  if (startDate) params.set("startDate", startDate);
  if (endDate) params.set("endDate", endDate);
  const query = params.toString() ? `?${params.toString()}` : "";
  return useSWR(
    id ? `/accounts/${id}/link-stats${query}` : null,
    (url) => apiFetch(url),
    { revalidateOnFocus: false, dedupingInterval: 120_000 },
  );
}
