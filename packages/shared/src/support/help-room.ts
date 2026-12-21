"use client";
import { useEffect, useLayoutEffect, useState, type RefObject } from "react";

// A dropdown that has to stay inside a sticky or animated header (its own stacking layer, under the
// floating Help button at z-index 45 — WhatsAppSupport.tsx) keeps clear of the button by height
// instead. This measures the room: the max-height for the panel's scroll area (the element marked
// data-help-room) so that its last row ends 8 px above the button.
//  • null while closed, or when the panel and the button are side by side (nothing to avoid).
//  • never below 160 px: on a very short screen (a phone held sideways) a usable list partly under
//    the button beats an empty one.
// Measured before the panel is first painted (no frame at the full height), on resize and on scroll
// (the panel can move with the page); pass whatever moves the panel or swaps its content (a detail
// view) as `key`. Import by path, like WhatsAppSupport.

const ROOM_FLOOR = 160;
const ROOM_GAP = 8;

// A layout effect runs before paint; on the server it would only warn.
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function useRoomAboveHelp(panelRef: RefObject<HTMLElement | null>, open: boolean, key?: unknown): number | null {
  const [room, setRoom] = useState<number | null>(null);
  useIsoLayoutEffect(() => {
    if (!open) {
      setRoom(null);
      return;
    }
    const measure = () => {
      const panel = panelRef.current;
      const fab = document.querySelector(".ds-wa-fab");
      const list = panel?.querySelector("[data-help-room]");
      if (!panel || !fab || !list) return setRoom(null);
      const p = panel.getBoundingClientRect();
      const f = fab.getBoundingClientRect();
      if (p.right <= f.left || p.left >= f.right) return setRoom(null);
      setRoom(Math.max(ROOM_FLOOR, Math.floor(f.top - ROOM_GAP - list.getBoundingClientRect().top)));
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [panelRef, open, key]);
  return room;
}
