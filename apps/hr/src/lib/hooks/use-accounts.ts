import useSWR from "swr";
import { apiFetch } from "@/lib/api";

export function useAssignedAccounts() {
  // Assignments change a few times a month, but this was refetched on every mount and every
  // return to the tab (the third-busiest API path: ~800 requests a day for ~120 people).
  // Five minutes of reuse; a reload or a new sign-in still reads it fresh.
  return useSWR("/hr/accounts", (path) => apiFetch<any>(path), {
    revalidateOnFocus: false,
    dedupingInterval: 300_000,
  });
}

export function useAccountGrowth(days?: number) {
  const path = days ? `/hr/growth?days=${days}` : "/hr/growth";
  return useSWR(path, (p) => apiFetch<any>(p));
}

export function useAccountGrowthDetail(accountId: string | null, days?: number) {
  const path = accountId
    ? days
      ? `/hr/growth/${accountId}?days=${days}`
      : `/hr/growth/${accountId}`
    : null;
  return useSWR(path, (p) => apiFetch<any>(p));
}
