const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000/v1";
/** Base URL without /v1 — used for static file URLs like /uploads/ */
export const API_BASE = API_URL.replace(/\/v1\/?$/, "");


/**
 * Reads the API's JSON envelope. While the API restarts (a deploy), nginx answers with an
 * HTML 502 page; `res.json()` then threw "Unexpected token '<'…" and that text was shown to
 * people wherever a page prints the error. Say what is actually happening instead.
 */
async function readEnvelope(res: Response): Promise<any> {
  try {
    return await res.json();
  } catch {
    throw new Error(
      res.status >= 500
        ? "The server is restarting. Try again in a moment."
        : `Unexpected response from the server (${res.status}). Try again.`,
    );
  }
}

function clearAuthAndRedirect() {
  if (typeof window === "undefined") return;
  localStorage.removeItem("accessToken");
  localStorage.removeItem("refreshToken");
  localStorage.removeItem("user");
  window.location.href = "/login";
}

export async function apiFetch<T>(path: string, options: RequestInit = {}, _retried = false): Promise<T> {
  const token = typeof window !== "undefined" ? localStorage.getItem("accessToken") : null;

  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });

  const data = await readEnvelope(res);

  if (!data.success) {
    // A wrong password (sign-in, or the current password on change-password) is a 401 too, but it
    // says nothing about the session: refreshing can't fix it, and redirecting reloaded /login and
    // wiped the form, so a typo showed no "Invalid email or password" at all. Show the message.
    const wrongPassword = data.error?.code === "INVALID_CREDENTIALS";
    if (res.status === 401 && typeof window !== "undefined" && !_retried && !wrongPassword) {
      const refreshed = await tryRefresh();
      if (refreshed) {
        return apiFetch(path, options, true);
      }
      clearAuthAndRedirect();
      throw new Error("Session expired");
    }
    throw new Error(data.error?.message || "API error");
  }

  return data;
}

export async function apiUpload<T>(path: string, formData: FormData, _retried = false): Promise<T> {
  const token = typeof window !== "undefined" ? localStorage.getItem("accessToken") : null;

  const res = await fetch(`${API_URL}${path}`, {
    method: "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: formData,
  });

  const data = await readEnvelope(res);

  if (!data.success) {
    if (res.status === 401 && typeof window !== "undefined" && !_retried) {
      const refreshed = await tryRefresh();
      if (refreshed) {
        return apiUpload(path, formData, true);
      }
      clearAuthAndRedirect();
      throw new Error("Session expired");
    }
    throw new Error(data.error?.message || "Upload failed");
  }

  return data;
}

/**
 * POSTs to an endpoint that answers with server-sent events (`data: {...}` lines) and calls
 * `onEvent` for each one as it arrives. Errors before the stream starts come back as the usual
 * JSON envelope and are thrown; a 401 refreshes the session once, like apiFetch.
 */
export async function apiStream(
  path: string,
  body: unknown,
  onEvent: (event: any) => void,
  signal?: AbortSignal,
  _retried = false,
): Promise<void> {
  const token = typeof window !== "undefined" ? localStorage.getItem("accessToken") : null;
  const res = await fetch(`${API_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal,
  });
  const type = res.headers.get("Content-Type") || "";
  if (!res.ok || !type.includes("text/event-stream") || !res.body) {
    if (res.status === 401 && typeof window !== "undefined" && !_retried) {
      if (await tryRefresh()) return apiStream(path, body, onEvent, signal, true);
      clearAuthAndRedirect();
      throw new Error("Session expired");
    }
    let message = "Request failed";
    try { message = (await res.json())?.error?.message || message; } catch { /* not JSON */ }
    throw new Error(message);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buf.indexOf("\n\n")) !== -1) {
      const chunk = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      for (const line of chunk.split("\n")) {
        if (!line.startsWith("data:")) continue;
        try { onEvent(JSON.parse(line.slice(5).trim())); } catch { /* ignore a malformed line */ }
      }
    }
  }
}

/**
 * Fetches a binary file download (e.g. an .xlsx export). On success returns the
 * Blob plus the server-suggested filename (parsed from Content-Disposition).
 * On 401 it retries once after a token refresh, mirroring apiFetch. On any
 * error the API returns the normal JSON envelope, which we surface as an Error.
 */
export async function apiFetchBlob(
  path: string,
  _retried = false,
): Promise<{ blob: Blob; filename: string | null }> {
  const token = typeof window !== "undefined" ? localStorage.getItem("accessToken") : null;

  const res = await fetch(`${API_URL}${path}`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!res.ok) {
    if (res.status === 401 && typeof window !== "undefined" && !_retried) {
      const refreshed = await tryRefresh();
      if (refreshed) {
        return apiFetchBlob(path, true);
      }
      clearAuthAndRedirect();
      throw new Error("Session expired");
    }
    // Error responses are JSON envelopes; try to extract the message.
    let message = "Download failed";
    try {
      const data = await res.json();
      message = data?.error?.message || message;
    } catch { /* not JSON */ }
    throw new Error(message);
  }

  // Parse filename from: Content-Disposition: attachment; filename="x.xlsx"
  const cd = res.headers.get("Content-Disposition") || "";
  const match = cd.match(/filename="?([^"]+)"?/i);
  const filename = match ? match[1] : null;

  const blob = await res.blob();
  return { blob, filename };
}

/** Triggers a browser download of a Blob with the given filename. */
export function downloadBlob(blob: Blob, filename: string) {
  if (typeof window === "undefined") return;
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(url);
}

/**
 * Single-flight, cross-tab-safe token refresh.
 *
 * ⚠️ WHY THIS SHAPE. The refresh token is SINGLE-USE (the API rotates it and a
 * second consume gets a clean 401), and a page that loads with an expired 4h
 * access token fires many requests at once — every one 401s simultaneously.
 * Two historic bugs lived here, both ending in "I was signed out when I came
 * back to the portal":
 *
 *   1. `if (isRefreshing) return false` — the callers that LOST the in-module
 *      race were told the refresh failed and wiped localStorage, destroying the
 *      tokens the winner had just stored. Being signed out was CAUSED by the
 *      refresh succeeding in parallel.
 *   2. No gate at all (the HR/client variant) — N parallel refresh calls each
 *      consumed the same single-use token; the N-1 losers got 401 and logged
 *      the user out.
 *
 * The fix: every concurrent caller AWAITS THE SAME PROMISE and shares its
 * result. Across TABS (module state is per-tab) the Web Locks API serialises
 * refreshes, and after acquiring the lock we first re-check whether another
 * tab already rotated the tokens — if so we simply use them instead of
 * consuming the fresh token a second time. navigator.locks is supported by
 * every current browser; where absent we degrade to per-tab single-flight,
 * which is exactly the pre-existing best case.
 */
let refreshInFlight: Promise<boolean> | null = null;

function tryRefresh(): Promise<boolean> {
  if (!refreshInFlight) {
    refreshInFlight = doRefresh().finally(() => { refreshInFlight = null; });
  }
  return refreshInFlight;
}

async function doRefresh(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  const staleAccess = localStorage.getItem("accessToken");
  const run = async (): Promise<boolean> => {
    // Another tab may have refreshed while we waited on the lock — its new
    // tokens are already in localStorage. Use them rather than consuming the
    // rotated (already-spent) refresh token and logging everyone out.
    if (localStorage.getItem("accessToken") !== staleAccess) return true;
    const refreshToken = localStorage.getItem("refreshToken");
    if (!refreshToken) return false;
    try {
      const res = await fetch(`${API_URL}/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken }),
      });
      // Guard the parse — a 502 HTML page is not JSON, and an unguarded
      // res.json() here is the documented "Load failed" crash class.
      let data: { success?: boolean; data?: { accessToken: string; refreshToken: string } };
      try { data = await res.json(); } catch { return false; }
      if (data?.success && data.data) {
        localStorage.setItem("accessToken", data.data.accessToken);
        localStorage.setItem("refreshToken", data.data.refreshToken);
        return true;
      }
    } catch { /* refresh failed */ }
    return false;
  };
  try {
    const locks = (navigator as unknown as { locks?: { request: (name: string, cb: () => Promise<boolean>) => Promise<boolean> } }).locks;
    if (locks?.request) return await locks.request("dashmani-token-refresh", run);
  } catch { /* Web Locks unavailable — per-tab single flight still applies */ }
  return run();
}
