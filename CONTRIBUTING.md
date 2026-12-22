# Contributing to Harnery

Harnery is a solo, pre-1.0 project. Bug reports and small, focused PRs are welcome, but I can't promise every PR lands: the API is still settling, and I may decline changes that don't fit the project's direction. For anything bigger than a bug fix, please open an issue first so we can agree on the approach before you write code.

This document covers the basics: local dev setup, code style, commit conventions, and the release process.

## Local development

Requires:

- [Bun](https://bun.sh) 1.4.4+: recommended for dev (zero-build TS execution; the bins run `src/` directly)
- Node 24.22.1+ on the 24 line (selected by `.nvmrc`), or 26.12.1+: used for the built `dist/` checks and the private dashboard and docs tools. Run `nvm use` from the repository root before local checks. The published CLI still accepts patched Node 22 until a breaking minor release changes that contract.
- A POSIX shell (Linux, macOS, or WSL)

```bash
git clone https://github.com/ryanjkelly/harnery.git
cd harnery
bun install
bun run test
bin/harn --help
bun run build        # optional: produce dist/ and exercise the Node path (tsc + dts fixup)
```

`bun run test` runs the core tests with browser process isolation and the whole
dashboard test suite in a separate process from `web/`. Install dashboard
dependencies with `cd web && bun install` to include that partition. If
`web/node_modules` is missing, the runner prints a skip with that command and
continues. It does not build the dashboard. `bun run test:list` lists the
partitions; `bun run test --keep-going` runs every partition before reporting
failures. Timings include the dashboard partition.

## Code style

[Biome](https://biomejs.dev/) handles lint + format. CI runs both on every PR (see `.github/workflows/ci.yml`); run them locally before pushing:

```bash
bun run lint
bun run format
```

`tsconfig.json` is strict-mode TypeScript. New modules ship with corresponding `*.test.ts` Bun-tests under `tests/` or alongside the source.

## Commit conventions

[Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `chore:`, `docs:`, `test:`, `refactor:`. Subject lines under 70 characters.

## Changesets + releases

Every PR that changes published behavior (`src/`, `bin/`, `schemas/`) includes a [changeset](https://github.com/changesets/changesets) file. `web/`, `docs/`, and the root scripts are unpublished, so they don't need one.

```bash
bun x changeset
```

Walk through the prompts to declare the bump type (patch/minor/major) and a one-line summary.

### Cutting a release

`main` is the released line; day-to-day work lands on `next`. A release is a `next` → `main` merge, and it runs in two steps:

1. **Fast-forward `main` to `next`.** This carries the pending changesets onto `main`, where the [changesets action](https://github.com/changesets/action) opens (or updates) a `chore(release): version bump + changelog` PR. That PR applies the version bump, regenerates `CHANGELOG.md`, and deletes the consumed changesets. It does **not** publish yet.
2. **Merge the release PR.** Merging it runs `changeset publish`, which publishes to npm (with provenance), pushes the `v<version>` tag, verifies npm serves the version, and creates the GitHub Release from `CHANGELOG.md`. Afterward, fast-forward `next` back up to `main` so the consumed changesets don't linger there.

The release PR is opened by the Actions bot, so branch-protection checks never run on it and it sits as `BLOCKED`. Admin-merge it (`gh pr merge <n> --squash --admin`) once CI is green on the `main` commit beneath it: the PR only touches version + changelog metadata, and the code it ships already passed CI on that commit.

Two Release workflow results look worse than they are. The run triggered by the push to `main` can refuse with "successful CI was not available" when it checks before CI on that commit has finished; rerun it once CI is green. The run on the release PR's merge commit can stop while it waits for the new version to appear on npm, after the publish itself succeeded; check `npm view harnery version` and the tag before treating it as a failed release, then rerun it to create the GitHub Release. Both happened for 0.57.0, and the second again for 0.59.0, when the job still had a 30-minute limit.

The [CI workflow](.github/workflows/ci.yml) runs on pushes and pull requests to
both `next` and `main`, so integration commits receive lint, typechecking, core
tests, and published-package checks before a release. Run the complete local
checks before releasing:

```bash
bun run check:local
```

This command runs lint, typechecking, the isolated full test suite, integration
tests, the packed Node package smoke test, and the dashboard tests and production
build. It stops on the first failure and never publishes or opens a release PR.
GitHub CI and the Web workflow call the same groups. For a focused check, use
`bun run check:local web`, `bun run check:local core`, or
`bun run check:local smoke`; `--list` prints the selected commands without running
them. Install root dependencies with `bun install --frozen-lockfile` first.

Local checks use the installed Node version. GitHub still verifies its pinned
Node runtimes, installer jobs, and release permissions. npm trusted publishing
uses GitHub's identity token, so an ordinary local run cannot verify or replace
that publishing step. GitHub Actions email delivery is a separate account
notification preference; passing local checks reduces avoidable failures but
does not disable those emails.

Node 24.22.1 is the CI default, including installers, docs and plugin acceptance.
The package smoke matrix also retains Node 22.23.4 while the published engine
range supports that line. Removing Node 22 is a breaking consumer change and
must ship with a minor release while Harnery is pre-1.0, an engine and doctor
update, and installation migration notes. A development-runtime change alone
does not remove that published support promise.

The `installers` job runs on both branches too: it packs the tarball and
exercises the `install.sh` / `uninstall.sh` one-liners plus a `scripts/setup.sh`
→ `scripts/teardown.sh` round-trip. Those shell scripts have no unit tests, so
run that round-trip against a throwaway project when changing them.

The unpublished dashboard has a separate path-filtered workflow. Changes under
`web/` run its Bun test suite and production build on pushes to `next` or `main`
and on pull requests targeting `main`. That workflow does not verify the
published package or replace the root release checks above.

## Keeping `verified` honest

Each harness profile carries `verified: { date, version }`: the vendor CLI
contract its capability declaration was last validated against. The `contract`
bench dimension reads it, so a wrong value is worse than none.

Never type it by hand. Record an attestation, then let the script write it:

```bash
bin/harn harness attest --yes          # one real turn per installed harness
bun run verify:contracts               # writes verified from the attestations
bun run verify:contracts:check         # report only; exit 2 when stale
```

The script refuses to write when an attestation contradicts a claim. That means
the claim is wrong, and stamping a fresh version over it would launder a false
statement into a verified-looking one. Fix the declaration, re-attest, then run
it again.

A harness with no attestation is skipped rather than guessed at, so its
`verified` keeps whatever it had and its `contract` row keeps reporting drift.
That is the correct state for a vendor CLI you cannot currently run.

## Adding a new command

1. Create `src/commands/<name>.ts` (or `<name>/index.ts` for larger commands) exporting a `register<Name>Command(program: Command)` function (Commander pattern).
2. Wire the registration in `src/commander.ts`.
3. Add a `*.test.ts` covering the command's surface, alongside the source (e.g. `src/commands/<name>.test.ts`) or under `tests/`.
4. Document the command at `docs/src/content/docs/cli/<name>.mdx`.
5. Include a changeset describing the addition.

## Product vs toolkit: where new code goes

Harnery's public surface has two tiers (see [ADR 0010](docs/src/content/docs/decisions/0010-surface-tiers.mdx)): the **product tier** (`.`, `./commander`, `./core/*`: the coordination layer) and the **toolkit tier** (`./lib/*`: supporting utilities for embedding hosts). Two things to know before adding an export:

- A `./lib/*` export must never import `src/core/`, directly or transitively. CI enforces this (`bun run check:layering`); if your module needs the core, it belongs under `./core/*` instead.
- New toolkit exports need demonstrated reuse: harnery's own commands use it, or more than one embedding host wants it. Utilities that serve a single host belong in that host's CLI, not here.

## Reporting bugs

Use the [bug report issue template](https://github.com/ryanjkelly/harnery/issues/new?template=bug_report.md). Please include `harn --version`, your Node + Bun versions, and a minimal reproduction.
