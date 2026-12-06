"use client";

import { ChevronDown, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { isRouteActive } from "@/lib/palette/routes";

export type NavMenuEntry =
  | { type: "link"; href: string; label: string; icon: LucideIcon }
  | { type: "sep"; key: string };

/**
 * The page switcher for narrow screens and compact pages: one button that
 * names the current page and opens a list of every page. On phones the list
 * spans the nav bar's width in two columns, without group dividers, so it fits
 * without scrolling.
 * The nearest positioned ancestor below `md` must be the nav bar's header.
 */
export function NavMenu({
  entries,
  pathname,
  className,
}: {
  entries: readonly NavMenuEntry[];
  pathname: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const current = entries.find(
    (entry): entry is Extract<NavMenuEntry, { type: "link" }> =>
      entry.type === "link" && isRouteActive(entry.href, pathname),
  );

  // Close on a tap outside the menu or on Escape.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const CurrentIcon = current?.icon;

  return (
    <nav aria-label="Application" ref={rootRef} className={cn("min-w-0 md:relative", className)}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-sm font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {CurrentIcon ? (
          <CurrentIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        ) : null}
        <span className="truncate">{current?.label ?? "Pages"}</span>
        <ChevronDown
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
          aria-hidden
        />
      </button>
      {open ? (
        <div
          id={panelId}
          className="absolute inset-x-2 top-full z-50 mt-1 grid max-h-[calc(100dvh-5rem)] grid-cols-2 gap-1 overflow-y-auto rounded-lg border border-border bg-background p-2 shadow-xl md:inset-x-auto md:left-0 md:mt-2 md:w-64 md:grid-cols-1"
        >
          {entries.map((entry) => {
            if (entry.type === "sep") {
              return (
                <hr key={entry.key} className="col-span-full my-1 hidden border-border md:block" />
              );
            }
            const active = isRouteActive(entry.href, pathname);
            const Icon = entry.icon;
            return (
              <Link
                key={entry.href}
                href={entry.href}
                prefetch={false}
                onClick={() => setOpen(false)}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex min-h-11 items-center gap-2 rounded-md px-3 py-2 text-sm",
                  active
                    ? "bg-muted font-medium text-foreground"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                <Icon className="size-4 shrink-0" aria-hidden />
                <span className="truncate">{entry.label}</span>
              </Link>
            );
          })}
        </div>
      ) : null}
    </nav>
  );
}
