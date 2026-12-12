"use client";

import { memo, useEffect, useRef, type RefObject } from "react";
import type { Reaction } from "./room-shared";

export type FloatHandle = { add: (reaction: Reaction, name: string, own: boolean) => void };

/**
 * Silky-smooth floating emoji reactions driven directly via the Web Animations API.
 *
 * Why direct DOM + WAAPI instead of React state per floater:
 *  - Spamming 15+ reactions per second triggers ZERO React re-renders and ZERO layout thrash.
 *  - Every animation runs strictly on `transform` + `opacity` on the GPU compositor thread.
 *  - Round-robin jittered lanes prevent bursts from colliding into one clump, and each emoji gets
 *    a gentle sinusoidal bob + pop-in scale + soft fade-out at the exit edge.
 */
const LANES = 10;

export const FloatLayer = memo(function FloatLayer({ handle, max }: { handle: RefObject<FloatHandle | null>; max: number }) {
  const layerRef = useRef<HTMLDivElement>(null);
  const limitRef = useRef(max);
  const activeRef = useRef<HTMLElement[]>([]);
  const laneCursorRef = useRef(0);

  useEffect(() => {
    limitRef.current = max;
  }, [max]);

  useEffect(() => {
    const reducedMotion = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const isLite = () => typeof document !== "undefined" && document.documentElement.dataset.perf === "lite";

    const spawn: FloatHandle["add"] = (reaction, name, own) => {
      const container = layerRef.current;
      if (!container) return;

      // Trim oldest if we hit the live cap.
      while (activeRef.current.length >= limitRef.current) {
        const oldest = activeRef.current.shift();
        oldest?.remove();
      }

      const width = container.clientWidth || 360;
      const laneIdx = laneCursorRef.current++ % LANES;
      // Spread across lanes with slight jitter so rapid spam fans out cleanly across the picture.
      const topPct = 6 + ((laneIdx + 0.15 + Math.random() * 0.7) / LANES) * 66;
      const scale = 0.88 + Math.random() * 0.42;
      const travel = Math.round(width + 150 + scale * 48);
      const durationMs = Math.round((3.4 + Math.random() * 1.4) * 1000);
      const bobPx = Math.round((14 + Math.random() * 18) * (Math.random() < 0.5 ? 1 : -1));
      const tiltDeg = Math.round((-8 + Math.random() * 16) * 10) / 10;

      const el = document.createElement("span");
      el.className = "floater floater-waapi";
      el.dataset.own = String(own);
      el.style.top = `${topPct.toFixed(2)}%`;
      el.style.setProperty("--size", `${(scale * 2.25).toFixed(2)}rem`);

      const glyph = document.createElement("b");
      glyph.textContent = reaction.emoji;
      el.appendChild(glyph);

      if (name && !isLite()) {
        const tag = document.createElement("i");
        tag.textContent = name;
        el.appendChild(tag);
      }

      container.appendChild(el);
      activeRef.current.push(el);

      const cleanup = () => {
        const idx = activeRef.current.indexOf(el);
        if (idx >= 0) activeRef.current.splice(idx, 1);
        el.remove();
      };

      const keyframes: Keyframe[] = reducedMotion()
        ? [
            { opacity: 0, transform: "translate3d(-50%, 0.5rem, 0) scale(0.75)" },
            { opacity: 1, transform: "translate3d(-50%, 0, 0) scale(1.06)", offset: 0.18 },
            { opacity: 1, transform: "translate3d(-50%, 0, 0) scale(1)", offset: 0.8 },
            { opacity: 0, transform: "translate3d(-50%, -0.5rem, 0) scale(0.92)" },
          ]
        : [
            { opacity: 0, transform: `translate3d(0, 0, 0) scale(0.55) rotate(${tiltDeg}deg)` },
            { opacity: 1, transform: `translate3d(${Math.round(-travel * 0.1)}px, ${Math.round(bobPx * 0.6)}px, 0) scale(1.08) rotate(${(-tiltDeg * 0.4).toFixed(1)}deg)`, offset: 0.1 },
            { opacity: 1, transform: `translate3d(${Math.round(-travel * 0.35)}px, ${-bobPx}px, 0) scale(1) rotate(${(tiltDeg * 0.5).toFixed(1)}deg)`, offset: 0.35 },
            { opacity: 1, transform: `translate3d(${Math.round(-travel * 0.65)}px, ${bobPx}px, 0) scale(1) rotate(${(-tiltDeg * 0.4).toFixed(1)}deg)`, offset: 0.65 },
            { opacity: 0.92, transform: `translate3d(${Math.round(-travel * 0.88)}px, ${Math.round(-bobPx * 0.5)}px, 0) scale(0.96) rotate(${(tiltDeg * 0.3).toFixed(1)}deg)`, offset: 0.88 },
            { opacity: 0, transform: `translate3d(${-travel}px, 0, 0) scale(0.85) rotate(0deg)` },
          ];

      if (reducedMotion()) {
        el.style.insetInlineStart = "50%";
      }

      if (typeof el.animate === "function") {
        const anim = el.animate(keyframes, {
          duration: reducedMotion() ? 1500 : durationMs,
          easing: "cubic-bezier(0.22, 0.61, 0.36, 1)",
          fill: "forwards",
        });
        anim.onfinish = cleanup;
        anim.oncancel = cleanup;
      } else {
        setTimeout(cleanup, durationMs);
      }
    };

    handle.current = { add: spawn };

    try {
      if (localStorage.getItem("screening-debug")) {
        (window as unknown as { __floatBurst?: (count: number) => void }).__floatBurst = count => {
          const sample = ["❤️", "😂", "🔥", "👏", "🤯", "💀", "🍿", "💯"];
          for (let index = 0; index < count; index++) {
            setTimeout(() => spawn({ id: `debug-${performance.now()}-${index}`, authorId: "debug", emoji: sample[index % sample.length], at: Date.now() }, "Debug", index % 2 === 0), index * 25);
          }
        };
      }
    } catch { /* ignore */ }

    const active = activeRef.current;
    return () => {
      handle.current = null;
      while (active.length) active.pop()?.remove();
    };
  }, [handle]);

  return <div className="floaters" ref={layerRef} aria-hidden="true" />;
});
