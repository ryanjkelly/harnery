"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";

const OPEN_DELAY_MS = 200;
const CLOSE_DELAY_MS = 80;
const INTERACTIVE = "button, a[href], input, select, textarea, summary, [role='button']";

/** True when the browser would draw a keyboard focus ring on the element. */
function isFocusVisible(element: EventTarget | null): boolean {
  try {
    return element instanceof Element && element.matches(":focus-visible");
  } catch {
    return true;
  }
}

/**
 * Drop-in hover tooltip. Wraps any single child + surfaces `content` in a
 * portal-positioned popup. Mirrors the upstream app's `<Tooltip>` API surface so we
 * can port markup verbatim:
 *
 *   <Tooltip content="hint text">
 *     <button>...</button>
 *   </Tooltip>
 *
 * The popup is portaled to `document.body`, then positioned with fixed
 * viewport coordinates from the trigger's getBoundingClientRect. The portal
 * is load-bearing: transformed cards otherwise establish a containing block
 * that reinterprets fixed coordinates and sends the popup far from its trigger.
 * Flips top↔bottom when too close to the viewport edge.
 *
 * `content` accepts strings or arbitrary JSX, so the tooltip can carry rich
 * markup (rows, multiple paragraphs, formatted timestamps).
 */
export function Tooltip({
  content,
  children,
  side = "bottom",
  align = "center",
  className = "",
  triggerClassName = "",
  delay = OPEN_DELAY_MS,
}: {
  content: React.ReactNode;
  children: React.ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  /** Extra classes for the POPUP. */
  className?: string;
  /** Extra classes for the trigger wrapper span. It replaces the child as
   * the flex/grid item in the caller's layout, so alignment opt-outs the
   * child carried (`self-center` in a baseline row, …) must move here. */
  triggerClassName?: string;
  delay?: number;
}) {
  const [open, setOpen] = React.useState(false);
  const [coords, setCoords] = React.useState<{
    top: number;
    left: number;
    placement: "top" | "bottom" | "left" | "right";
  } | null>(null);
  const triggerRef = React.useRef<HTMLSpanElement | null>(null);
  const popupRef = React.useRef<HTMLDivElement | null>(null);
  const openTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancel = React.useCallback(() => {
    if (openTimer.current) {
      clearTimeout(openTimer.current);
      openTimer.current = null;
    }
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const reposition = React.useCallback(() => {
    if (!triggerRef.current) return;
    const r = triggerRef.current.getBoundingClientRect();
    const popH = popupRef.current?.offsetHeight ?? 32;
    const popW = popupRef.current?.offsetWidth ?? 200;
    const margin = 6;

    let placement: "top" | "bottom" | "left" | "right" = side;
    if (side === "bottom" && r.bottom + popH + margin > window.innerHeight) {
      placement = "top";
    } else if (side === "top" && r.top - popH - margin < 0) {
      placement = "bottom";
    }

    let top = 0;
    let left = 0;
    if (placement === "bottom") {
      top = r.bottom + margin;
      left =
        align === "start"
          ? r.left
          : align === "end"
            ? r.right - popW
            : r.left + r.width / 2 - popW / 2;
    } else if (placement === "top") {
      top = r.top - popH - margin;
      left =
        align === "start"
          ? r.left
          : align === "end"
            ? r.right - popW
            : r.left + r.width / 2 - popW / 2;
    } else if (placement === "right") {
      top = r.top + r.height / 2 - popH / 2;
      left = r.right + margin;
    } else {
      top = r.top + r.height / 2 - popH / 2;
      left = r.left - popW - margin;
    }
    // Clamp to viewport with 4px margin.
    left = Math.max(4, Math.min(left, window.innerWidth - popW - 4));
    top = Math.max(4, Math.min(top, window.innerHeight - popH - 4));
    setCoords({ top, left, placement });
  }, [side, align]);

  const onEnter = React.useCallback(() => {
    cancel();
    openTimer.current = setTimeout(() => setOpen(true), delay);
  }, [cancel, delay]);

  /*
   * Place the popup before the browser paints it.
   *
   * This used to open first and correct itself on the next animation frame,
   * which the operator could see: `reposition` falls back to a 200px guess when
   * the popup has not mounted yet, so a 320px tooltip centred on its trigger
   * painted 60px right of where it belonged and then snapped left. Short
   * tooltips measured under 200px and snapped the other way, which is why the
   * jump ran left-to-right on some triggers and right-to-left on others. Only
   * the first hover showed it, because later hovers still had usable
   * coordinates in state from the previous open.
   *
   * A layout effect runs after the popup is in the DOM but before paint, so
   * measuring here and revealing it in the same commit leaves nothing to snap.
   * The popup renders hidden until coordinates exist, which is what makes it
   * measurable on that first pass.
   */
  React.useLayoutEffect(() => {
    if (open) reposition();
  }, [open, reposition]);

  const onLeave = React.useCallback(() => {
    cancel();
    closeTimer.current = setTimeout(() => setOpen(false), CLOSE_DELAY_MS);
  }, [cancel]);

  /*
   * Touch screens.
   *
   * A tap sends compatibility mouse events after the pointer events, so a
   * plain `mouseenter` handler opened the tooltip on every tap, and no
   * `mouseleave` followed to close it: tapping a button left its hint stuck
   * on screen. `touchRef` records that the latest pointer is not a mouse, so
   * those compatibility events and the focus a tap gives are ignored.
   * A tap on a button or link just does its job. A tap on a plain hint
   * (a badge, a label) toggles the tooltip, and a tap anywhere else closes it.
   */
  const touchRef = React.useRef(false);
  const onPointerEnter = React.useCallback((event: React.PointerEvent) => {
    touchRef.current = event.pointerType !== "mouse";
  }, []);
  const onMouseEnter = React.useCallback(() => {
    if (!touchRef.current) onEnter();
  }, [onEnter]);
  // After a tap the browser may also report the "mouse" leaving when the page
  // moves under the finger's last position; only a real mouse leaving counts.
  const onMouseLeave = React.useCallback(() => {
    if (!touchRef.current) onLeave();
  }, [onLeave]);
  const onFocus = React.useCallback(
    (event: React.FocusEvent) => {
      if (touchRef.current && !isFocusVisible(event.target)) return;
      onEnter();
    },
    [onEnter],
  );
  const onPointerUp = React.useCallback(
    (event: React.PointerEvent) => {
      if (event.pointerType === "mouse") return;
      touchRef.current = true;
      cancel();
      const target = event.target as Element | null;
      const control = target?.closest(INTERACTIVE);
      if (control && triggerRef.current?.contains(control)) setOpen(false);
      else setOpen((value) => !value);
    },
    [cancel],
  );

  // Touch has no "pointer left": close on a tap outside the trigger.
  React.useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      if (event.pointerType === "mouse") return;
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || popupRef.current?.contains(target)) return;
      cancel();
      setOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open, cancel]);

  // Re-position on scroll/resize while open.
  React.useEffect(() => {
    if (!open) return;
    const handler = () => reposition();
    window.addEventListener("scroll", handler, true);
    window.addEventListener("resize", handler);
    return () => {
      window.removeEventListener("scroll", handler, true);
      window.removeEventListener("resize", handler);
    };
  }, [open, reposition]);

  React.useEffect(() => cancel, [cancel]);

  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: wrapper must preserve arbitrary child semantics while receiving delegated hover/focus events */}
      <span
        ref={triggerRef}
        onPointerEnter={onPointerEnter}
        onPointerUp={onPointerUp}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        onFocus={onFocus}
        onBlur={onLeave}
        className={cn("inline-flex", triggerClassName)}
      >
        {children}
      </span>
      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popupRef}
            role="tooltip"
            onMouseEnter={cancel}
            onMouseLeave={onMouseLeave}
            style={{
              position: "fixed",
              top: coords?.top ?? 0,
              left: coords?.left ?? 0,
              zIndex: 200,
              // Hidden rather than unmounted so the layout effect above can
              // measure it. `visibility` keeps the layout box that `display: none`
              // would throw away, and the effect reveals it before paint.
              visibility: coords ? "visible" : "hidden",
            }}
            className={cn(
              "pointer-events-auto max-w-xs whitespace-normal rounded-md border border-border bg-popover px-2 py-1.5 text-[11px] leading-relaxed text-popover-foreground shadow-lg",
              className,
            )}
          >
            {content}
          </div>,
          document.body,
        )}
    </>
  );
}

/**
 * Legacy compound API surface kept for any caller using the previous shape:
 *
 *   <Tooltip>
 *     <TooltipTrigger>
 *       <button>…</button>
 *     </TooltipTrigger>
 *     <TooltipContent>hint</TooltipContent>
 *   </Tooltip>
 *
 * Discouraged in new code; use the single-prop form above. These shims are
 * pass-throughs so existing markup keeps working until callers migrate.
 */
export function TooltipTrigger({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}

export function TooltipContent({
  className = "",
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <span
      role="tooltip"
      className={`pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 z-50 max-w-xs min-w-max w-max whitespace-normal rounded-md border border-border bg-popover px-2 py-1.5 text-[11px] leading-relaxed text-popover-foreground shadow-lg opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity duration-100 ${className}`}
    >
      {children}
    </span>
  );
}
