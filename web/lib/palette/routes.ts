import {
  CalendarClock,
  Clapperboard,
  FileDiff,
  FolderTree,
  Gauge,
  HardDrive,
  Image,
  LayoutDashboard,
  type LucideIcon,
  MessagesSquare,
  MonitorCog,
  Orbit,
  Radio,
  Scale,
  ScrollText,
  Server,
  ShieldCheck,
  Stethoscope,
  Workflow,
  Wrench,
} from "lucide-react";

/**
 * The app's navigable surfaces — single source for the NavBar and the command
 * palette's Routes section. `group` drives the NavBar's visual separators
 * (related surfaces cluster together); `keywords` carry every synonym in use
 * across the nav label, page title, URL, and CLI noun so the palette finds a
 * route whichever vocabulary the operator reaches for.
 */
export interface AppRoute {
  href: string;
  label: string;
  /** Nav cluster: activity | direction | execution | library | misc. */
  group: string;
  icon: LucideIcon;
  keywords: string[];
  /** Utility views stay searchable without duplicating the main navigation. */
  navigation?: boolean;
}

export const APP_ROUTES: readonly AppRoute[] = [
  {
    href: "/",
    label: "Dashboard",
    group: "activity",
    icon: LayoutDashboard,
    keywords: ["home", "agents", "coordination", "overview", "timeline", "claims"],
  },
  {
    href: "/live",
    label: "Live",
    group: "activity",
    icon: Radio,
    keywords: ["session", "commands", "stream", "intent", "shell"],
  },
  {
    href: "/changes",
    label: "Changes",
    group: "activity",
    icon: FileDiff,
    keywords: ["diff", "edits", "files", "saves", "git", "live", "watch", "patch"],
  },
  {
    href: "/servers",
    label: "Servers",
    group: "activity",
    icon: Server,
    keywords: ["ports", "localhost", "preview", "dev server", "tunnel", "listeners", "stop"],
  },
  {
    href: "/schedules",
    label: "Schedules",
    group: "activity",
    icon: CalendarClock,
    keywords: ["schedule", "cron", "timer", "jobs", "systemd", "recurring", "automation"],
  },
  {
    href: "/resources",
    label: "Resources",
    group: "activity",
    icon: MonitorCog,
    keywords: ["htop", "cpu", "memory", "processes", "load", "observer", "performance"],
  },
  {
    href: "/diagnostics",
    label: "Diagnostics",
    group: "activity",
    icon: Stethoscope,
    keywords: ["incident", "finding", "timeline", "explanation", "bundle", "evidence", "replay"],
  },
  {
    href: "/logs",
    label: "Logs",
    group: "activity",
    icon: Orbit,
    keywords: ["logging", "flow", "structured", "severity", "families", "motion"],
  },
  {
    href: "/events",
    label: "Events",
    group: "activity",
    icon: ScrollText,
    keywords: ["ledger", "log", "v3", "stream", "history"],
  },
  {
    href: "/feed",
    label: "Feed",
    group: "activity",
    icon: MessagesSquare,
    keywords: [
      "messages",
      "pings",
      "ping",
      "journal",
      "inbox",
      "mail",
      "notes",
      "machines",
      "agents",
    ],
  },
  {
    href: "/decisions",
    label: "Decisions",
    group: "direction",
    icon: Scale,
    keywords: ["docket", "tier", "review", "waiting", "precedent"],
  },
  {
    href: "/workflows",
    label: "Workflows",
    group: "execution",
    icon: Workflow,
    keywords: ["runs", "subagents", "stages", "transcripts", "wf"],
  },
  {
    href: "/browse",
    label: "Files",
    group: "library",
    icon: FolderTree,
    keywords: [
      "browse",
      "repo",
      "directory",
      "explorer",
      "search files",
      "deliverables",
      "recent",
      "viewer",
    ],
  },
  {
    href: "/images",
    label: "Images",
    navigation: false,
    group: "library",
    icon: Image,
    keywords: ["gallery", "screenshots", "produced", "thumbnails"],
  },
  {
    href: "/storage",
    label: "Storage",
    navigation: false,
    group: "library",
    icon: HardDrive,
    keywords: ["disk", "files", "footprint", "inventory", "health", "logs", "retention"],
  },
  {
    href: "/codec",
    label: "Codec",
    group: "misc",
    icon: Clapperboard,
    keywords: ["director", "roster", "team in motion", "ambience"],
  },
  {
    href: "/permissions",
    label: "Permissions",
    group: "misc",
    icon: ShieldCheck,
    keywords: [
      "computer use",
      "desktop",
      "approvals",
      "claude",
      "codex",
      "cursor",
      "sandbox",
      "allow",
      "deny",
      "trust",
      "settings",
    ],
  },
  {
    href: "/usage",
    label: "Usage",
    group: "misc",
    icon: Gauge,
    keywords: [
      "usage",
      "limits",
      "quota",
      "pace",
      "resets",
      "credits",
      "claude code",
      "codex",
      "cursor",
    ],
  },
  {
    href: "/devtools",
    label: "Tools",
    group: "misc",
    icon: Wrench,
    keywords: ["devtools", "coding agents", "claude code", "codex", "cursor", "quota", "plans"],
  },
];

/** True when `pathname` is on (or under) the route — drives the active nav state. */
export function isRouteActive(routeHref: string, pathname: string): boolean {
  if (routeHref === "/") return pathname === "/";
  return pathname === routeHref || pathname.startsWith(`${routeHref}/`);
}
