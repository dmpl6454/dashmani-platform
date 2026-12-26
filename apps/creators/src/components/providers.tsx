"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { AuthContext } from "@/lib/auth";
import { apiFetch, clearSession, isPrivatePath, PENDING_CONNECT_KEY, storeSession, TOKEN_KEYS } from "@/lib/api";
import { safeNext } from "@/lib/safe-next";
import { clearSwrCache } from "@/lib/swr-cache";
import type { CreatorMe, CreatorSession } from "@/lib/types";
import { AppShell } from "./app-shell";

// Client-side auth guard. The app is a static export, so there is no server to check a session:
// the signed-in pages (PRIVATE_ROUTES in lib/api.ts, and anything under them)
// render a placeholder until we have read localStorage, and a visitor without a session is sent
// to /login?next=<where they were going>. Every other path — the public pages and unknown URLs,
// so the 404 page can show — renders as is. The API is the real gate — every signed-in request
// carries the creator's access token and 401s without it.
//
// /connect can open with a URL fragment after Facebook (`#state=…&code=…`); `next` carries only
// the path and query, so a signed-out visitor's fragment is dropped on the way to /login.

const normalise = (p: string | null) => (p && p.length > 1 ? p.replace(/\/+$/, "") : p || "/");

function readStoredCreator(): CreatorMe | null {
  try {
    if (!localStorage.getItem(TOKEN_KEYS.access)) return null;
    const raw = localStorage.getItem(TOKEN_KEYS.user);
    return raw ? (JSON.parse(raw) as CreatorMe) : null;
  } catch {
    return null; // storage blocked or a malformed stored user: treat as signed out
  }
}

export function Providers({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = normalise(usePathname());
  const isPublic = !isPrivatePath(pathname);
  const [creator, setCreator] = useState<CreatorMe | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    const stored = readStoredCreator();
    setCreator(stored);
    if (!stored && !isPublic) {
      // Back from Facebook but signed out: keep the result for /connect to finish after sign-in
      // (it is never put in ?next=, so it stays out of the URL and any server log).
      const hash = window.location.hash.replace(/^#/, "");
      if (pathname === "/connect" && /(^|&)state=/.test(hash) && /(^|&)code=/.test(hash)) {
        try {
          sessionStorage.setItem(PENDING_CONNECT_KEY, hash);
        } catch {
          // storage blocked: the creator simply starts the connection again
        }
      }
      const here = pathname + window.location.search;
      router.replace(`/login?next=${encodeURIComponent(here)}`);
    }
    setIsLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  const adoptSession = useCallback((session: CreatorSession) => {
    // A new session must never read the previous creator's cached answers (shared browsers).
    void clearSwrCache();
    storeSession(session);
    setCreator(session.creator);
    // replace, not push: Back from the dashboard must not land on the sign-in form again.
    router.replace(safeNext() ?? "/dashboard");
  }, [router]);

  const login = useCallback(async (email: string, password: string) => {
    const res = await apiFetch<CreatorSession>("/creator/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    adoptSession(res.data);
  }, [adoptSession]);

  const updateCreator = useCallback((next: CreatorMe) => {
    setCreator(next);
    try { localStorage.setItem(TOKEN_KEYS.user, JSON.stringify(next)); } catch { /* storage blocked */ }
  }, []);

  const logout = useCallback(() => {
    let refreshToken: string | null = null;
    try { refreshToken = localStorage.getItem(TOKEN_KEYS.refresh); } catch { /* storage blocked */ }
    if (refreshToken) {
      apiFetch("/creator/auth/logout", { method: "POST", body: JSON.stringify({ refreshToken }) }).catch(() => {});
    }
    clearSession();
    void clearSwrCache();
    setCreator(null);
    router.push("/login");
  }, [router]);

  // Stable while the creator is unchanged: this provider re-renders on every page change.
  const auth = useMemo(
    () => ({ creator, login, adoptSession, updateCreator, logout, isLoading }),
    [creator, login, adoptSession, updateCreator, logout, isLoading],
  );

  let content: React.ReactNode;
  if (isPublic) content = children;
  else if (isLoading || !creator) content = <GuardPlaceholder />;
  else content = <AppShell>{children}</AppShell>;

  return (
    <AuthContext.Provider value={auth}>
      {content}
    </AuthContext.Provider>
  );
}

function GuardPlaceholder() {
  return (
    <main className="min-h-screen grid place-items-center px-4">
      <div className="flex items-center gap-3 text-ink-3 text-sm" role="status">
        <span className="spinner" aria-hidden /> Opening your creator account…
      </div>
    </main>
  );
}
