"use client";

import { type RefObject, useEffect, useState } from "react";

const portraits = new Map<Element, { inView: boolean; notify: (visible: boolean) => void }>();
let observer: IntersectionObserver | undefined;

function updateVisibility() {
  for (const { inView, notify } of portraits.values()) notify(inView && !document.hidden);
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
            portrait.notify(isIntersecting && !document.hidden);
          }
        });
      }
    }
    portraits.set(node, { inView: !observer, notify: setVisible });
    if (observer) observer.observe(node);
    else setVisible(!document.hidden);
    return () => {
      observer?.unobserve(node);
      portraits.delete(node);
      if (!portraits.size) {
        observer?.disconnect();
        observer = undefined;
        document.removeEventListener("visibilitychange", updateVisibility);
      }
    };
  }, [ref]);
  return visible;
}
