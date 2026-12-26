"use client";
import { useEffect, useState } from "react";

/** The value, once it has stopped changing for `ms`. A search box feeds this into its SWR key,
 *  so typing "acme" is one request, not four (each keystroke used to be its own API call and
 *  its own cache entry). */
export function useDebounced<T>(value: T, ms = 300): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}
