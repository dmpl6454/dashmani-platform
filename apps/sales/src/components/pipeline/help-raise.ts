"use client";
/**
 * The floating Help button (packages/shared WhatsAppSupport) sits at the bottom-right corner of
 * the screen. A composer whose column ends at the right edge (marked data-pl-edge-composer: the
 * desktop Replies panel; a sales chat with no side panel) would have its Send button, its file
 * chips and its taller drafts under it. Such a composer keeps the button 8 px above its top edge:
 * it publishes that height as --ds-wa-bottom on <html> whenever the composer moves, and takes it
 * back when it unmounts or leaves the edge. pipeline.css gives that column's conversation 76 px of
 * room at its end (the button's 52 px + 8 + 16), so the newest message scrolls clear of it.
 * (A port: the HR and sales copies of this file are the same.)
 */
import { useEffect, type RefObject } from "react";

const MARK = "[data-pl-edge-composer]";
const raises = new Map<symbol, number>();

function apply() {
  const root = document.documentElement;
  if (raises.size === 0) root.style.removeProperty("--ds-wa-bottom");
  else root.style.setProperty("--ds-wa-bottom", `${Math.max(...raises.values())}px`);
}

export function useHelpAboveEdgeComposer(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const key = Symbol("composer");
    const watched = new Set<Element>();
    // Boxes found during a measurement are observed in the next frame, never inside the observer's
    // own callback: a new box no deeper than the one just reported would make the browser report
    // "ResizeObserver loop completed with undelivered notifications".
    const pending = new Set<Element>();
    let watchFrame = 0;
    const watch = (box: Element) => {
      if (watched.has(box) || pending.has(box)) return;
      pending.add(box);
      if (!watchFrame) watchFrame = requestAnimationFrame(() => {
        watchFrame = 0;
        for (const b of pending) if (b.isConnected && !watched.has(b)) { watched.add(b); ro.observe(b); }
        pending.clear();
      });
    };
    const measure = () => {
      // Boxes that are gone (a join bar after joining) are let go.
      for (const b of watched) if (!b.isConnected) { ro.unobserve(b); watched.delete(b); }
      const column = el.isConnected ? el.closest(MARK) : null;
      if (column) {
        raises.set(key, Math.max(0, Math.round(window.innerHeight - el.getBoundingClientRect().top + 8)));
        // The composer also moves without changing size: when its column's height changes (the
        // window or the visual viewport, applied to the frame one frame later through --pl-vh)
        // and when something above or below it in the column comes or goes (the sales chat's join
        // bar). Each of those resizes the column or a box between the composer and the column, or
        // one of their siblings — watch all of them (not the floating ones, which move nothing).
        for (let box: Element | null = el; box; box = box === column ? null : box.parentElement) {
          if (box === column || !box.parentElement) watch(box);
          else for (const sibling of Array.from(box.parentElement.children)) {
            const pos = getComputedStyle(sibling).position;
            if (pos !== "absolute" && pos !== "fixed") watch(sibling);
          }
        }
      } else {
        raises.delete(key);
      }
      apply();
    };
    // Its own size changes as the draft grows and with its column's width (a side panel opening
    // or closing, which is also when the column's mark changes).
    const ro = new ResizeObserver(measure);
    watched.add(el);
    ro.observe(el);
    // A window change that moves nothing in the column still moves the bottom edge; measure once
    // the frame has caught up (the observer covers the column itself).
    let frame = 0;
    const later = () => {
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    const vv = window.visualViewport;
    window.addEventListener("resize", later);
    vv?.addEventListener("resize", later);
    measure();
    return () => {
      ro.disconnect();
      if (frame) cancelAnimationFrame(frame);
      if (watchFrame) cancelAnimationFrame(watchFrame);
      window.removeEventListener("resize", later);
      vv?.removeEventListener("resize", later);
      raises.delete(key);
      apply();
    };
  }, [ref]);
}
