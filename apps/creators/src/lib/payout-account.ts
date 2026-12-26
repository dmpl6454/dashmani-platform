"use client";
import useSWR from "swr";
import { fetcher } from "./api";
import { useAuth } from "./auth";
import type { PayoutAccountView } from "./types";

// Where we pay the signed-in creator: GET /v1/creator/me/payout-account → a masked hint, or null
// when nothing is on file. `data === undefined` means not loaded (or the read failed) — only a
// loaded answer may say "nothing on file".
//
// The SWR key carries the creator's id. There is no SWR cache clear on sign-out (no SWRConfig in
// this app), so a key shared by every account would show the next person who signs in on the same
// browser the previous creator's details until the first request returns.

export const PAYOUT_ACCOUNT_PATH = "/creator/me/payout-account";

export type PayoutAccountKey = readonly [typeof PAYOUT_ACCOUNT_PATH, string];

export function usePayoutAccount() {
  const { creator } = useAuth();
  const key: PayoutAccountKey | null = creator ? [PAYOUT_ACCOUNT_PATH, creator.id] : null;
  return useSWR<PayoutAccountView | null>(key, ([path]: PayoutAccountKey) => fetcher<PayoutAccountView | null>(path), {
    revalidateOnFocus: false,
  });
}
