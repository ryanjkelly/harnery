"use client";

import { type RefObject, useEffect, useState } from "react";
import { portraitBudget } from "./portraitBudget";

const portraits = new Map<Element, { inView: boolean; notify: (visible: boolean) => void }>();
let observer: IntersectionObserver | undefined;

let light = false;
const sample = portraitBudget((next) => {
  light = next;
  for (const node of portraits.keys()) node.toggleAttribute("data-codec-light", next);
});

function updateVisibility() {
  let count = 0;
  for (const { inView, notify } of portraits.values()) {
    const visible = inView && !document.hidden;
    if (visible) count++;
    notify(visible);
  }
  sample(count);
}

/** One viewport observer and one tab listener serve the whole wall, including
 * the horizontally clipped mobile deck. The first server frame stays still. */
export function usePortraitVisible(ref: RefObject<Element | null>): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (!portraits.size) {
      document.addEventListener("visibilitychange", updateVisibility);
      if (typeof IntersectionObserver !== "undefined") {
        observer = new IntersectionObserver((entries) => {
          for (const { target, isIntersecting } of entries) {
            const portrait = portraits.get(target);
            if (!portrait) continue;
            portrait.inView = isIntersecting;
          }
          updateVisibility();
        });
      }
    }
    portraits.set(node, { inView: !observer, notify: setVisible });
    node.toggleAttribute("data-codec-light", light);
    if (observer) observer.observe(node);
    else updateVisibility();
    return () => {
      observer?.unobserve(node);
      const wasVisible = portraits.get(node)?.inView;
      portraits.delete(node);
      if (wasVisible) updateVisibility();
      if (!portraits.size) {
        observer?.disconnect();
        observer = undefined;
        document.removeEventListener("visibilitychange", updateVisibility);
      }
    };
  }, [ref]);
  return visible;
}
