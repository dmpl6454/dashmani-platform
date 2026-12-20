"use client";
import type { ReactNode } from "react";
import { PortalRail } from "./portal-rail";
import { ToastStack } from "./portal-shared";
import { CommandPalette } from "./command-palette";
import { ChannelFx } from "./channel-fx";

export function PortalShell({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen flex bg-bg text-ink">
      <PortalRail />
      {/* `relative` so the channel-surf film (scanlines + static) covers only the screen, not the rail. */}
      {/* The document scrolls here; the bottom padding is the Help button's room (--ds-help-clear),
          so the last post, row or button on any page can scroll clear of it. */}
      <main className="screen relative flex-1 min-w-0 flex flex-col pt-14 lg:pt-0 pb-[var(--ds-help-clear,0px)]">
        {children}
        <ChannelFx />
      </main>
      <ToastStack />
      <CommandPalette />
    </div>
  );
}
