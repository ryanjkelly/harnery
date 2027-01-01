<!-- AUTO-GENERATED from AGENTS.md by scripts/sync-ai-configs.sh — do not edit directly -->

# harnery: agent instructions

Multi-agent coordination for AI coding agents: Claude Code, Cursor, Codex, OpenCode, and Google Antigravity. Pre-1.0, MIT, published to npm as `harnery` (binaries: `harn`, `agent-coord`, `agent-hook`). Bun-first for dev (zero-build TS execution); the published package targets patched Node releases (see `package.json` `engines.node`). A host CLI composes the command tree via `createHarneryProgram({ binName, context })` from `harnery/commander` and adds its own commands on top. Pattern: [examples/extending-with-commander.ts](examples/extending-with-commander.ts).

## Portability is the prime constraint

This package serves arbitrary host projects. Nothing host-specific may land in `src/`, `web/`, `docs/`, or `schemas/`: no host names, hostnames, business vocabulary, hardcoded `/home/<user>/...` paths, or single-bin assumptions. Bin name, project context, and event emit are injected by the host CLI; anything project-specific belongs in the host, not here. Runtime state lives in the **host project's** `.harnery/` directory (`ledgers/`, `active/`, `journal/`, `identities/`, `pid-map/`), resolved via `coordRoot()`, never a hardcoded location.

**Enforced, not just documented.** [scripts/check-portability.ts](scripts/check-portability.ts) scans committable source for host-specific tokens (a consumer's bin abbreviation, business name, submodule paths, dbt marts, skills, and `BP_`-style env prefixes) and fails on any hit. It runs as `bun run check:portability`, as the CI-gating [tests/unit/portability.test.ts](tests/unit/portability.test.ts), and (host-side) in the embedding monorepo's pre-commit hook. Env vars are the sneakiest leak: read every coord var through `coordEnv()` (which prepends `HARNERY_`), never a bare `process.env.BP_*`. Escape hatch for a genuine non-host use: `portability-allow: <reason>` on the line (rare; prefer a neutral token).

**Bin name in agent-facing strings.** Any user-facing string that tells an agent to run a command (end-of-turn nudges, command help/errors) must use `resolveBinName()` from [src/core/config.ts](src/core/config.ts), never a literal bin name. Commands can see the live program name, but the coord binaries (`agent-hook`/`agent-coord`) and the web UI run *as harnery* and can't, so the bin name is read back from `.harnery/config.jsonc` (`binName`). Resolution precedence: `HARNERY_BIN` env → config `binName` → `"harn"`. `harn init` stamps `binName` for a consumer (any bin ≠ `harn`); a host CLI commits its own `.harnery/config.jsonc` carrying its bin name.

## Public artifacts are source-neutral

Everything committed to Harnery is public, including its Git history. Keep internal evaluation sources, links, and quotations in the private host workspace. Public writing should state Harnery's problem, alternatives, decision, and evidence in Harnery's own terms. Do not say that a feature came from or was modeled after an evaluation source. This rule covers code comments, tests, docs, ADRs, changesets, commit messages, pull requests, release notes, and website copy.

**Enforced across content and history.** [scripts/check-public-surface.ts](scripts/check-public-surface.ts) scans the full public tree, commit messages, and every changed-file snapshot in an outgoing Git range. Harnery stores only opaque fingerprints, so the guard does not reveal the private source inventory. A `public-surface-allow: <reason>` waiver covers generic attribution language for a legitimate public standard or dependency. It cannot waive a restricted identifier. If a restricted identifier becomes a real public dependency, change its classification in the private host and regenerate the fingerprints. Do not bypass the guard.

## Surface tiers (ADR 0010)

The `package.json` exports map is the public-API tier boundary. **Product tier** (`.`, `./commander`, `./core/*`): the coordination layer, the reason the package exists, full semver care. **Toolkit tier** (every `./lib/*` subpath): supporting utilities for embedding hosts (http, cookies, format, readability, browser, machine, …), supported but secondary, allowed to evolve faster, never the pitch. Anything unexported is internal regardless of directory: `src/lib/` legitimately hosts unexported coordination libs (decision, identities); the directory is NOT the boundary, the exports map is.

Two rules follow, both enforced:

1. **Layering:** no `./lib/*` export may reach `src/core/`, directly or transitively. [scripts/check-layering.ts](scripts/check-layering.ts) walks each toolkit export's import graph and fails on any core path; [tests/unit/layering.test.ts](tests/unit/layering.test.ts) gates CI. No per-line waiver exists: a toolkit module that needs the core gets its export moved under `./core/*` (that's how `./lib/journal` became `./core/journal`). Product importing toolkit is fine; only the upward direction is forbidden.
2. **Promotion:** utilities are born in the host CLI and get promoted into the toolkit only when a second consumer needs them or harnery's own commands do. Never add a `./lib/*` export speculatively.

When writing README/docs/marketing copy, coordination leads and the toolkit is framed as batteries for embedders. Full rationale: [docs/src/content/docs/decisions/0010-surface-tiers.mdx](docs/src/content/docs/decisions/0010-surface-tiers.mdx); user-facing story: [docs/src/content/docs/concepts/embedding.mdx](docs/src/content/docs/concepts/embedding.mdx).

## Layout

- `src/commands/`: portable CLI commands (Commander pattern). New-command recipe: [CONTRIBUTING.md](CONTRIBUTING.md) § Adding a new command (register fn → wire in `src/commander.ts` → test → docs `.mdx` → changeset).
- `src/core/`: coord layer (agents state, session events, hooks, journal).
- `src/lib/`: shared libs (a mix of exported toolkit modules and unexported internals; see Surface tiers above). Notables: `lib/docs-lint.ts` / `docs-sweep.ts` (powers `harn docs`).
- `bin/`: `harn`, `agent-coord`, `agent-hook` entrypoints.
- `relay/`: the presence relay's Cloudflare Workers host (`relay/worker/`, deployed with wrangler; ADR 0016). The Bun self-host lives in `src/commands/relay.ts`; the shared wire protocol in `src/core/presence/relay-protocol.ts`.
- `web/`: standalone Next.js dashboard (private, not published). Booted by `harn web up`; the port comes from `HARNERY_WEB_PORT` or the project's `.harnery/config.jsonc` `web.port`. Never assume a port when forming a URL. <!-- harnery-fact -->
- `docs/`: Astro Starlight site (harnery.com). Every new CLI command gets a `docs/src/content/docs/cli/<name>.mdx` page; ADRs live in `docs/src/content/docs/decisions/` (not a `docs/decisions.md`).
- `tests/`: `unit/`, `integration/` (`tests/integration/run.sh`), plus `*.test.ts` alongside source.

## Dev loop

```bash
bun install
bun test <paths...>      # edit loop: run only the behavior you changed
bun run test             # full core + dashboard suite, with browser process isolation
bun run test:list        # list the full runner's partitions without executing them
bun run test --keep-going # run every partition and list all failing ones (platform sweeps)
bun run test:integration
bun run typecheck        # tsc --noEmit (strict mode)
bun run lint             # Biome check + assists in src/, openclaw-plugin/, opencode-plugin/ (read-only)
bun run lint:fix         # write Biome fixes, formatting and assists in those same three directories
bun run build            # remove dist/, emit JS + .d.ts, rewrite declaration imports; prepublishOnly runs this
bun run docs:dev         # Starlight docs site
bin/harn --help
```

Use focused `bun test <paths...>` commands while editing. At an integration
boundary, run `bun run test`; [scripts/test.mjs](scripts/test.mjs) gives the
browser-backed files fresh Bun processes because accumulated Playwright state
can stall Chromium in one long process. An unscoped `bun test` bypasses that
isolation and is not the full-suite command. A root-level sentinel rejects that
unsafe form before the suite starts. The full runner prints every partition's
elapsed time and a slowest-first summary. It also runs the whole dashboard
suite in a separate process from `web/`, including its reader tests. This
partition needs `web/node_modules`; without it, the runner prints a skip and
the install command (`cd web && bun install`). It does not build the dashboard.

## Runtime: Bun for dev, Node for ship

Bun runs the TS source directly (zero build), which is the dev loop and how an embedding host resolves `harnery/*` (the `exports` map's `bun` condition points at `src/*.ts`, so **keep it first**). The published package ships a built `dist/` and resolves there on Node/npm, so a plain `npm install harnery` runs with no Bun. `bun run build` (= `tsc -p tsconfig.build.json` + `scripts/rewrite-dts-extensions.mjs`, which rewrites the type-position `.ts` specifiers `tsc` leaves in `.d.ts`) produces it; `dist/` is gitignored. Internal `src/` code uses **relative** imports (with `.ts` extensions), never a self-import via the `harnery/*` package name, which only resolves under Bun. Shared code stays on `node:*` APIs so it runs on both runtimes; the lone Bun-only surface is `harn tunnel`'s `Bun.serve` gate worker, which fails fast with a clear message on a Bun-free host.

## Repo conventions

- **Commits:** [Conventional Commits](https://www.conventionalcommits.org/) (`feat:` / `fix:` / `chore:` / `docs:` / `test:` / `refactor:`), subject < 70 chars.
- **Changesets:** any change to published behavior (`src/`, `bin/`, `schemas/`) ships with a changeset (`bun x changeset`) so the release flow can version + publish. `web/` and `docs/` are unpublished, so no changeset.
- **Lint/format:** Biome, not ESLint/Prettier.

## Web app (`web/`)

Next 16 App Router + React 19 + Tailwind v4 (geist font, lucide icons). `next dev --webpack`, not Turbopack. House rules:

- **RSC-first.** Pages are server components reading `.harnery/` via `fs` per request; `"use client"` only at interactive leaves.
- **Writes prefer the CLI.** New write paths shell `bin/agent-coord` / `bin/harn`. Direct fs writes are reserved for operator escape hatches (`web/lib/coord-writer.ts`: release claim, ping, end session; deliberately no flock since they're operator-initiated and low-frequency).
- **Liveness:** ride the shared `useLiveSignal` hook (SSE with poll fallback; Cloudflare quick tunnels buffer SSE, so never EventSource-only) and the globally-mounted `LiveRefresher` (`router.refresh()` on coord-layer change). Don't roll new polling.
- **Codec card discrepancies:** when a live `/codec` card looks stale, wrong, or missing, click
  **Snapshot and compare cards** before reloading. It keeps the values behind the visible cards
  (later scene refreshes lose them) and compares them with a fresh V3 coordination read, which the
  server cannot do alone because it does not know which scene the browser shows. Check the
  field-level findings; download the JSON report when evidence must outlast the browser's
  10-report history. `unverified` is not a match, remote cards need a check on their source
  machine, and a zero-difference report covers only the compared fields. `/codec/debug` is for
  synthetic reproduction, not for validating a live agent. See
  [ADR 0191](docs/src/content/docs/decisions/0191-compare-codec-card-snapshots.mdx) and
  [the comparison code](web/lib/codec/card-audit.ts).
- **Shared layout:** pages render in `PageShell` (nav + `<main>` width: `wide` by default, `prose`/`narrow` for forms and one-column reading, `fill` for self-scrolling tools) and open with `PageHeader`; bodies use `components/layout/` (`Section`, `Eyebrow`, `EmptyState`, `Notice`) and `components/ui/` (`Badge`, `StatusBadge`, `Table`, `KeyValueList`, …). Extend these rather than hand-roll a local copy.
- **Colour grammar:** one map, `lib/tone.ts`: `act` = sky (act now / working live), `done` = emerald, `warn` = amber, `danger` = red, `accent` = purple, `neutral` = wait; `live-dot` = working live. Use a `tone` prop or `TONE[tone]`, never raw palette classes; don't invent state colours. Every page must work light and dark.
- **Theme tokens:** `web/app/globals.css` owns them. Every neutral is tinted by one `--theme-hue`, so write a new grey as `oklch(L C var(--theme-hue))`, not a flat `oklch(L 0 0)`. Quiet text is `text-muted-foreground`, and one step quieter is `text-subtle-foreground`; never fade text with an alpha suffix (`text-muted-foreground/60`), which drops below 4.5:1. A decorative icon may still take one. Focus rings are solid (`focus-visible:ring-ring`, no `/NN`), because a half-opacity ring fails 3:1. `web/app/theme-core/` already gives every clickable control the pointer cursor, cuts transitions under reduced motion, holds form fields at 16px on phones and draws thin scrollbars, so do not repeat those per component. Those files are generated: the host repository's theme sync overwrites a hand edit, so change a shared rule there and keep app-specific rules in `globals.css`; a keyframe animation that moves still needs its own `prefers-reduced-motion` guard.
- **Agent names:** every rendered agent name goes through `AgentChip` (hover card with plain-text fallback), never a bare `agent-Foo` string.
- **Hover hints:** use `ui/tooltip`'s `<Tooltip content={…}>`, or the `title`/`tooltip` props on `Badge`/`Button`, which wrap it. Never the native `title` attribute (inconsistent chrome, invisible on touch). Note: React delegates `onMouseEnter` via `mouseover`, so synthetic-event tests must dispatch `mouseover`, not `mouseenter`.
- **Operator attention:** when a page state waits on the HUMAN (a decision waiting for a human review), mount `<Attention request={{ key, label }} />` (`components/Attention.tsx`); pass `null` while the responsible agent is live-working. The root `AttentionProvider` drives title flash, favicon badge, chime, viewport edge pulse and cursor→target flow lines; dedupes by `key` in sessionStorage; and silences only on deliberate interaction (click/tap, or a keystroke in a focused form field; never scroll or stray keys). Flow lines aim at `[data-attention-target]`, else `.attention-ring` spotlights; tag the actionable element when a state has no ring. The ack-exempt NavBar bell (`[data-attention-replay]`) replays the last alert. Don't roll bespoke title or audio alerts. The default favicon is `app/icon.svg`; the badge draws over it and restores it on ack (never remove the icon link: browsers keep painting the last favicon).
- **JSX whitespace trap:** a text segment that follows a `{expr}` with a same-line space and contains an HTML entity (`&apos;`, `&lt;`, …) anywhere in the segment, including continuation lines, loses that leading space at compile time (the "round 2once" bug; bitten three times). Render such phrases as a single template-literal expression (no entities needed in JS strings). Enforced: `web/scripts/check-jsx-entity-whitespace.ts`, run by the host repo's pre-commit on staged `web/**/*.tsx`.

## Embedding in a host monorepo

harnery can be developed standalone or embedded in a host monorepo as a **git submodule** (commonly at `harnery/`). When embedded, commits to harnery land in *this* repo (Conventional Commits, per above) and the superproject tracks a gitlink, so commit and push here first, then bump the pointer in the host. A host that uses Bun workspaces can symlink its `node_modules/harnery` at the submodule path, so the same checkout serves both the submodule and the host's imports.

### Branch model

`main` is the released, CI-verified line. Day-to-day work lands on `next`, the long-lived integration branch. The [CI workflow](.github/workflows/ci.yml) runs on pushes and pull requests to both `next` and `main`, including the full unit suite on Windows. Pushes to `main` also trigger the Release workflow. The separate [Web workflow](.github/workflows/web.yml) tests and builds the dashboard for pushes to `next` or `main` and pull requests to `main` when `web/**`, `scripts/check-local.mjs`, `package.json` or its workflow file changes; it also supports manual dispatch. A release happens when `next` merges to `main` (with a changeset present). Active development from a host therefore happens on `next`, and the host's superproject pointer tracks a `next` commit until a release is cut.

Treat `gh run watch` as progress display, not the final scripted verdict. Never pipe it through `tail` or another consumer when relying on its status: without `set -o pipefail`, the shell reports the consumer's exit code. Capture the run with both workflow and commit filters, then read the terminal result explicitly:

```bash
run_id=$(gh run list --repo "$repo" --workflow CI --commit "$sha" --event push --limit 1 --json databaseId --jq '.[0].databaseId')
test -n "$run_id" && test "$run_id" != null
gh run watch "$run_id" --repo "$repo" --exit-status --interval 30 || true
conclusion=$(gh run view "$run_id" --repo "$repo" --json status,conclusion --jq 'select(.status == "completed") | .conclusion')
test "$conclusion" = success
```

When more than one host checks out harnery (e.g. two separate monorepos each carrying it as a submodule), every checkout is an **independent clone of the same remote branch**. The single rule that keeps them from diverging: **pull before you edit, push immediately after.** Before touching harnery in any host, run `git -C harnery pull --ff-only`; after committing, push right away, then bump that host's pointer. Whoever pushes second without pulling first gets a non-fast-forward rejection.

This `AGENTS.md` is the canonical instructions file; `CLAUDE.md` is a verbatim mirror for Claude Code. Edit `AGENTS.md`, then copy it across.

<!-- harnery:begin instructions v=c73fdce1 -->
## harnery coordination

This project runs [harnery](https://harnery.com) so several agents can share one
checkout. Run `harn <command> --help` before using a command you do not know. Procedures for the deeper flows live in the `harn-decide` and `harn-end` skills.

- **Identity and peers.** `harn agents status` shows you, the active agents and the files they claim (`harn agents whoami` is just you). `harn agents set-task "<focus>"` tells them what you are doing. Check before editing widely shared files.
- **Messages.** `harn agents ping <name> "<message>"` reaches any agent by name, running or not, here or on another machine. Just send it.
- **Task lifecycle.** Say when your objective changes state: `harn agents lifecycle blocked --reason "<why>"`, `harn agents lifecycle done`, or `harn agents lifecycle active` to reopen. `done` needs a current task, no held file claims and a passing Git finalization check (everything committed and pushed). `set-task` never changes it. When the whole session is genuinely finished, use the `harn-end` skill as the final workflow.
- **Intent.** Start each shell command with a `# intent: <why>` comment, or set the tool's description. Commands are recorded; `harn events query` searches them.
- **Starting other agents.** Use your harness's own subagent tool for one bounded task and `harn run <script>` for a scripted fan-out. If a run seems stuck, check `harn approval list`: it may be waiting for authorization.
- **Taking over a role.** Run `harn agents identity assume <name>` before declaring your task. Never hand-edit Harnery's history, heartbeat or identity cache.
- **Journal.** `harn journal add <category> "<text>"` (note, plan, decision, blocker, question, done, or handoff) leaves notes that survive context compaction. `harn journal read [--name <peer>]` reads them.
- **Working files.** Put screenshots, exports and other untracked files that must outlive the session in `harn artifacts create <slug> --purpose "<why>"`, never in a repo-root temp directory. Then `harn artifacts release <id>`, or `harn artifacts discard <id> --reason "<why>"` once reviewed and no longer needed. Keep failures, handoffs, final evidence and anything awaiting review.
- **Deleting.** Use `harn rm --root <directory> <paths...>`, not shell `rm`. It previews until `--yes`. Use `git rm` for tracked source.
- **File links.** Get the URL for a local file from `harn files url <repo-relative-path>`; never guess it. Localhost links work only when the operator shares this machine (`harn machine specs` describes it).
- **Decision docket.** Instead of stopping to ask a human something you can settle, run `harn decision search "<terms>"` for precedent, then `harn decision file "<question>"` and proceed on a stated default. The `harn-decide` skill has the file / claim / resolve-with-evidence procedure.

<!-- harnery:revision 1 -->
<!-- harnery:end instructions -->
