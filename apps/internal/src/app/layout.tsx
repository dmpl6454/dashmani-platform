"use client";
import { useState, useEffect, useCallback, useMemo } from "react";
import { usePathname, useRouter } from "next/navigation";
import { WebVitalsReporter } from "@/components/web-vitals";
import { AuthContext, type InternalSession } from "@/lib/auth";
import { apiFetch } from "@/lib/api";
import { clearSwrCache } from "@/lib/swr-cache";
import { CommandPalette } from "@/components/command-palette";
import { DsSidebar } from "@/components/ds/ds-sidebar";
import { DsTopNav } from "@/components/ds/ds-topnav";
import { isDsRoute } from "@/lib/ds-routes";
import { canAccessPath, homePathFor } from "@/lib/roles";
import { BoxesLoader } from "@/components/boxes-loader";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import "./globals.css";
import { WhatsAppSupport } from "@dashmani/shared/src/support/WhatsAppSupport";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<any>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [cmdOpen, setCmdOpen] = useState(false);
  const pathname = usePathname();
  const router = useRouter();

  const publicRoutes = ["/login", "/admin-signup", "/reset-password"];
  const isPublicPage = publicRoutes.includes(pathname);
  // Full-bleed pages draw their own chrome (the /overview command centre has its
  // own dark rail and header), but stay behind the same auth guard as everything else.
  const fullBleedRoutes = ["/overview"];
  const isFullBleed = fullBleedRoutes.some((r) => pathname === r || pathname.startsWith(`${r}/`));

  useEffect(() => {
    const token = localStorage.getItem("accessToken");
    const storedUser = localStorage.getItem("user");
    if (token && storedUser) {
      try {
        setUser(JSON.parse(storedUser));
      } catch {
        localStorage.removeItem("user");
      }
    }
    // Reveal the page as soon as the stored session has been read. (Until 2026-11-10 the
    // boxes loader was held for a 2.5 s minimum on every full page load, which made every
    // staff page take ~4.3 s to show anything on a mid-range phone; removed at the owner's
    // request.)
    setIsLoading(false);
  }, []);

  // Redirect to login once loading is done and there's no authenticated user.
  // Must be in useEffect — calling router.push() during render causes a React warning
  // and can silently no-op when the token exists but the user object is missing.
  useEffect(() => {
    if (!isLoading && !user && !isPublicPage) {
      router.push("/login");
    }
  }, [isLoading, user, isPublicPage, router]);

  // The HR-only portal (an HR Manager without Admin — lib/roles.ts) serves only HR
  // pages; anything else, typed or bookmarked, goes to the HR home. Navigation only:
  // the API refuses those routes to that role regardless.
  const pathAllowed = isPublicPage || !user || canAccessPath(user, pathname);
  useEffect(() => {
    if (!isLoading && user && !pathAllowed) router.replace(homePathFor(user));
  }, [isLoading, user, pathAllowed, router]);

  /* Global Ctrl+K / Cmd+K handler — not on full-bleed routes, which render no
     CommandPalette; without this the shortcut would toggle state nothing consumes
     and swallow the browser's own Cmd+K. */
  useEffect(() => {
    if (isFullBleed) return;
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setCmdOpen(v => !v);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isFullBleed]);

  // Store a session and land on the dashboard — shared by password login and Google sign-in.
  const adoptSession = useCallback((session: InternalSession) => {
    localStorage.setItem("accessToken", session.accessToken);
    localStorage.setItem("refreshToken", session.refreshToken);
    localStorage.setItem("user", JSON.stringify(session.user));
    // Forget the previous user's cached SWR responses (bell list above all) —
    // navigation is client-side, so the cache survives a user switch. lib/swr-cache.ts.
    void clearSwrCache();
    setUser(session.user);
    router.push(homePathFor(session.user));
  }, [router]);

  const login = useCallback(async (email: string, password: string, rememberMe = false) => {
    // rememberMe stretches the refresh token 7d -> 30d server-side; the choice
    // survives rotation because it rides inside the token (see auth.service).
    const res: any = await apiFetch("/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password, rememberMe }),
    });
    adoptSession(res.data);
  }, [adoptSession]);

  const logout = useCallback(() => {
    localStorage.removeItem("accessToken");
    localStorage.removeItem("refreshToken");
    localStorage.removeItem("user");
    void clearSwrCache();
    setUser(null);
    router.push("/login");
  }, [router]);

  // One stable value: opening the ⌘K palette (cmdOpen) re-renders this layout, and a fresh
  // object here would redraw every component that reads useAuth().
  const auth = useMemo(() => ({ user, login, adoptSession, logout, isLoading }), [user, login, adoptSession, logout, isLoading]);

  if (isLoading) {
    return (
      <html lang="en" suppressHydrationWarning>
        <head>
          {/* Applies the remembered light/dark theme before first paint — see lib/theme.ts. */}
          <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          {/* The body font, fetched alongside the CSS instead of after it (self-hosted, public/fonts). */}
          <link rel="preload" href="/fonts/InstagramSans-Regular.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
          <link rel="icon" href="/favicon.png" type="image/png" sizes="64x64" />
          <link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180" />
        </head>
        <body>
          <div className={`flex items-center justify-center min-h-screen ${pathname === "/login" ? "bg-black ds-site-loader" : isDsRoute(pathname) ? "bg-ds-bg" : "bg-bg"}`}>
            <BoxesLoader />
          </div>
        </body>
      </html>
    );
  }

  if ((!user && !isPublicPage) || !pathAllowed) {
    // useEffect above handles the redirect — just show spinner while it fires. A signed-out
    // visitor is on the way to /login, so they get the login page's (website) colours.
    return (
      <html lang="en" suppressHydrationWarning>
        <head>
          {/* Applies the remembered light/dark theme before first paint — see lib/theme.ts. */}
          <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          {/* The body font, fetched alongside the CSS instead of after it (self-hosted, public/fonts). */}
          <link rel="preload" href="/fonts/InstagramSans-Regular.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
          <link rel="icon" href="/favicon.png" type="image/png" sizes="64x64" />
          <link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180" />
        </head>
        <body>
          <div className={`flex items-center justify-center min-h-screen ${!user ? "bg-black ds-site-loader" : isDsRoute(pathname) ? "bg-ds-bg" : "bg-bg"}`}>
            <BoxesLoader />
          </div>
        </body>
      </html>
    );
  }

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
          {/* Applies the remembered light/dark theme before first paint — see lib/theme.ts. */}
          <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
          {/* The body font, fetched alongside the CSS instead of after it (self-hosted, public/fonts). */}
          <link rel="preload" href="/fonts/InstagramSans-Regular.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
          <link rel="icon" href="/favicon.png" type="image/png" sizes="64x64" />
          <link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180" />
        <title>Digital Sukoon Portal</title>
      </head>
      <body className="bg-bg">
        <WebVitalsReporter />
        <AuthContext.Provider value={auth}>
          {isPublicPage ? (
            children
          ) : isFullBleed ? (
            // ⚠️ No CommandPalette here. It indexes all 28 classic-portal pages, so
            // Cmd+K inside the overview plane surfaced a light-themed overlay that
            // navigates straight out of it — the same cross-plane leak as the old
            // nav rail, from a second source. The overview has its own channel search.
            children
          ) : (
            // Premium dark shell — every authenticated route, including unknown ones (404s),
            // so no page ever renders in the old cream theme.
            // ⚠️ The content column is its own scroll container on purpose: globals.css sets
            // overflow-x:hidden on html/body, which silently disables position:sticky for
            // anything scrolling with the page (see the /overview rail note in CLAUDE.md).
            // Scrolling inside this column keeps the sidebar fixed and the top bar sticky.
            <div className="ds-root flex h-[100dvh] overflow-hidden">
              <DsSidebar />
              <div className="flex flex-col flex-1 min-w-0 mt-14 h-[calc(100dvh-3.5rem)] lg:mt-0 lg:h-[100dvh] overflow-y-auto">
                <DsTopNav onOpenSearch={() => setCmdOpen(true)} />
                {/* Bottom padding = the Help button's room (--ds-help-clear), so the last card can scroll clear of it. */}
                <main className="flex-1 px-4 sm:px-6 pb-[var(--ds-help-clear,1.5rem)] overflow-x-hidden">
                  {children}
                </main>
              </div>
              <CommandPalette open={cmdOpen} onClose={() => setCmdOpen(false)} />
            </div>
          )}
        </AuthContext.Provider>
        {/* WhatsApp support + Report a problem on every domain and subdomain (2026-12-03). */}
        <WhatsAppSupport site="the staff portal" />
      </body>
    </html>
  );
}
