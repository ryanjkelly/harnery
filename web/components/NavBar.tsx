"use client";

import { Search } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { openCommandPalette } from "@/components/palette/CommandPalette";
import { OPEN_SETTINGS_EVENT } from "@/components/palette/registrars/ActionsRegistrar";
import { cn } from "@/lib/cn";
import { APP_ROUTES, isRouteActive } from "@/lib/palette/routes";
import { AttentionReplayBell } from "./AttentionReplayBell";
import { LiveRefresher } from "./LiveRefresher";
import { NavMenu, type NavMenuEntry } from "./NavMenu";
import { SettingsDialog } from "./SettingsDialog";
import { Tooltip } from "./ui/tooltip";

export function NavBar({ scannedDir, compact = false }: { scannedDir: string; compact?: boolean }) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const pathname = usePathname();

  // The command palette's "Display settings…" verb opens the same dialog the
  // gear button does.
  useEffect(() => {
    const onOpenSettings = () => setSettingsOpen(true);
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpenSettings);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpenSettings);
  }, []);

  // Phones: the bar sticks to the top, slides away while the page scrolls
  // down and comes back on any scroll up. `--nav-offset` on the root element
  // carries its visible height, so a page's own sticky bars can sit under it.
  const headerRef = useRef<HTMLElement>(null);
  const [tucked, setTucked] = useState(false);
  useEffect(() => {
    const root = document.documentElement;
    const wide = window.matchMedia("(min-width: 48rem)");
    let isTucked = false;
    const apply = (next: boolean) => {
      isTucked = next;
      setTucked(next);
      const height = next || wide.matches ? 0 : (headerRef.current?.offsetHeight ?? 0);
      root.style.setProperty("--nav-offset", `${height}px`);
    };
    // Clamp so iOS's bounce past either end never reads as a direction change.
    const position = () =>
      Math.min(Math.max(window.scrollY, 0), Math.max(0, root.scrollHeight - window.innerHeight));
    let lastY = position();
    const onScroll = () => {
      const y = position();
      const delta = y - lastY;
      lastY = y;
      if (wide.matches || y <= (headerRef.current?.offsetHeight ?? 0)) {
        if (isTucked) apply(false);
      } else if (delta > 4 && !isTucked) apply(true);
      else if (delta < -4 && isTucked) apply(false);
    };
    const onResize = () => apply(false);
    apply(false);
    window.addEventListener("scroll", onScroll, { passive: true });
    wide.addEventListener("change", onResize);
    return () => {
      window.removeEventListener("scroll", onScroll);
      wide.removeEventListener("change", onResize);
      root.style.removeProperty("--nav-offset");
    };
  }, []);

  // OS-appropriate shortcut label. The server renders "Ctrl K" so the header
  // never shifts after hydration; Mac browsers swap it for "⌘K" on mount.
  const [kbd, setKbd] = useState("Ctrl K");
  useEffect(() => {
    const isMac = /Mac|iPhone|iPad/.test(navigator.platform) || /Mac/.test(navigator.userAgent);
    if (isMac) setKbd("⌘K");
  }, []);

  // Routes render in registry order with a separator between groups, so
  // related surfaces (activity / direction / execution / library) cluster.
  const nav: NavMenuEntry[] = [];
  let prevGroup: string | null = null;
  for (const r of APP_ROUTES) {
    if (r.navigation === false) continue;
    if (prevGroup !== null && r.group !== prevGroup)
      nav.push({ type: "sep", key: `sep-${r.group}` });
    nav.push({
      type: "link",
      href: r.href,
      label: r.href === "/" ? "Dashboard" : r.label,
      icon: r.icon,
    });
    prevGroup = r.group;
  }

  return (
    // Phones always get one row: emblem, a page menu and the icon buttons.
    // From md up, regular pages list every page inline; compact pages keep the menu.
    <header
      ref={headerRef}
      className={cn(
        "sticky top-0 z-30 shrink-0 border-b border-border bg-background transition-transform duration-200 motion-reduce:transition-none md:relative md:translate-y-0",
        tucked && "-translate-y-full",
        !compact && "mb-4 md:mb-8",
      )}
    >
      <div
        className={cn(
          "mx-auto flex min-h-14 items-center justify-between gap-3 px-4 py-2",
          !compact &&
            "max-w-screen-2xl md:min-h-0 md:flex-wrap md:items-baseline md:gap-6 md:px-6 md:py-4",
        )}
      >
        <div
          className={cn(
            "flex min-w-0 items-center gap-3 sm:gap-4",
            !compact && "md:flex-wrap md:items-baseline md:gap-x-6 md:gap-y-1",
          )}
        >
          <Tooltip content="Harnery dashboard" triggerClassName="shrink-0">
            <Link
              href="/"
              prefetch={false}
              aria-label="Harnery dashboard"
              className="flex shrink-0 items-center gap-2 font-semibold text-base hover:text-foreground"
            >
              {/* Brand emblem (provisional). Served from web/public/; swap when final. */}
              <img src="/harnery-emblem.svg" alt="" width={22} height={22} className="shrink-0" />
              <span className="hidden sm:inline">Harnery</span>
            </Link>
          </Tooltip>
          <NavMenu
            entries={nav}
            pathname={pathname}
            className={compact ? undefined : "md:hidden"}
          />
          {compact ? null : (
            <nav
              aria-label="Application"
              className="hidden flex-wrap items-baseline gap-x-3 gap-y-1 text-sm text-muted-foreground md:flex"
            >
              {nav.map((entry) =>
                entry.type === "sep" ? (
                  <span key={entry.key} aria-hidden className="select-none text-border">
                    ·
                  </span>
                ) : (
                  <Link
                    key={entry.href}
                    href={entry.href}
                    prefetch={false}
                    aria-current={isRouteActive(entry.href, pathname) ? "page" : undefined}
                    className={
                      isRouteActive(entry.href, pathname)
                        ? "text-foreground font-medium underline decoration-foreground/40 underline-offset-8"
                        : "hover:text-foreground"
                    }
                  >
                    {entry.label}
                  </Link>
                ),
              )}
            </nav>
          )}
        </div>
        {/* items-center (not baseline): the icon buttons have no text baseline,
            so a baseline row drops them to their bottom edge. The cluster still
            baseline-ties to the left nav via its first item (LIVE). */}
        <div
          className={cn(
            "flex shrink-0 items-center gap-2 sm:gap-3",
            !compact && "md:shrink md:min-w-0 md:gap-4",
          )}
        >
          <LiveRefresher />
          {/* min-w-0 + a viewport-relative cap so the (long, unbreakable) scan
              path truncates on narrow screens instead of forcing horizontal
              page overflow. Desktop keeps the original ~420px cap. */}
          <Tooltip
            content={scannedDir}
            triggerClassName={
              compact
                ? "hidden min-w-0 max-w-[30vw] md:inline-flex"
                : "hidden min-w-0 max-w-[45vw] md:inline-flex md:max-w-105"
            }
          >
            <span className="truncate font-mono text-xs text-muted-foreground">{scannedDir}</span>
          </Tooltip>
          <Tooltip content={`Command palette (${kbd} or /): search everything`}>
            <button
              type="button"
              onClick={() => openCommandPalette()}
              className="inline-flex items-center gap-1.5 text-muted-foreground hover:text-foreground rounded p-1 hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="Open command palette"
            >
              <Search className="size-4" aria-hidden />
              <kbd className="hidden rounded border border-border px-1 py-0.5 font-mono text-[10px] sm:inline">
                {kbd}
              </kbd>
            </button>
          </Tooltip>
          <AttentionReplayBell />
          <Tooltip content="Display settings: datetime format + timezone">
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="text-muted-foreground hover:text-foreground rounded p-1 -mr-1 hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="Display settings"
            >
              {/* Gear icon (Heroicons-style, inline so we don't add a deps) */}
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                className="size-5"
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M10.343 3.94c.09-.542.56-.94 1.11-.94h1.093c.55 0 1.02.398 1.11.94l.149.894c.07.424.384.764.78.93.398.164.855.142 1.205-.108l.737-.527a1.125 1.125 0 0 1 1.45.12l.773.774c.39.389.44 1.002.12 1.45l-.527.737c-.25.35-.272.806-.107 1.204.165.397.505.71.93.78l.893.15c.543.09.94.56.94 1.109v1.094c0 .55-.397 1.02-.94 1.11l-.894.149c-.424.07-.764.383-.929.78-.165.398-.143.854.107 1.204l.527.738c.32.447.269 1.06-.12 1.45l-.774.773a1.125 1.125 0 0 1-1.449.12l-.738-.527c-.35-.25-.806-.272-1.203-.107-.398.165-.71.505-.781.929l-.149.894c-.09.542-.56.94-1.11.94h-1.094c-.55 0-1.019-.398-1.11-.94l-.148-.894c-.071-.424-.384-.764-.781-.93-.398-.164-.854-.142-1.204.108l-.738.527c-.447.32-1.06.269-1.45-.12l-.773-.774a1.125 1.125 0 0 1-.12-1.45l.527-.737c.25-.35.272-.806.108-1.204-.166-.397-.506-.71-.93-.78l-.894-.15c-.542-.09-.94-.56-.94-1.109v-1.094c0-.55.398-1.02.94-1.11l.894-.149c.424-.07.764-.383.93-.78.165-.398.143-.854-.108-1.204l-.526-.738a1.125 1.125 0 0 1 .12-1.45l.773-.773a1.125 1.125 0 0 1 1.45-.12l.737.527c.35.25.807.272 1.204.107.397-.165.71-.505.78-.929l.15-.894Z"
                />
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z"
                />
              </svg>
            </button>
          </Tooltip>
        </div>
      </div>
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
    </header>
  );
}
