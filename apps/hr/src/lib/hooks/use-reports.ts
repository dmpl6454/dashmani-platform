import useSWR from "swr";
import { apiFetch } from "@/lib/api";

export function useTodayReport() {
  return useSWR("/hr/reports/today", (path) => apiFetch<any>(path), {
    // Was every 60 s: the whole report, with every link, re-sent each minute to every open
    // tab. A submit calls mutate() and SWR re-reads on focus, so the timer only covers a
    // screen left open while the report is filed from another device.
    refreshInterval: 300_000,
  });
}

export function useMyReports(startDate?: string, endDate?: string) {
  let path = "/hr/reports";
  const params = new URLSearchParams();
  if (startDate) params.set("startDate", startDate);
  if (endDate) params.set("endDate", endDate);
  const query = params.toString();
  if (query) path += `?${query}`;
  return useSWR(path, (p) => apiFetch<any>(p));
}

export function useMyLinkInsights(days = 30) {
  return useSWR(
    `/hr/reports/my-link-insights?days=${days}`,
    (path) => apiFetch<any>(path),
    { revalidateOnFocus: false, dedupingInterval: 300_000 }
  );
}
