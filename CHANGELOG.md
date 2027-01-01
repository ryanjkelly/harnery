# Changelog

## 0.60.0

### Minor Changes

- 20ccf2c: Store closed event epochs compressed. The daily archive run rewrites each older epoch's `active.ndjson` as `active.ndjson.zst` after checking the copy, and removes raw hook payloads left in it, before it applies the age and byte limits. `ledger-v3 archives compact` previews the same step and `--yes` runs it. `events query` and `events recover-ready` read both forms. `events query --json` now reports `coverage`: the oldest event still kept and whether it reaches back to `--since`.
- 2ed0850: The `op` command can read and change an item's websites. `op item` shows them, `op items --website <text>` finds items by website address, and `op set-website --website <label=url>` changes one or more addresses in a single edit, with `--create` and `--dry-run`. The client gains `setWebsites`.
- dd7bfa6: A host can have its 1Password logins edited through the 1Password app instead of `op item edit`, which deletes a saved passkey, resets each website's autofill setting and reorders the websites. Set `editor` in the op host configuration to a `createDesktopEditor` that passes messages to the app's connector. `op set-website --order <label>` then puts websites in a chosen order, and a login the app cannot edit is refused unless the command has `--allow-passkey-loss`. Other kinds of item are still edited through `op`. The `op set-website` result now lists the edits under `changes` and the item's websites under `websites`, and `op set` no longer turns an existing concealed field into text when `--type` is left out.
- 28d0ce0: OpenCode sessions recover from a compaction in the middle of a turn, and their context use is recorded.

  - `agent-hook post-compact` returns a recovery briefing for the next model call, and `agent-hook context-recovered` confirms that the model received it. Without that confirmation the next prompt offers the briefing again. A compaction with a new id takes a new checkpoint, so one that failed no longer leaves an outdated one behind.
  - The end of an OpenCode turn records used and limit tokens as derived figures. When OpenCode's model catalog gives no limit, the record says so.
  - OpenCode's declared capabilities now include the end of a compaction and context use. The event ledger starts a new epoch at the first hook after the upgrade, and running sessions are restored in it. If Harnery 0.59.0 still runs in the same project, the two no longer replace each other's epoch, but upgrade every install: 0.59.0 drops events for subagents that the newer version recorded, and an OpenCode session that moves between the two versions stops being recorded.
  - `agent-hook stop-check` prints the Stop verdict for a turn that has not ended and writes nothing. Nothing calls it unless the OpenCode plugin's status-box pilot is on.

- cde667f: OpenCode 2.3.2 is now the minimum version. `harn run` refuses an older `opencode`, whose tool shells do not say which session they belong to, and `harn doctor` has an `opencode runtime` row with the executable on PATH, its version and the installed plugin build. Run `opencode upgrade 2.3.2` if it warns.
- 729762e: Agent activity is no longer published to a repository that strangers can read. Before sending presence, messages, the shared docket or feed, or joining the relay, Harnery asks the origin for the repository without your credentials and shares only when the host refuses. An unclear answer also stops sharing. `harn presence check-origin` shows the result, and a project can share anyway with `{ "presence": { "allowPublicOrigin": true } }` in its committed config.

  Earlier versions published task text and file paths to public repositories by default. If you used Harnery in one, run `harn presence refs` to see what is there and delete this machine's record with `git push origin --delete refs/harnery/presence/<machine>`.

- 9375451: A project can set `agents.worktrees` to `"deny"` so agents do not create worktrees beside a shared checkout. The agent hook then refuses isolated subagents and delegated tasks, threads with a worktree strategy, scheduled tasks created without a thread binding, and `git worktree add`. Prefix `HARNERY_ALLOW_WORKTREE=1` to `git worktree add` when a person asked for one.
- 28f7dfa: Codec's imagined lines now react to the moment an agent is in (starting, stuck, waiting, nearly done) instead of restating its current step. The reader's report check drops an unsupported purpose, recent result, next step or tag list and keeps the rest of the report, and it accepts a true statement that a failure has not been fixed.

### Patch Changes

- 719eae3: `devtools` and the Usage page show limits for an Antigravity account that is signed in only through the `agy` command. When its stored access token has expired, Harnery now asks `agy usage`.
- 3ca73fe: An agent that ends its session without `computer done` no longer leaves its browser tabs and window open. They close at once when the agent had declared its work done, and otherwise 30 minutes after the session ended. `computer done` now also closes the agent's only tab when its page moved to another address by itself, such as a sign-in page.
- c525d83: `computer done` no longer leaves an agent's window open when the Playwright server had dropped its session. The next call then opened a new tab and forgot the old one, which cleanup took for the person's. On Windows and WSL, cleanup now recognizes such a tab by its tab group and closes it.
- ae11b75: A Codec wall caption (`agents set-task --broadcast-title`) now stays until the agent replaces it or clears its task. Changing the task text used to delete it. When the task changes, the `set-task` result quotes the old caption and asks for a new one if it no longer fits.
- 727c2d2: Keep Codec’s imagined lines focused on what the agent cares about. The summary still reports errors even when their connection to the current work is unclear.
- f6f416c: Agents in a checkout that publishes a Codec wall are now asked for a `--broadcast-title` caption: in the turn reminder, and in the `agents set-task` result (`broadcast_note`) whenever the current task has none. A wall card without a caption says "No task description" instead of showing nothing or only the latest action.
- eabe84e: `artifacts delivery-card` links an HTML page to the files origin that renders it instead of the dashboard viewer, which showed its source. When operator presence is `mobile`, each file link uses a live tunnel that covers that file, and a warning on stderr names the command to run for any link that a phone cannot open.
- 8c83c2c: Harnery now matches a subagent's completion to the session that ran its tools, even when its first tool runs before the parent finishes recording the start. This lets the finalizer remove finished subagents from Codec and the active agent list. It also handles an interrupted start or a ledger rotation between start and completion.
- f0ca114: Starting a new event ledger epoch can no longer be broken by another agent writing at the same moment. A row could be appended after the old epoch was archived and before the new epoch's genesis event, which left the ledger invalid and refused every coordination write until a recovery. The genesis event is now committed before other writers are let in, and any other row waits in the queue until then.
- 62f6f82: `harn computer call launch_app` now keeps an argument with a space whole on Windows and WSL. The driver joined `additional_arguments` without quotes, so `--profile-directory=Profile 4` made the browser create a stray profile.
- c0083ad: `op` edits mask a field given the type `password`, and mask the old value of a concealed field that is made plain. Clearing the notes or an empty username no longer reports a failure. `op set-website` refuses the label `website` when one website carries it and another has no label, and a program parsed twice no longer repeats the first call's websites. A login edit that got no answer says whether the change may have been saved.
- 829e2aa: On a Mac, starting Antigravity no longer opens a "Keychain Not Found" window. `op` output masks a website address that holds a one-time-code secret unless `--reveal` is passed. A login edit keeps a website's autofill setting when the caller leaves it out, refuses an item whose category `op` did not report, and says the change may have been saved when the reply to a save cannot be read.
- 399d56e: The OpenClaw plugin starts a new event ledger epoch once the current one reaches the size limit (32 MiB unless `events.rotate_active_bytes` says otherwise). Its ledger used to be one file that grew without limit, which archive age and size limits never applied to.

  Events recorded for a session that was open across an epoch change are written under the plugin's own producer. They were held in the queue and never reached the ledger. A session that sat idle through an epoch change now has its end recorded instead of dropped, and a producer that finds a half-made epoch finishes it and keeps recording.

- 5cd07a1: `harn agents heal` and the other commands that can register a session no longer register the Cursor or Claude Code session that an OpenCode server inherited from the shell that started it. In an OpenCode tool shell only OpenCode's own session can be registered. A session chosen with `HARNERY_AGENT_COORD_SESSION_ID` is never replaced by an inherited one, in any shell.
- 943dae9: The OpenCode plugin puts each Harnery notice on the tool call it belongs to, including calls that overlap and calls made inside an `execute` script, and no longer hides a tool's output when it returned an empty content list. A turn whose closing reply could not be read is recorded as unknown instead of as missing the status box, a late turn end no longer clears the next turn's notices, and a session picked up after a plugin reload is announced as resumed. When an OpenCode turn skips a closing step, the next prompt now names the step. Session presence for OpenCode comes from T3 Code's own record of the session, never from an inherited `T3CODE_THREAD_ID`. Run `harn init --adapter opencode` to install the updated plugin.
- 20e03ae: The OpenCode plugin recovers from more of what can go wrong in a session, and reports more of what it sees.

  - A session start that timed out is sent again at the next prompt instead of being remembered as sent.
  - Everything a child session reports names the child and its parent, and tool events no longer claim a turn of their own.
  - A tool shell takes its session id from OpenCode 2.3.2 itself. The plugin no longer guesses it from the command text, and it removes ids inherited from the shell that started the server. A tool shell under an older OpenCode carries no session id.
  - After a compaction succeeds, the next model call gets the recovery briefing, even in the middle of a turn. A failed compaction, or a summary OpenCode only prepared ahead of time, does not count.
  - Notices from parallel scripts, or from a script that outlived an interrupted turn, go into the next model call once instead of onto a guessed result.
  - The end of a turn carries the context used, the model's context limit when OpenCode states one, token counts and cost.
  - The plugin log names the plugin build and the OpenCode version that loaded it.
  - `HARNERY_OPENCODE_STATUS_BOX_PILOT=1` turns on an experimental follow-up that asks once for a missed closing step before the turn ends. It is off by default.

  Run `harn init --adapter opencode` to install the updated plugin.

- 81d2faa: OpenCode sessions survive a replaced event ledger, and their turns hold the right tools.

  - When the ledger starts a new epoch, the next prompt, tool call or stop restores the session once, with its task, file claims, lifecycle state and running turn. Before, every later signal was refused and `set-task` and `status` failed until the session restarted. This restoring step no longer depends on full turn recovery, which stays off for OpenCode.
  - A session that ended stays ended. A child session is restored under its parent, and a child whose parent is unknown is not recorded as a separate agent.
  - Tool events are filed under the turn they ran in. OpenCode names the assistant message there, which used to put them in a turn that never started.
  - A prompt sent while a turn is running no longer closes or replaces that turn. `agent-hook prompt-delivered` opens a waiting prompt's own turn when OpenCode hands it to the model.
  - For every adapter, the task and claims are also restored when the first signal after the change is the result of a tool that started before it.

- 3801a8f: Commands run in an OpenCode tool shell now resolve to that OpenCode session, even when the OpenCode server was started from a Codex or Claude Code shell. When the shell names no registered session, Harnery reports no identity instead of another session's. `HARNERY_AGENT_COORD_OWNER` and `HARNERY_AGENT_COORD_SESSION_ID` still win.
- a8a7348: On Linux and macOS, `opencode run --standalone` now records the end of its turn. OpenCode stops the private server with a signal to its whole process group as soon as the turn ends, which used to kill the `stop` hook. Each hook now runs in its own process group, and the plugin finishes the events it has already received, for up to 2.5 seconds, before it unloads. On Windows hooks still share OpenCode's process group, so the end of a standalone turn may not be recorded there. Run `harn init --adapter opencode` to update the installed plugin.
- cde667f: OpenCode workflow runs now report what their steps cost, including runs that fail or time out. The figure is a minimum: helper sessions, titles and compaction are not in OpenCode's stream. A run whose steps all report 0 shows no cost, because OpenCode prints 0 for a model with no known price as well as for a free one.
- f19defb: OpenCode sessions in T3 Code no longer lose the thread title after one failed read of T3 Code's store, and a session still waiting to show its name block can move to the thread rename at its next prompt if nobody has renamed the thread. A rename made on another thread's T3 server is no longer taken for the session's own. OpenCode workers started with `delegate_task` are linked to the agent that started them, and command notes now give OpenCode agents the `execute` script instead of a tool they cannot see.
- 37ab2d6: OpenCode sessions hosted in T3 Code now put their agent name in the thread title, and OpenCode agents are asked on every prompt to close the turn with the status box. The plugin also delivers messages from tool hooks to the model, records whether the closing reply contained the status box, and registers sessions created before it loaded. Run `harn init --adapter opencode` to install the updated plugin.
- 20ccf2c: Hook signals still queued when the event ledger starts a new epoch are now recorded in that epoch. They used to move into the archive with the old one, so a session running many subagents at once could lose hundreds of tool events, and their raw payloads stayed on disk. A drain also no longer reads a queued file that is still being written, and counting the queue no longer parses it.

  A subagent whose start straddled an epoch change is recorded again. Its first event named a parent event in the closed epoch, so that event and every later one from the subagent stayed queued.

- 3938274: Codec and the broadcast wall keep showing an agent that is quiet but still has a turn or a background command running (ADR 0313). The stale sweep no longer removes the cache of an agent that is working, and OpenCode permissions that are approved automatically no longer show as "Needs input".
- 5e3216c: `ledger-v3 recover` now works when the failed epoch still has queued rows. It used to stop with `ready history validation failed` after recording a pending recovery, because it tried to judge the queue against the ledger that had failed. The queue is now archived untouched with the rest of the epoch.
- 85916c0: A native Codex child keeps its own identity after the event ledger starts a new epoch. A finished child that is resumed is refused with `ended_codex_child` instead of acting as its parent, and a child that is still running no longer resolves to its parent on its first command in the new epoch.
- 56b3515: The descriptions of the `harn-decide`, `harn-end` and `harn-computer` skills now say when to use each one and leave the procedure to the skill itself. `harn-computer` had listed its contents without naming when to load it.
- ccbce21: The semantic reader now reads ended sessions after every session still working. They previously shared the top priority group and could use up the hourly call limit on a busy day.
- 35285e7: The semantic reader's report check now accepts a true statement such as "No errors appear in recent events" when the evidence contains no failure. It previously rejected the whole report because it contained the word "errors".
- 60f10dd: On Linux with a systemd user manager, the semantic reader service now runs in its own systemd scope. A reader started from inside another service, such as a coding agent's app server, no longer stops when that service stops.
- e4c6fe5: Codec's imagined lines are now short spoken sentences from inside the moment. The reader's report check accepts a successful retry event as proof of a recovery outside the summary, lets a line react to that retry, and accepts a true statement that work is not blocked.
- 27ee42f: A tunnel keeps its public URL in two cases where it used to lose it. On Linux with a systemd user manager, the gate and `cloudflared` now run in their own systemd scopes, so closing the session that ran `tunnel up` or `tunnel reload` no longer kills them. When only the gate has died, `tunnel up` with the same options restarts the gate instead of replacing the whole tunnel.
- a14fe3c: On Windows, two agents starting at the same moment no longer fail with an `EPERM` rename error and go without a name. Writes to agent name, session and heartbeat-update files now wait up to two seconds for another process to let go of the file. Rebuilding the heartbeat cache and saving a journal edit do not wait yet.

## 0.59.0

### Minor Changes

- ab01078: Scale Codec summary calls with activity and subscription availability. Reserve calls for priority events, skip expired evidence, and reuse verified summaries across approved readers. Prompt version 5 keeps the instructions and schema stable and validates numbered citations against the original events.
- ab1ba80: Add `harnery/lib/agent-launch` CLI profiles for Claude Code, Codex, Cursor Agent, Antigravity and OpenCode: each declares its launch facts and read-only kind, builds its arguments (workflow, read-only, lean, images, JSON schema) and parses its reply, including usage-limit notices. `harn run` workers and the adapter catalog now build on them. Antigravity replies parse when agy prints a line before the JSON, refused tools are read from `denied_actions`, and a model id that already ends in an effort no longer gets a second `--effort` (a conflicting pair is refused before launch). The billing probe moves to `lib/agent-launch` (`probeBilling`), honours `CLAUDE_CONFIG_DIR`, finds the standalone Antigravity CLI sign-in, and probes one account when given that account's launch environment.
- 48cdcee: Improve agent CLI ergonomics and coordination housekeeping:
  - `artifacts list`: omit 7-day `recent_deletions` by default (opt in with `--deletions`; count stays in `meta`), sort newest first, and add `--limit`, `--classification`, and `--slug`.
  - `decision search`: add `--limit` (default 50; `0` for all), `--open`, `--status`, and `--tier`.
  - `journal`: add `--limit` and `--name` to `journal list`, archive fallback and `--archived` to `journal read`, and a new `journal search <query>` command across active and archived journals.
  - Normalize optional `agent-` prefixes across `agents show`, `agents wait`, and `journal` peer lookups.
  - `files url`: automatically select a live tunnel when operator presence is `mobile`, with `--local` to override.
  - `stale-sweep` / `reconcile`: observe silent open V3 generations lacking a heartbeat cache file and prune empty released `.set-task-leases/*.lease` directories.
  - `events latency` & `events query`: add `--since`, `--until`, `--session`, `--limit`, and `--full` to `events latency`; accept agent names in `--session` and opt-in `--epochs` on `events query --json`.
  - Render unparented top-level sessions as `none` in `agents show` and `agents status --full`, include the `id` column in `schedule list`, flatten multiline labels in `admission run`/`history`, and compact standalone `harn --help` with `--help --all` for full descriptions.
- 5ec4311: Allow locally approved subscription readers to provide Codec summaries when the preferred reader is unavailable. Every attempt shares the hourly limit. Usage reports identify which reader handled the request.
- 08f2857: Add accessibility and enlarged-text checks to `harn browse`. `--check-a11y [selector]` runs the WCAG 2.x A/AA rules with the bundled engine (labels, alternative text, page language, ARIA, contrast, target size, zoom locks), reports each violated rule with its impact and elements, and fails at a chosen `--check-a11y-impact`; `--check-a11y-best-practice` adds heading-order and landmark rules. `--text-scale <factor>` enlarges text after load, through the browser default font size (`--text-scale-source browser`) or the operating-system text scale (`os`, honored only by pages with `<meta name="text-scale" content="scale">`), so every later check and the screenshot see the enlarged page. `--check-text-scale [selector]` reports the text that did not grow, the root font size before and after, and the meta tag. Both checks annotate screenshots and have `-fail` flags. A bare `--check-hit` now checks the whole document instead of running nothing.
- 74297ad: Add `harn browse --session-storage <file>`: restore the page origin's sessionStorage from a JSON file before any page script runs and save it back on close. Chromium never keeps sessionStorage in a persistent profile, so a page that keeps tab state there (a chat session, a wizard step) used to start over on every run even with `--profile`.
- 9050654: Use `browse handoff` to give a person temporary control of an isolated page from a phone. The link works for one tab, and the caller can wait for completion or revoke it.
- 9965409: Stop the browser's "controlled by automated test software" notice from getting stuck. After the desktop driver disconnects, or an attach fails, `computer` cancels "Allow remote debugging?" prompts whose program has left, and reports a notice that is already stuck. `computer browser open` now refuses while the Playwright driver works in that browser, because it can stop the person with that prompt; `--debugging-port` runs it anyway.
- 55cc2de: The semantic reader can write a short fictional monologue for a working agent. Codec labels it "Imagined" and keeps it separate from the task and incident report. The reader uses its existing evidence and model call.
- 6ddfd46: Codec keeps the most recent unresolved failure in the reader’s evidence and shows when the same operation succeeds on retry. Confirmed empty searches no longer trigger error alerts. The semantic service reports how often summaries cite a recorded cause, how long that took and which replies it rejected. The soak report reads recent log entries first and flags incomplete coverage.
- f86147e: Broadcast live Codec activity from an opted-in machine to a private HTTPS receiver. A standalone viewer shows portraits and Director handoffs. Use `agents set-task --broadcast-title` to supply a caption that viewers may read.
- a8b1d61: Add `--read` and `--selector` to `fetch`, plus `assessSparseScriptedHtml` in `readability`, so `fetch --read` extracts HTML to markdown in one step and flags sparse scripted shells with a browser escalation hint (`webview` / `browse`).
- d831071: `fetch --read` and `read` now refuse responses that are not page content (ADR 0283). Binary bodies (PDF, Office files, ZIP, gzip, images) fail with `binary_content` and a hint to save them with `fetch -o`. `fetch --read` reports bot challenges (`fetch_blocked`) and HTTP 4xx/5xx statuses (`fetch_http_error`) with exit code 1 instead of printing them as content, and names `browse` as the next step without opening a browser; `--json` still prints the result with a `blocked` field. Text bodies are decoded by their declared charset (`Content-Type`, then `<meta charset>`, then UTF-8) in `fetch`, `read`, and `lib/http` text mode. Extraction replaces inline base64 images with their alt text, uses the largest `srcset` candidate, and falls back to the body with page chrome removed when Readability finds no article. `lib/http` exports `decodeTextBody`, `detectBinaryContent`, and `assessBlockedResponse`.
- c831d32: Add a project-configured publish check for presence, mail, docket, and feed. Set `presence.publishCheck` (an argv array) in `.harnery/config.jsonc`, and every outbound payload goes to that command on stdin as `{ "schema": "harnery.publish-check/v1", "kind", "payload" }` before it is pushed to a `refs/harnery/*` ref or sent to the relay. Exit 0 publishes; a non-zero exit, a timeout (`presence.publishCheckTimeoutMs`, default 5000, clamped to 500..15000), a missing command, or an invalid value publishes nothing and reports `publish_guard_blocked: <reason>`. Only the project file can set or remove the check.
- 203baef: Update Harnery's own instructions automatically. After an upgrade, the first session start moves the `AGENTS.md` block, the `harn-*` skills and the Cursor rule to the installed release's wording, so `harn init` is no longer needed for that. Edited, uncommitted and claimed files are left alone. Set `instructions.autoRefresh` to `false` to turn it off. The block is also about half its former length.
- 0182ee5: Give each agent its own browser window for Playwright tabs on Windows and WSL. A session's first `computer call --driver playwright` opens a window on the display agent windows use, shows the agent's current tab in it so clicks and screenshots work, and returns the front to the person's window. `done` closes the tabs the agent worked in and then the window, and leaves both open when the person has a tab there.
- f48ddaa: Add query-focused budgeted excerpt extraction (`--query` / `--max-chars` and `extractQueryHighlights`) to `read` and `fetch --read`, add fixed-harness provider benchmarking (`--bench` / `--providers`) and the `./lib/web-search` toolkit export, and align the Exa provider request payload to `contents: { highlights: true }`.
- 47b6021: Stitch React streaming SSR chunks (`$RC` / `$RS`) in `htmlToMarkdown` (`read`) before Readability and selector extraction, and add built-in browser TLS/HTTP2 impersonation (`--impersonate` / `--impersonate-profile`, backed by optional `wreq-js` with a `FetchTransport` host override hook) on `fetch`.
- 1275744: Remove `harnery/lib/headless`. Start agent CLIs through `harnery/lib/agent-launch` instead: `cliProfile(id)` builds the arguments and reads the reply, `buildAgentEnv` builds the environment for a named profile, and `runAgent` runs the process. `whichBin`, `claudeMcpLaunch`, `CLAUDE_NO_MCP_ARGS` and `CLAUDE_NO_CONNECTORS_ENV` moved there unchanged.
- ad7cbad: Let a scheduled job run a worker that can change files. Set `agent.access` to `"full"` and enroll the job on each machine; jobs stay read-only otherwise. A job can also list accounts to try in order (`agent.accounts`), cap its turns (`agent.max_turns`), and limit how late a missed run may start (`catch_up_minutes`). Two runs of the same full-access job cannot overlap, and a run that leaves uncommitted files is reported for attention.
- 7f4d444: Use `schedule add --skip-project-docs` for a read-only Codex judge whose prompt and evidence are self-contained. Existing jobs keep loading project instructions unless you set `agent.project_docs` to `false` and enroll the job again.
- e98d391: Add `strays`: list changed or untracked files that no live agent claims (read-only, 48-hour default window), discard named paths reversibly into a 7-day `stray-hold` artifact with `--yes`, and preview or apply `strays restore <hold-id>`. Nothing is ever committed automatically.
- e842c4a: Embedding applications can supply short-lived exact addresses to their Cloudflare tunnel gates. Each gate checks the provider on demand and keeps the original path restrictions.
- 59eb8c8: Add `devtools pick`, which names the same-family T3 Code provider instance with the most room for the next helper batch, and session reminders (session start, prompts, Claude Code subagent launches) when the session's own account is tight and a sibling is clearly better. Hooks read a cached snapshot saved by `devtools`, refresh it in the background when old, and never block. `HARNERY_ROUTE_SKIP=1` turns the reminders off.
- a31786a: Add `harnery/lib/usage`: a shared record of the usage limits launches hit, keyed by account and pool, applied by accountRoom and shown on the usage page.
- 94ef679: Add `web-search <query...>` command supporting hosted search APIs (Brave, Tavily, Exa, Serper), SearXNG (`HARNERY_SEARXNG_URL`), and a zero-config DuckDuckGo HTML fallback over Harnery's built-in TLS-impersonating transport.

### Patch Changes

- f54686d: `admission` measures its wait for memory pressure with a clock that system time changes cannot move. A host that reset its clock during the wait could end it early.
- 7e1f5d4: Account discovery finds a standalone Antigravity CLI sign-in (`~/.gemini/antigravity-cli`). A new `lib/agent-launch` helper turns a chosen account into its launch environment; for Antigravity it builds a private, swept temporary home holding a `0600` copy of the sign-in, offered only to read-only launches without a shell.
- 120898c: Correct the backup help and recovery guides to explain that snapshots exclude active and archived event ledgers by default. The files selected for backup stay the same.
- 32a6cb1: Recognize the 1M-token context windows of Claude Opus 5.6, Sonnet 5.6, Fable 5.1, Fable 5.2 and Haiku 5.5, so sessions on those models report how full their context is.
- 9fd0f93: Read Claude Code's cached `remote-settings.json` as the highest-precedence managed policy source in `harn permissions`, and align Windows `~/` expansion in `autoUpdate.watch` with `USERPROFILE` / `os.homedir()`.
- 4aaa156: Codec can identify common failures across tools and commands, including nested errors and failed HTTP requests. When the cause is unclear, the card distinguishes a bare exit code from missing or unrecognized error details. Raw diagnostics stay private.
- e876ed3: Codec now shows the reason a command or tool failed on the card and in Theater. It keeps unresolved errors visible and distinguishes empty searches from failed commands.
- 3664321: Codec can explain why the browser guard refused a script and when a document failed a metadata check.
- 0202d2f: Codec now prompts the reader to imagine a detail the agent might be thinking about. This gives working portraits more varied lines while keeping the task recognizable.
- e00aac8: Codec varies the imagined dialogue on working portraits. Routine activity gets observations, reminders and asides. Questions need a cited puzzle or obstacle.
- 9ec9bb5: Recognize standard operation timeout messages across commands and tools.
- bb4ed6e: Codec lets the work determine when an imagined thought takes the form of a question. A puzzle in the latest work description, a missing file or an unresolved timeout can now support one.
- 51da1f2: Check Claude sign-in before requesting a summary and let Haiku finish structured replies. Pause a failing reader across sessions so other readers can still use the hourly allowance. Commands can report known failure reasons and exit codes to Codec without sharing error output.
- 9a71fec: Let Codec portraits ask questions during ordinary work and express emotion in imagined lines. Distinguish browser text waits from request timeouts without recording page text.
- e9712b5: Codec now shows shell exit codes and recognizes missing browser tokens, firewall blocks, unknown query names and Python key errors. The recorder reports these failures with fixed labels and validated exit codes. Command output stays private.
- 8d9218d: Codec asks for five to ten words of imagined dialogue and lets the reader choose how to start each line.
- 8910440: Codec's imagined lines now describe what the agent is working on. The reader can use the agent's two most recent work descriptions to name the current step. It skips generic tool chatter and keeps evidence numbers out of the dialogue.
- 254f658: Resolve a native Codex child shell to its own live thread when its transcript confirms it inherited the parent session ID. This prevents the child from blocking its own commit while preserving independent file claims.
- db64248: Use the parent's open delegation to identify a native Codex child on its first shell command, before the transcript path is available. The delegation must match the child's current generation.
- 2bbcf68: Refuse to use a parent's task and claims when Codex resumes a completed child without a fresh delegation and the child's recorded rollout confirms that parent.
- a2ae484: Avoid false usage-limit detection on exit-0 agent replies when a non-empty answer is present (ignore stderr transcripts that quote limit phrases, and skip limit-notice matching on answers of 400 characters or more).
- 8fa18cf: Distinguish an unanswered `computer` daemon status probe from a stopped daemon (ADR 0287): raise Cua driver `status`/`stop`/`get_config` timeouts to 45 s and startup polling to 60 s with backoff, check recorded daemon pid liveness on unanswered probes to report "running but slow to answer" or "unknown" instead of "stopped", refuse to spawn a duplicate daemon with `computer_daemon_unresponsive` when status goes unanswered without a live recorded process, eliminate the redundant pre-start status probe, and refresh the desktop lease after `ensureDaemon`.
- 022f1b1: The harn-computer skill now says what to do when a page stops responding in a hidden Playwright tab: never bring the tab forward with `browser_tabs` select, which puts it in front of the person in their own window; close the tabs and open a window of your own with `computer browser open --driver cua --debugging-port`, which goes where `computer window` places it.
- e603f1e: The harn-computer skill now tells agents to open a password manager's edit view before saving or updating a login, because its save dialog may not show which item is selected, and to confirm checkboxes, radio buttons and selections with a screenshot before submitting.
- e381eba: Credential pull scripts now get five minutes instead of one before they are stopped, because a script that reads many items, or waits for a person to approve the password store's prompt, can pass a minute. A pull stopped by the limit now says it timed out; before, it failed with only the script's last output lines.
- 4fc11c4: Require agents using the computer skill to verify a CUA click target in scrollable lists and pickers against a fresh screenshot before clicking. Stop the sequence if the click opens an unexpected screen.
- ed4c11d: Clarify where to check who controls the desktop in the computer skill.
- b8a65e1: Report a signed-out default Claude/Codex folder as info in `doctor` when another enabled T3 Code profile for that adapter is signed in on the machine.
- da50bd8: `doctor` now names the sign-in folder it checked when an adapter CLI has no stored login (for Claude Code, `$CLAUDE_CONFIG_DIR` or `~/.claude`), and `probeBilling` reports it as `loginLocation`. A machine with several accounts can otherwise show a missing login for the shell's default account while agent sessions run on another.
- 537c64f: `events query` no longer loads every retained event into memory. Each epoch is read line by line and keeps only its counts or its newest `--limit` rows, then the epochs are merged. Output is unchanged. On a 990 MB, 31-epoch history, peak memory for `--limit 1` and `--count-by type` drops from about 740 MiB to under 100 MiB, and both queries finish about 10 to 20 percent faster. `--limit 0`, and limits above 1,024, still sort every matching row. Day and hour groups reuse one date formatter per time zone. The new `queryEventHistoryV3` function in the history module answers a query this way.
- 40b85c4: Tool hooks now fingerprint each input only in the event producer and skip building unused output summaries. Ordinary tool calls defer loading account routing and backup code. The same safety checks run before the tool starts.
- ed98771: `op create` now maps a Login's `username`, `password`, `website` (or `url`) and `notesPlain` labels to 1Password's built-in fields. The password is saved concealed in the field browser extensions fill, and the website becomes the item's primary URL. Before, a Login's password was saved as a plain text field that `op item` printed unmasked.
- 917a3dc: Avoid reading all session history when the OpenClaw worker has verified every turn and tool result. Incomplete sessions still use the ledger to check for missing events.
- 055b544: Update LinkeDOM to use a patched CSS selector parser when reading HTML. Use the same parser for SVG optimization in the documentation build, and update Vite, Rolldown, and semver to security patch releases.
- 0b702e1: Find the Playwright Extension's connection token after Chrome compacts it into a compressed storage table, so `computer` keeps using the driver that needs no approval click. The computer skill now tells agents to keep one attached window instead of reopening it, because each new attach can make Chrome ask the person again.
- 0956c1b: `qa-run` review mode now captures pages taller than the tile budget. A context whose reservation the global budget had already capped no longer refuses capture with "Fresh native capture coverage exceeds the reserved tile budget"; it captures within the same tile count and reports its uncovered intervals. A reservation that covered its whole page still refuses a fresh page it cannot cover, required scopes remain a floor, and a band with a gate hit may not newly drop out.
- 4f1d526: Open the delegated child session and turn when another hook processes a queued subagent start. This keeps the child's first command from running under its parent's identity during contention.
- c10b299: Skip the historical lease scan when the OpenClaw recorder confirms that every lease was released. A worker crash or an incomplete shutdown still triggers recovery.
- 4026334: Resume best-effort diagnostic logging after an interruption leaves zero bytes after the last complete JSONL record. Harnery verifies the previous records and keeps a private copy of the entire file before removing the padding. Other partial records still require inspection.

  On Windows, recovery opens a separate write handle and checks the file identity again before trimming the padding.

- 56f6f4c: Share the current session's reported model, provider, harness version, effort and speed with remote Codec panels. A late model report stays available after the corresponding event leaves the recent activity window.
- 1391122: Check the requested account and model before advising on Codex and T3 helper launches. Both the picker and the hook now account for recent usage limits until reset or a newer live reading.
- 18111d4: Routing accounts work without T3 Code: `headlessAccounts` falls back to an account's own discovered sign-in folder (Claude config directory, Codex home, Antigravity ACP or standalone `agy` store) when no enabled T3 Code instance signs in to it. Enabled instances stay preferred, and stores inside a disabled instance's folder are skipped.
- bd92186: `harn run` workers keep `CLAUDE_CONFIG_DIR` and `CURSOR_CONFIG_DIR`, so a worker runs on the account its session uses.
- 0ea269d: Record the model when a later hook first reports it or the model changes at the same effort. Claude Code can also supply the model and speed from its assistant response at the end of a turn.
- d4cc597: Save the verdict of a sampled page review without reusing its decisions in later runs. Preserve the sample marker when a signoff finds a defect so the captured coverage survives a second review.
- 2737d6a: Use Haiku 5.5 for Claude Code semantic readers and GPT-6 Luna for Codex semantic readers.
- 2944703: The semantic layer launches its readers through the shared launcher in `lib/agent-launch`: an isolated environment with no API keys or secrets, process-group timeouts that stop everything a reader started, and Antigravity replies that parse when a notice line precedes the JSON. Scheduled jobs admit only a CLI whose read-only mode is an OS sandbox, and refuse a tool-restricted CLI with a message that says so. Antigravity's Gemini quota windows no longer gate its Claude and GPT models, and its Claude/GPT windows no longer gate Gemini.
- 66fb3f7: Detect mobile vs office presence directly from T3 Code's `creationSource` metadata (`mobile` / `web`) in `~/.t3/userdata/statev2.sqlite` on turn start across all adapters, ignoring delegated and automated turns and falling back to prompt-text heuristics outside T3 Code.
- 01c79bd: Keep a T3 Code thread's title when an earlier session renamed it through a tool proxy. Hook parsing now reports calls made through T3's `tool_call` proxy and Antigravity's `call_mcp_tool` under the tool they run, and `agents set-task` falls back to T3 Code's own record of a renamed thread title when no session memory confirms one.
- abc7692: `harnery/lib/usage` no longer imports the usage reader for its tool-name type, so a host app can type-check the limit record alone; `lib/exec` accepts a plain environment map under a host's stricter `ProcessEnv` types.
- 865aab8: Launch Windows npm `.cmd` shims that wrap a native `.exe`/`.com` binary (such as npm-installed `bun`) directly instead of passing the executable to `node`, and resolve non-Node `_prog` runtimes from script shims.
- 81fe284: Use native `kernel32.dll` process probes (`GetProcessTimes` and `CreateToolhelp32Snapshot`) under Bun on Windows instead of spawning `powershell.exe` and `ps` on every hook and pid-map check, match `.exe` adapter names in anchor selection, and skip redundant `git rev-parse` spawns during coordination-root resolution in plain repositories.
- 1779498: On Windows, `computer install` for the Playwright driver runs npm's own script through Node instead of spawning `npm.cmd`, which Node and Bun refuse without a shell (EINVAL). `doctor` also finds Playwright browsers in `%LOCALAPPDATA%\ms-playwright`.
- 6418841: On Windows, Harnery now creates temporary Antigravity sign-in copies and browser session storage files with access restricted to the current user. The writer uses Windows PowerShell to verify access before writing. If an existing temporary account folder is shared, the launcher stops before cleanup. Set `XDG_RUNTIME_DIR` to a fresh writable directory to use a new private folder.
- 03fdf40: Stop Windows servers by their verified process ID and skip the unsupported process-group signal.
- f423b78: Stop retrying an explicit usage-limit refusal within a workflow. Queued jobs on the same adapter and quota pool skip launch until the reset, while other pools and adapters can continue.

## 0.58.0

### Minor Changes

- 7799a69: Add first-class Google Antigravity (`antigravity`) adapter support across the adapter registry, Event Ledger V3, hook wiring and runtime translation, headless workflow spawning, CLI commands, and web dashboard (ADR 0074).
- bb6745a: Add Google Antigravity usage and quota support to `harn devtools` (and the dashboard Usage and Tools pages). Discovers local Antigravity ACP account stores, reads 5-hour and weekly quotas for Gemini and third-party model pools plus plan tier from Google Cloud Code Assist (`retrieveUserQuotaSummary` and `loadCodeAssist`), and falls back to an in-memory Google OAuth2 refresh when a 1-hour access token has expired without writing back to disk.
- 31f270c: Every schedule record can now carry `work`: what it runs. OS timers give each systemd `ExecStart=` line and crontab entries their command text; T3 Code tasks and Codex app automations give their prompt, model and effort. One shared secret redactor masks anything that looks like a password, key or token as `‹redacted›` before the text enters a record, and `work.redacted` says when it did. A Harnery job's commands and agent moved from `job` into `work`; `job` keeps enrollment, owner, limits and the newest run. Environment variable values, inbox text and webhook secrets are still never read.
- c0d0485: Name the agent behind a commit in progress. The pre-commit hook records which session is committing until `post-commit` clears it, and the new `agents git-activity` command lists those commits with the repository, elapsed time and the build slots the session holds. Admission holders now record the queueing session (`instance_id`, `agent`), and `admission status` prints `label (agent-Name, pid N)`. Finalization refusals name peers whose commits are still running in an affected repository, and `agents status --end-turn` issues the box with a warning, instead of refusing, when the only findings are freshness findings that every affected repository's in-progress peer commit explains. Findings about the session's own work still refuse. See ADR 0279.
- 10f142b: Keep a private, redacted excerpt of each failed tool call's input and error for 14 days, and show it in `harn events query` with the file or target each call named. The event ledger itself still stores no tool text.
- df3cf94: A Harnery job's schedule record now carries `job`: its gather commands (argv as written, environment variable names only), its judge agent with the full prompt, its enrollment state here, owner, limits and newest run. `harn schedule show` prints them in plain words. The separate `harnery` object on `schedule show --json` is removed; read `record.job` instead.

### Patch Changes

- a41576c: `browse --login` under WSL clears the sign-in profile's saved tabs before it opens the window. The profile continues where it left off so browser-session cookies survive, and each headless run on it added a blank tab to the saved session, so the window opened with every tab from earlier sign-ins. Cookies are untouched.
- 9711ccf: The Claude Code, Cursor, and generated Cursor rule turn-ritual text now tells agents to write their whole answer after the end-of-turn status call, in the same final reply as the status block. Surfaces that fold every message but the last no longer hide the answer behind a status-only final message.

## 0.57.0

### Minor Changes

- 6d648ee: Add one feed of agent messages and journal entries. `core/feed` reads a machine's inbox histories, outgoing mail log, and journals into a single time-ordered list, and the dashboard shows it on a new Feed page. With `feed.share: true` in the project config, each machine also publishes its last three days of items to `refs/harnery/feed/<machine>`, so every machine's Feed page includes the messages and journal entries that stayed on other machines (ADR 0274).
- e928c91: Open agent windows out of the person's way. `computer displays` (`--json`, `--cached`) lists the desktop's displays with their bounds, work areas and scale, and Harnery reads them fresh when an agent newly takes the desktop lease and whenever it opens an agent window. `computer browser open` now places its window onto that display before it attaches and shrinks it afterwards, by default at the smallest size the browser allows in the bottom-right corner of the secondary display, and reports the display and final frame; a program launched through a driver's launch tool is moved to the same corner at its own size, cut down only when it cannot fit. A project sets the default under `computer.agent_window` (`display`, `corner`, `width`, `height`, `margin`, `move_apps`), and each person may set their own with `computer window`, whose fields win. Placement never fails a command: when it cannot place a window, the window stays where the system put it and one line says why.
- d6132f9: Let a person allow agents to attach to their running browser and work in its tabs (`computer browser-attach on`, where the project sets `computer.browser_attach: true`). Harnery then starts the Cua daemon with its existing-profile grant, `computer call` refuses an attach while the setting is off, and the attach waits for a quiet keyboard and mouse like other foreground actions. `computer status` gains a `browser:` line. The pinned drivers move to Cua Driver 0.49.9 and agent-desktop 1.3.1.
- 1cab6aa: Keep agents in their own window of the person's browser. `computer browser open [url]` opens a new window in the person's front-most Chromium browser, attaches and binds it, and prints the ids the driver's browser tools need; `computer browser close` ends the agent's browser sessions and closes its windows, and `done` and `lease release` do the same. `computer call` now refuses (exit 4, nothing sent) a bind of a window the agent did not open unless `--person-window` is passed, a target it did not bind, typing into a password or code field, a click after typing without a fresh read of the tab, a click while a password manager's offer shows, and a `run_script` program that names browser tools. `call` also starts an expired driver session again and retries once, `call` and `up` restart a daemon whose version is not the pinned one, and `status` lists agent browser windows that are still open.
- 0558893: Add `agents handoff <path>... --to <name>` and `agents handoff accept <path>...`. A session can offer claimed, dirty paths to a named live peer; once the peer accepts, the paths leave the sender's end-turn dirty-file check and join the receiver's, while the sender's own commits must still be pushed. Both steps are recorded as a new additive `coord.handoff_changed` V3 event. Finalization refusals now name peers that also hold a dirty path and print the handoff command, the edit and commit guards name it beside the bypass variable, the receiver's status box shows waiting offers, and `agents lifecycle done` releases claims on clean paths itself.
- 5da6e85: The credential toolkit (`harnery/lib/creds`) no longer assumes 1Password. A host can pull a source in code instead of through a script: leave out `script` and register a function under `hooks.pull[key]`, which writes the source's files and throws with a safe message on failure. `CredsHostConfig.store` names the password store in help, messages and the missing-tool error, and defaults to 1Password, so existing hosts see no change. The engine's `op` dependency is now the narrower `CredentialStoreClient` (`detectOp` and `getItemFields`), which Harnery's 1Password client still satisfies.
- 530105e: `devtools` now reports every Claude Code, Codex and Cursor account signed in on the machine, not one per tool. It finds stores under `CLAUDE_CONFIG_DIR`, `~/.claude*`, `CODEX_HOME`, `~/.codex*`, the Cursor CLI and IDE, CLI Proxy API auth files and, under WSL, the Windows-side homes, and groups copies of the same account. Each account's usage comes from the first source that answers: its stored token, `codex app-server`, a CLI Proxy API server (configured with `HARNERY_CLIPROXY_URL` and `HARNERY_CLIPROXY_KEY`, `~/.config/harnery/cliproxy.json`, or a desktop app's saved setting), then the last local snapshot. The report shape changes: each tool gains `accounts[]` with `source`, `stores[]`, `stale` and per-account quota, and the tool-level fields describe the first signed-in account. Cursor accepts the IDE's opaque token and prefers the CLI token through `api2.cursor.sh`. Codex now reads live usage from its usage endpoint. `devtools doctor` probes each source once per tool. Harnery never refreshes a token.
- 9563539: `devtools` now reports each account's available limit resets (`resets[]`: kind, label, count left, expiry), read in the same Claude Code usage call and from Codex's reset-credit endpoint after a successful usage read, with the usage response's count as a fallback. Live reads are recorded to a local usage history (`~/.cache/harnery/devtools/history.jsonl`, pruned after 35 days), and each quota window, plus Cursor's percentages, gains a `recent` burn rate with up to 24 trend points. `enrichFromApi` takes `history: false` to skip the history. `devtools doctor` also probes the Codex reset-credit endpoint, and the table output lists resets and recent rates.
- abd67b7: Add `agents.gitSyncOnEndTurn` (project-only, default `false`). When it is on and the only end-turn findings are that the checkout is behind its upstream or a submodule checkout trails its gitlink, `agents status --end-turn` runs `agents.gitSyncCommand` once with a two-minute limit, repeats the full check, and reports what the sync brought in on a new `sync` row. Owned dirty or unpushed work, diverged submodules, and failed or incomplete syncs still refuse. When the Stop remediation cap lets a turn end, Claude Code now shows the person a `systemMessage` notice, and the session's next prompt tells the agent which rule went unmet, to fix it, and to tell the person in one plain sentence. Every finalization refusal now leads with one plain sentence and the exact command to run.
- 492e26f: `files url` can start the dashboard when it does not answer. Set `files.start_command` (an argv array) in `.harnery/config.jsonc`, and optionally `files.start_timeout_seconds` (default 600). The command runs once under a start lease, so concurrent callers start one server, and `files url` waits for the dashboard to report this repository before printing the link. On failure or timeout the `dashboard_unreachable` error names the command and its log. `--no-start` skips the start.
- 66c84b9: Hold foreground desktop actions until the person stops typing. A foreground action brings an agent's window to the front and sends real keyboard and mouse input, so anything the person typed at that moment landed in the agent's window. `computer call` now reads how long the keyboard and mouse have been quiet before it sends one, waits for a short quiet period, and exits 5 with nothing sent when the person stays busy. `computer.foreground_quiet_seconds` (default 3, 0 turns it off) and `computer.foreground_wait_seconds` (default 60) tune it. Background actions are not delayed.
- 11e95c5: Link workers started through a client's delegate tool (T3 Code `delegate_task`) to the session that delegated them. Each side records a fingerprint of the shared thread id; a link pass writes `agent.started`, so delegated workers share their parent's claim and commit group, and `agent.completed` when they end or finish, so the finalizer ends them (ADR 0268). Adds the `agent.delegation_keyed` V3 event.
- 7ad4e67: Add a machine-local config layer and a setting for remote peer detail. `.harnery/config.local.jsonc` is merged on top of the committed project file, field by field, so one machine can lower a project value; admission settings now read the project file plus this file. Values that guard a trust boundary stay project-only. `harn init` git-ignores the file when the host does not already, and `harn doctor` names the keys it overrides. `presence.remote_detail` (`full`, `summary`, or `off`; env `HARNERY_PRESENCE_REMOTE_DETAIL`) controls how much of other machines' sessions reaches agent context; `full` now caps remote rows at ten across all machines. The SessionStart peer table now folds stale and not-yet-named sessions into `+N more` and never prints `agent-unknown`.
- e928c91: Add `machine specs` (and `machine` alone) to describe this machine: OS and build, CPU and cores, memory, GPUs with video memory, local disks, displays, Bun and Node versions, and under WSL a separate Windows host block. The description is recorded once per machine in `machine-specs.json` beside the user config and probed again only when a read finds it stale: another boot, another Harnery version, another record format, or older than `--max-age` (24 hours by default). `--refresh` probes now, and `--json` prints the record with memory available and disk free measured at read time. A section that cannot be read is listed under `errors` instead of failing the command, and the record never holds serial numbers, network addresses, user names, home paths, or the hostname.
- f861912: The OpenClaw plugin accepts `excludeAgents`, a list of agent ids it never records, even when `agents` is empty and every other agent is recorded. Use it to keep the prompts of an agent that handles personal data, such as a customer-facing assistant, out of the Event Ledger.
- 0bc2102: Add a plain end-of-turn status for readers who do not read code. Set `agents.statusStyle` to `"plain"` (project, user, or machine-local `.harnery/config.local.jsonc`; `HARNERY_STATUS_STYLE` overrides) and `agents status` prints at most three everyday lines instead of the box: what the agent is working on and whether it is in progress, waiting, or finished; how many other agents are active, with a warning only when one holds a file this session touched; and a "Heads up" line for anything the box would flag. `--full` lists every fact on its own line. The Stop hook accepts the plain paste with the same structural checks as the box. The default stays `"box"`.
- fe33f8d: `computer` gains a third pinned driver, `playwright`, that works in background tabs of the person's running Chrome through the Playwright Extension (ADR 0276). `install --driver playwright` installs a pinned `@playwright/mcp` with `npm ci`, the server runs with the desktop's own Node, and each agent gets its own session and tab group. Its calls leave the desktop lease free except a session's first, the driver refuses typing into password and code fields, a click after typing until a snapshot, and unchecked scripts, and `done`, `lease release` and `browser close` close the agent's tabs. Drivers can now declare `usesDesktop: false`, refuse a call through `checkCall`, and end an agent's work through `endAgentWork`.

  The `harn-computer` skill routes a request for the person's own signed-in browser straight to the Playwright driver, and covers looking up its tool arguments, hidden elements, the narrow tab, loading pages, tab reuse and subagents sharing a tab group.

- b0256ee: Expand a leading `~/` and `{uid}` in project finalization roots before resolving paths or checking Git repositories. Skip roots requiring a numeric user ID on Windows, and report unknown tokens as doctor warnings while leaving them literal.

  Report scheduled backup setup in doctor using the existing local prerequisite inspection. Missing setup produces an informational runtime finding that never fails doctor; complete setup produces an ok finding, and projects without a schedule get no backup setup line. JSON summaries include the info count.

- e3e0135: Add `presence pin <mobile|office>` and `presence unpin` to control automatic mobile/office detection. Pinned records stay unchanged by prompt detection. `presence get` now reports state, source, and pin status in plain output and includes `pinned` in JSON. Scripts that compared the plain output to a state should read the JSON `state` field instead. `presence set` remains a one-shot change and removes any pin.

  Infer mobile from curly quotes only in a single paragraph of at most 400 characters after removing fenced code and quoted lines. Longer or multi-paragraph pasted prose preserves the current state. Straight quotes still infer office at any length, and the existing short trailing-space rule remains unchanged.

- ebb12f9: Add `presence refs` to inspect cross-machine presence, mail, and docket refs on origin, and `presence refs prune` to preview retiring refs older than 30 days. Explicit deletion protects this machine's refs, recent commits, unreadable mail, and undelivered messages unless mail deletion is requested. Each exact deletion checks that its inspected commit is still current, reports failures, and continues. Presence fetches remove local copies of refs deleted from origin.
- ce3b923: Add `harn schedule`. `harn schedule list` shows the schedules held by T3 Code, the Codex app, systemd timers, crontab and agents' tool calls in one list, with each source's coverage. The scheduler runs jobs from a tracked `.harnery/schedules.jsonc` once per due time on machines where they are enrolled: Harnery runs each job's fixed gather commands, a read-only agent can judge the output, and an opt-in systemd user timer runs jobs with every session closed.
- e726950: `schedule list` now runs every reader by default, including the T3 Code and Codex app readers (ADR 0277). The operator switches a reader off with `schedule.disabledReaders` in any config file; the lists from the user-global, project and machine-local files are joined, so no layer can turn back on a reader another switched off. The `schedule.readers` opt-in list is removed.

  Schedule records gain an optional `description`: a systemd timer's service `Description=` (or the timer's own), or a Harnery job's new `description` field, which `schedule add --description` sets. Editing a description does not stop an enrolled job. The Codex app reader now also detects WSL from the kernel release, so a process without `WSL_*` variables, such as a systemd service, finds the Windows-side store.

- 200475b: Share the decision docket across machines. With `{ "decision": { "share": true } }` in the project config (or `HARNERY_DOCKET_SHARE=1`), each machine publishes its waiting decisions, pending run approvals, and recently changed decisions to `refs/harnery/docket/<machine>` on the presence transport, capped by count and at 48 KiB. `decision list --remote` and `approval list --remote` include other machines' copies, and `decision show`, `decision search`, and `approval show` fall back to them. Remote items are labelled with their source machine, flagged when stale, and print an `agents ping` line for their owner. Changing a remote item is refused with that pointer; resolution stays on the filing machine. The `approval` subcommands now live in their own command module.
- fc90240: The Stop hook now heals a tool turn instead of refusing it when the missing step is one it can do itself. A missing or outdated closing status makes the hook run `agents status --end-turn` itself under a 20-second deadline; a status that was not pasted is shown to the person through Claude Code's `systemMessage`; a turn without `set-task` in a session that already has a task records the same task again. Unfinished Git work still refuses, and a session that has never declared a task is refused in one stop cycle only. Healed stops record `stop-hook.healed_status_run`, `stop-hook.healed_status_display`, or `stop-hook.healed_task_carried`. `HARNERY_END_TURN_SYNC_TIMEOUT_MS` can lower the end-turn sync's two-minute bound. The injected turn-ritual guidance and the Cursor rule no longer say a missing status is refused.

### Patch Changes

- 26ba522: Admission tickets now record the holder's process start time where Linux `/proc` is absent (macOS). A ticket whose pid is alive but belongs to a process that started at a different time is pruned as abandoned, so a crashed holder's reused pid no longer keeps a slot until the TTL. An unreadable start time still counts as the holder, and Linux keeps the plain pid check.
- 42dc830: Keep unmet Stop-check cues in the project's coordination state so the next prompt
  can deliver them after a restart or temporary-directory cleanup. Consume each cue
  once, discard it after three days or on session end, and ignore storage failures.
- 8f755de: Stop replacing an unreadable finalization path index. A new claim in an extra finalization root that finds `.harnery/finalization-paths/<instance>.json` unparseable now leaves the file alone; the claim is still recorded. The closing check already refused on that file, and its message now names the file and the exact `rm --root <root> --allow-protected <file> <file> --yes` command that clears it, which `rm` permits for that one index file. `agents handoff` now refuses a path outside the coordination repository with `path_outside_repository` and names the release-and-claim route, instead of reporting that the session holds no claim on it.
- 579aa2a: Check write claims in extra Git finalization roots at the end of the turn, held or released. A machine-local index under `.harnery/finalization-paths/` supplies their paths, since the event ledger records them without one.
- c621c33: A session that starts in a T3 Code thread an earlier session already titled now keeps that title's description and changes only the agent name. A thread that switched account or provider started a new session, and that session's first `agents set-task` used to retitle the open thread with its own task. The command now returns the existing title in `kept_thread_title`, and `suggested_session_name` is that title with the new agent name. `titleChangeAllowed()` permits an agent-name change after a title is applied, so an `Agent unknown - ...` title also gains its real name once identity resolves. The done instruction quotes the title the thread really carries.
- e152c60: Seed new name counters by machine label, serialize concurrent assignments, and
  skip names held in fresh remote presence. Route pings to live remote agents
  when local namesakes are dormant, support `name@machine`, and identify the
  destination and live remote namesakes in delivery receipts.
- ca0b1b4: `doctor` reports a missing adapter CLI as optional information, without an install hint, when at least one other adapter CLI is installed. With none installed the warning and install hint are unchanged.
- 3e7e4d1: `agents ping` now says whose parent a skipped parent copy refers to. The copy goes to the recipient's parent, so pinging a top-level session from a delegated worker printed `skipped (native_child_identity_unavailable)`, which read like a fault in the sender's own parent link. The line now reads `skipped; no verified parent for agent-<recipient> (...)`. The JSON output is unchanged.
- d93acd3: `schedule install` writes plain descriptions on its systemd units: the service "Starts any Harnery jobs that are due in <project> (harnery schedule tick)" and the timer "Checks every few minutes for Harnery jobs due in <project>". Reinstall the timer to pick them up.
- de2c8be: Read dashboard start commands only from the project config. User-global and
  machine-local files can still tune the startup timeout, but cannot select an
  executable. This replaces the broader command layering described in ADR 0253
  with the project authority boundary from ADR 0254.

  Centralize end-turn sync, status style, dashboard startup, and docket sharing
  settings in the cached config reader. Keep their other layer rules and env
  overrides unchanged, and document the project-only exceptions.

- 8ac8391: Skip scheduled backups quietly when this machine lacks restic, the password file, rclone, or the configured rclone remote. Manual snapshots report each missing prerequisite. Machines with local setup still retry failed scheduled runs and show their failure cue.
- ed3f2c4: `presence relay-status` now reports the code identity the relay daemon recorded (`daemon.code`) and whether a running daemon runs the installed code (`daemon.code_current`). A daemon started before code identity existed records none, never replaces itself, and can keep publishing a stale view after an update; the summary line now names it and says to stop that pid so the next session start or Stop hook launches a current daemon.
- 206bf49: Keep released write claims in the end-turn Git check. The V3 coordination view now lists each live session's released paths, and the closing check refuses while a commit touching a released or handed-off path is missing from every remote, or a submodule commit touching it is not recorded in the parent gitlink. A released path still blocks no peer and carries no dirty-file obligation. Handed-off paths use the same precise check, so a peer's unpushed commit to an unrelated path no longer blocks the sender.
- 08f43cf: `harn schedule history <id>` now refuses an id that is not in the job file and has no recorded runs (`schedule_unknown_job`), where it used to print "No runs recorded" and exit 0. A removed job's runs are still listed, with a line saying the job is no longer defined. The `--json` output gains `defined` (`true`, `false`, or `null` when the job file cannot be read).
- f21e399: Keep a session's title when the stale sweep deletes its idle cache. The title state now also lives in `.harnery/session-titles/<instance>.json`, which the sweep keeps for 30 days, so a session that sits idle past the freshness window no longer mints a new title on its next `set-task` and no longer asks a writing surface such as T3 Code to rename the thread mid-session.
- 991b9a9: The status box peers row follows `presence.remote_detail`: `summary` shows a session count per machine and `off` hides other machines. A local `agents ping` receipt names the machine that stored the message and lists any live namesake on another machine. The config schema gains `agents.gitSyncOnEndTurn`.
- 376f759: Let a turn with no tool call pass the Stop hook, keep a reopened turn's earlier task and status evidence after a continuation, and word every Stop block as plain sentences with the rule id only on a trailing line.
- 7124c15: Tighten the Stop hook's self-repair. A hook-side status check that fails or times out no longer lets a turn end when the hook's own check of owned work was also unavailable. A status followed by another tool call is rerun even when the paste or the task is also missing. A project that does not require Git finalization gets the ordinary status from the repair, never the commit-and-push check. The same refusal now covers any blocked turn whose status ran before a later tool call, and no rerun is attempted while a backgrounded command is still running.
- 5b07547: Allow guarded removal of the exact machine-local settings file while keeping live coordination state protected.

  Require each status box problem identifier to have a tested plain attention sentence without changing either style's output.

  Return skipped docket refs with reasons in the same read as valid dockets, without creating local machine identity during reads. Use the central config reader for docket sharing.

- d0f0228: Read a config file again when it changed within the last two seconds, so two quick writes of the same size are never served from the cache. Close the schedule store copy before deleting it when the file is not a database, so Windows can remove it. Keep the systemd timer's unit folder and PATH list in POSIX form on every host.

## 0.56.1

### Patch Changes

- 380d4dc: Claim large writes. The pre-tool guard read file paths from the ledger's copy of a tool call, which is clamped to 8000 characters, so a Write, Edit, or Codex patch larger than that acquired no claim and skipped the peer-conflict check. The guard now reads the adapter's full tool input and accepts every Codex patch shape that line counting accepts.

## 0.56.0

### Minor Changes

- 7888da9: Harnery now delivers a session's title through a title surface. In Claude Code and Codex sessions hosted as T3 Code threads, the agent renames its own thread to the session name instead of printing the copyable name block, and Harnery confirms the rename from the tool call. When the session is marked done, the thread keeps its current title with `[DONE] ` added, so a title the person edited by hand keeps its wording. Every other client keeps the name block, and `agents set-task`, `agents lifecycle` and `agents suggest-name` JSON now reports the surface in `title_surface`.

## 0.55.1

### Patch Changes

- 0389c4c: Journal writers (`harn journal add`, `harn agents ping`, dashboard entry edits) now migrate retired zone-abbreviation timestamps in the file they are about to rewrite, saving the original under `.harnery/journal/.migration-backup/`, instead of refusing with "timestamp line(s) this version cannot read". This covers a journal written by an older release before Harnery updated mid-session, and harnesses whose session start does not run the journal janitor. A writer still refuses a line the migration cannot convert.

## 0.55.0

### Minor Changes

- 5f1fc89: A helper limit for Claude Code helper agents and `harn run` workers: the most expensive model and the highest effort a helper may use.

  - Set it with `harn devtools helpers` (for example `harn devtools helpers opus medium`, `none`, or `--clear`) or on the dashboard's Tools page. Your choice covers all your projects, and a project can commit a default under `helpers` in `.harnery/config.jsonc`.
  - A Claude Code plugin applies the limit to each helper's model request; `harn devtools helpers --install` and `--uninstall` manage it. Installing adds one `CLAUDE_CODE_PLUGIN_DIRS` entry to the `env` block of each Claude Code user settings file and leaves every other byte as it was; uninstalling takes only that entry out. When the plugin cannot read your preferences file, it leaves helper requests unchanged rather than guessing. Run workers on Claude Code are lowered by the run engine.
  - A machine-wide count of what helpers ran on, kept seven days, is shown in the report, with whether the limit is active and what it covers. `--format json` returns the same report.

### Patch Changes

- 5f8b597: The event ledger no longer stops recording for good when a lease is left held inside a process that keeps running. A host that records from a worker thread inside a long-lived process could lose every later write after that thread was terminated or crashed mid-append, or after a release was skipped, because an expired lease was reclaimable only when its owner's process had exited. Lease owner records now name the holder thread. An expired lease that the same thread left held without a live handle is reclaimed, and `releaseEventV3LeasesHeldByExitedThreadV3(coordRoot, threadId)` releases the ledger leases of a worker thread that has exited; the OpenClaw plugin calls it when its recorder worker exits, and if the release stops part-way it repeats it with backoff until it reports clean, and before starting another recorder worker. The release never makes the calling thread the lease owner, so a release that stops part-way does not block other threads or processes once it is repeated. Leases held by another process or another live thread are never reclaimed. The OpenClaw recorder worker now also logs why it rejected a record, as `[harnery] recorder worker rejected <kind> (<reason>)`, with the error code, or the start of the message up to its first filesystem path, which is shown as `<path>`. No part of a path reaches the log.

## 0.54.0

### Minor Changes

- 43ca793: The V3 event ledger keeps its epoch across additive schema changes and no longer lets one bad row stop coordination for every session (ADR 0245).

  - Additive event-schema changes continue in the same epoch. A committed schema lineage tells each runtime which schemas share an epoch, and `ledger.schema_advanced` is no longer written.
  - A runtime that finds a schema it does not know blocks itself with `epoch_schema_unknown`. It appends nothing and never replaces the epoch. `harn init` never replaces such an epoch either.
  - New epochs use genesis manifest version 2, which releases before this one refuse; their hooks, commands and rotation stop without replacing the epoch.
  - The writer appends a queued row only when the reader would accept it. A valid row it cannot append yet stays in the queue and `writeEventV3` returns `waiting` with a reason; a queued file that can never be appended is renamed aside, kept, and reported as `set_aside`. `harn agents health` reports both by generation and reason, and `harn agents set-task` tells a session whose rows wait.
  - `harn ledger-v3 status` reports the genesis schema digest, the digests present in the epoch and the compatibility verdict.
  - Command events that run outside a turn, such as session-start hooks, are recorded against their session instead of being dropped.

  **Breaking for scripts:** `harn ledger-v3 initialize --force-new-epoch` now only previews unless you add `--yes`. It is the only command that replaces an epoch the runtime cannot serve. Rolling back to an older release after this one has written to an epoch needs one such replacement, run with the older release.

## 0.53.1

### Patch Changes

- 00c655d: `harn browse` now warns when the cookies from a session could not be saved to the shared store at close. The save error used to be dropped, so a session's cookies could be lost with no message. The browser still closes normally, and `Browser.cookieSaveFault` holds the error for library callers.
- 11c879a: The shared cookie store no longer loses an update on Windows when another process is reading the store file at the moment it is replaced. Windows refuses to rename over an open file and reports `EPERM`; the cookie jar now retries that rename for up to 2 seconds (also for `EACCES` and `EBUSY`, on Windows only) before reporting the error. Other platforms and other errors behave as before.

## 0.53.0

### Minor Changes

- eba114a: **Breaking:** removed the `inbox`, `messages`, `conversations` and `sync` top-level commands (ADR 0243). The first three needed a service the host had to supply, and no host did, so they could not run. `sync` had no users.

  - `harn inbox` (including `inbox watch`): use `harn agents inbox`, which keeps `list`, `status` and `watch`.
  - `harn messages`: use `harn agents ping`.
  - `harn conversations`: no replacement. The `./core/conversations` export stays.
  - `harn sync`: no replacement. The `sync` config section, its schema entry, the `HARNERY_SYNC_REMOTE` and `HARNERY_SYNC_PREFIX` variables and the `~/.config/harnery/sync.json` fallback are gone, and `harn doctor` no longer checks for `rclone`.

  The `coordinationInbox` and `conversations` fields of the program context are removed. No package export is removed.

- 185639f: **Breaking:** removed the run engine's isolated workspace provider, integration and observer admission (ADR 0244). No recorded run outside Harnery's own tests and demos used them. Runs now always execute in the shared checkout.

  - Commands removed: `harn run workspace`, `harn run workspaces`, `harn run integration prepare`, `harn run integration apply`, `harn run cleanup` and `harn run reclaim`.
  - Flags removed from `harn run <script>`: `--isolation`, `--workspace-root` and `--observe-pressure`.
  - `harnery/core/run` no longer exports the workspace provider, integration or admission APIs: `createLocalGitWorktreeProvider`, `probeLocalGitWorktreeProvider`, `prepareIntegration`, `applyIntegration`, `IntegrationPrepareParkedError`, `cleanupWorkspace`, `inspectWorkflowWorkspace`, `listWorkflowWorkspaceInspections`, `readWorkflowWorkspaceStatus`, `renderWorkflowWorkspaceStatus`, `deriveWorkspaceLifecycle`, `assertWorkspaceLifecycleTransition`, `isWorkspaceLifecycleState`, `validateProviderEventChain`, `WORKSPACE_BINDING_SCHEMA_VERSION`, `WORKSPACE_RECEIPT_SCHEMA_VERSION`, `observeWorkflowDiagnosticAdmission`, `failedWorkflowDiagnosticAdmissionObservation`, `WORKFLOW_DIAGNOSTIC_ADMISSION_SCHEMA_VERSION`, and their `Workspace*`, `Integration*`, `Provider*` and `WorkflowDiagnosticAdmission*` types.
  - `EngineOpts` loses `isolation`, `workspace`, `gitWrite`, `diagnosticAdmission` and `observeDiagnosticAdmission`; `RunReport` loses `workspaceBinding` and `diagnosticAdmission`; `WorkflowProof` loses `execution` and `diagnostic_admission`; the sandbox projection evidence loses `git_grant`. A filesystem policy that names explicit `writableRoots` is now refused before any child launches.
  - Policy documents accept only `shared` in `allowed_isolation`; a policy that lists `worktree`, `sandbox` or `remote` fails validation. `--policy`, `--approval-to`, parking, `harn run resume`, `ctx.authorize()`, `harn approval` and `harn policy` are unchanged.
  - Diagnostic bundles no longer capture a shadow-admission source, and comparisons no longer report one.
  - Old run records still load as history: `harn run proof` and the dashboard read records that carry workspace or admission fields. A parked run that executed in an isolated workspace can no longer be resumed.
  - `.harnery/workspaces` joins the `harn storage retire` list.

## 0.52.1

### Patch Changes

- e8c470f: The cookie store lock, the identity assume lock, the singleton service lease, the workflow resume lock, the command guard's evaluation lock and the semantic service lease now treat `EPERM` from an exclusive lock file create on Windows as a held lock, so a writer waits, reports busy, or checks the current owner while another process is still deleting the lock file, instead of failing with `EPERM`. The semantic service lease also no longer fails when the stale lease it is replacing has already been deleted. Other platforms still fail on `EPERM`.

## 0.52.0

### Minor Changes

- ae154a6: **Breaking:** the public export `harnery/core/workflow` is now `harnery/core/run`, matching the `harn run` command. The source folder moved from `src/core/workflow/` to `src/core/run/`, and the command module from `src/commands/workflow.ts` to `src/commands/run.ts`. There is no alias. To migrate, change the import path from `harnery/core/workflow` to `harnery/core/run`; every exported name is unchanged. Stored state, event kinds, config keys, environment variables and CLI commands keep their existing names.

## 0.51.1

### Patch Changes

- 376bafa: The page review snapshot store now waits for a lock folder that is being removed on Windows instead of failing. Windows reports `EPERM` when a process creates the lock folder while another process is deleting it; the writer now treats that like an existing lock and retries until the usual five-second deadline, after which it still fails closed. Other platforms still treat `EPERM` as a real permission error.
- 2903b5c: On Windows, the journal lock, the desktop grant and lease locks, the backup snapshot lock and the auto-update run lock now treat a lock folder that is being removed as held. Windows reports `EPERM` when a process creates a lock folder while another process is deleting it; these locks used to fail on that error and now wait (journal, grant and lease) or report busy (backup and auto-update), exactly as they do for an existing lock. Deadlines, stale-lock handling and error messages are unchanged, and other platforms still treat `EPERM` as a real permission error. The grant lock's wait now also stops at its usual deadline when its lock folder keeps disappearing. The rule lives in one shared helper that the page review snapshot store uses too.

## 0.51.0

### Minor Changes

- 331f8ee: `harn doctor` now gives every check a `scope`: `runtime` when Harnery runs on or uses it, `environment` when it describes the machine only. The `node` check is `runtime` on Node.js and `environment` on Bun, where it inspects the `node` on PATH; `python3` is also `environment`. A project can set `doctor.environmentFindings` to `"report"` in `.harnery/config.jsonc` (project config only) so that failing environment checks still print and stay in `--json` but exit 0 when no runtime check fails. A failing runtime check always exits 1, and the default (`"fail"`) is unchanged. `--json` adds `scope` to each check, `summary.runtimeFail` and `summary.environmentFail`, and top-level `environmentFindings` and `outcome` (`pass`, `reported` or `fail`).

### Patch Changes

- 44769f0: Clear the last Event V3 reader-boundary exceptions. The canonical reader now exports `readEventV3ActiveTailV3`, a bounded raw tail read of the active file that the coordination health snapshot uses instead of opening the file itself. The writer exports `eventV3DiagnosticsRootV3` for the loose diagnostics directory, which doctor now uses, and epoch recovery takes the closed-epoch root from `eventV3ArchivesRoot`. Behaviour and output are unchanged.
- 9d96c53: Event V3 recovery and history now take ledger locations and catalog checks from their owning modules, so the one-reader gate passes and runs in `check:local core`. Importing archived ready events validates sealed segments through the new `verifyRetainedSealedSegmentsV3` in `core/events/v3/catalog`, and the epoch cutover drains ready records through the writer's new `drainReadyEventsHeldLeaseV3`. Behaviour and error messages are unchanged. The gate now also catches the path-segment spelling of the ledger location.

## 0.50.0

### Minor Changes

- ba2b136: Agent sign-in is now a per-person setting, off by default. A project that sets `computer.sign_in: true` lets each person run `harn computer sign-in on` (or use the new Off/On choice on the dashboard's Permissions page), which asks them in a Yes/No pop-up first. With it on, the `harn-computer` skill tells agents to sign in to websites in the person's own browser by choosing the matching login in their password manager's extension, never typing credentials; locked vaults, passkeys, hardware keys, system prompts and codes sent to the person still go to the person. `harn computer status` shows a `sign-in:` line and reports `sign_in`, `project_sign_in` and `sign_in_source` in JSON. The choice lives in `computer.json` beside the person's mode and never turns on where the project or the person's own desktop mode is off.
- e413bd5: Human-facing times follow a configurable time zone instead of a fixed one. `resolveTimeZone()` reads `HARNERY_TIME_ZONE`, then the project's `.harnery/config.jsonc` `timeZone`, then the user-global `timeZone`, then the system zone, then UTC. An invalid value is skipped with a warning, and `harn doctor` reports it as a failure.

  Journal timestamps now carry a numeric UTC offset (`## 2026-11-07 10:38 PM -06:00 · note`, and the same form for `started:` and `last_updated:`). The CLI and the dashboard share one journal codec, and every journal write holds one lock. `harn journal migrate` rewrites timestamps from the retired zone-abbreviation format (dry run unless `--yes`; covers archives; saves originals; idempotent), and the session-start janitor runs it automatically. Writers refuse a journal that still has retired timestamps and name the command.

  Breaking: `harn context --json` reports `time.local` and `time.zone` in place of the zone-named time field, and the journal module's `formatChicago` export is replaced by `formatJournalTimestamp(date, zone)` and `formatJournalNow()`.

- a43c75a: Breaking: remove durable work, the governor and councils (ADR 0238).

  - The `harn work`, `harn governor` and `harn council` commands are gone. Scripts that call them now fail with an unknown-command error.
  - Five package exports are removed: `./core/work`, `./core/work/state`, `./core/governor`, `./core/governor/state` and `./core/governor/plans`. Importers must drop them.
  - `harn init` no longer installs the `harn-team` and `harn-council` skills, and the generated agent instructions no longer describe teams or councils.
  - The dashboard drops the `/work`, `/governors` and `/councils` pages and the `/api/councils` routes.
  - Workflow scripts no longer receive `ctx.work` or `ctx.attempt`. The `WorkflowWorkContext` and `WorkflowAttemptContext` types, their helpers, and the `WORKFLOW_WORK_CONTEXT_SCHEMA_VERSION` and `WORKFLOW_ATTEMPT_CONTEXT_SCHEMA_VERSION` constants are removed.
  - The workspace provider's `cancelWorkspace` export and its `CancelWorkspaceInput` type are removed; only work items used them.
  - Stored run manifests keep their work-item fields as read-only history, so older runs still load. `harn run integration prepare` refuses a run whose workspace a work item owned.
  - `harn run integration prepare` now requires `--reviewer <name>` and says so before doing any work.
  - `harn init` removes Harnery-generated skill folders whose skill it no longer ships, so existing projects lose their `harn-team` and `harn-council` folders. Folders without Harnery's generated marker are left alone.
  - The supervisor no longer discovers a governor service, and the storage catalog drops the `governor-service`, `governor-service-log`, `governor-history`, `work-item-history`, `council-history` and `agent-mailbox-history` entries.

  Durable execution is retired without a replacement: nothing in Harnery restarts, retries or accepts a long objective on its own any more. `harn run` still runs a scripted fan-out, and a run that parks for approval is still resolved with `harn approval`. Records already stored under `.harnery/work`, `.harnery/governors`, `.harnery/governor-service`, `.harnery/councils` and `.harnery/mailbox` are no longer read; archive them before deleting them if you want to keep them. `harn storage retire <name>` removes each of those folders after a preview.

- d9737f0: Add `harn storage retire [name]`, which removes the record folders that removed features left in `.harnery` (ADR 0239). Without a name it lists the retired folders, whether each exists, and its file and byte counts. With a name it previews the counts and an inventory digest and changes nothing; `--yes --inventory-sha256 <digest>` deletes the folder after checking that nothing changed. Only the listed folders (`work`, `governors`, `governor-service`, `councils` and `mailbox`) are eligible, and retirement never runs automatically. `harn rm` no longer suggests `--allow-protected` for the live workspace's own `.git` or `.harnery`, which it can never accept.

### Patch Changes

- 443d5d6: The browse layout lint's clip check measures text at its line box. When a fixed line-height is shorter than the font's content area (common with Segoe UI, the Windows `system-ui` font), the text box overhangs the line by a fraction of a pixel on each side, and every tight line inside an `overflow: hidden` box was reported as clipped. Text that really runs past a clipping container is still reported.
- 8134e71: `harn docs` works on native Windows. Its metadata sync, lint, link check, index and sweep ran Git through `sh -c`, which a Windows host without a POSIX shell on its PATH cannot start; they now run Git directly. Lint, metadata audit and sweep report repository paths with forward slashes on every OS, so their results match Git's paths (the sweep previously missed file ages on Windows). `harn env` lists Docker containers without a shell too.
- dfc183c: `harn run` now stops a timed-out agent CLI together with every process it started. The four spawn adapters (Claude Code, Codex, Cursor, OpenCode) start their child in its own process group and, on timeout, send the group SIGTERM, wait a grace period, then send SIGKILL; a detached watchdog enforces the same deadline even when the parent's event loop is busy, and the call returns when the child exits instead of waiting for pipes a leftover descendant holds. Live groups are also stopped when the parent exits or receives SIGINT, SIGTERM or SIGHUP. The toolkit's `exec()` gains the `processGroup`, `maxOutputBytes` and `raw` options and reports `signal` and `outputLimitExceeded`; callers that pass none of them behave as before. On Windows the option keeps the single-child kill.
- e665d19: The toolkit now exports `exec()` as `harnery/lib/exec`, so an embedding host can run an agent CLI under the same process-group supervision that `harn run` uses. In `processGroup` mode, a call that finishes before its deadline now stops the whole watchdog group, so no watchdog `sleep` is left running until the timeout.
- c6526e3: `init` now removes a generated skill folder that Harnery no longer ships from every adapter's skill directory, not only the active adapter's. A project initialised for Claude Code that also carried `.agents/skills/` copies kept the retired `harn-team` and `harn-council` folders there.
- c7dbd04: On Windows, the prompt-context provider's allowlisted environment matches variable names without regard to case, so a host environment that spells PATH as `Path` still passes it to the provider.
- 6c48168: `harn computer status --json` and `harn computer sign-in --json` report `person_sign_in`, the person's saved agent sign-in choice before the project and desktop gates. When their own desktop mode is off, the `sign-in:` status line says a saved `on` is inactive, returns with desktop control, and can be removed with `sign-in off`. The dashboard's Permissions page no longer treats a person's own computer-use Off as the project's, so the mode buttons stay available; it shows invalid computer settings as an error, keeps sign-in Off selectable while computer use is off, and allows one settings change at a time across its routes.
- 3db4d55: Reading the Chrome version on Windows no longer opens a browser window. `chrome.exe` has no console `--version`: running it starts the browser, and with Chrome already open it opened a blank New Tab window in the operator's Chrome on every headless browse launch. On Windows the version now comes from the executable's version resource, and nothing runs.
- 2983065: Claim paths and search work on Windows:

  - A failed Edit or Write now releases its claim on Windows. The hook compared the `C:\...` target with the stored repository-relative claim and never matched.
  - Without required Git finalization, the claim guard keys a Windows absolute path inside the repository as a forward-slash relative path and skips one outside it. It used to treat any `C:\...` path as repository-relative.
  - `agents release-claim`, the shell-mutation hint and the committed-clean check strip the repository root from Windows paths.
  - Server attribution and sandbox writable-root containment accept `\` as a Windows path separator.
  - `harn grep` and `harn callers` say to install ripgrep on Windows when neither ripgrep nor GNU grep is available, and `harn grep --files` no longer runs Windows `FIND.exe`.

- 4dda8b8: More of Harnery runs on native Windows:

  - Headless runs and workflow spawns start CLIs that npm installed as `.cmd` launchers (`codex`, `cursor-agent`, often `claude`). Node and Bun refuse to spawn a batch file without a shell, so Harnery reads the script an npm launcher runs and starts it with Node directly, with no `cmd.exe` quoting of prompt text. Other batch launchers get a clear error instead of `spawn EINVAL`.
  - Host prompt-context providers can run on Windows. Windows cannot start the extensionless `scripts/hooks/harness/extensions/prompt-context`, so there Harnery looks for `prompt-context.exe`, then `prompt-context.mjs` or `.js`, which it runs with the hook's own runtime.
  - The workspace provider's isolated Git keeps the system `core.autocrlf` on Windows, so a normal Git for Windows checkout no longer looks modified.
  - Server port allocation sees listening ports on Windows (from `netstat`) instead of none, so it no longer hands out a port that is in use.
  - Imported Claude desktop sessions remap Windows home paths that continue with `\`.

- d2f312b: Two path checks work on Windows. Recording a page-QA signal no longer refuses every write as escaping `.harnery/qa/`: the containment check used a `/` separator that Windows paths never contain. `harn rm`'s clean-clone mode no longer refuses every clone as a linked worktree: it compared Git's forward-slash worktree path with the Windows path as text, and now compares real paths.
- 0ed7b5d: On Windows, overwriting a ZIP retries briefly when a scanner or indexer still holds the previous archive open. The workspace provider's isolated Git now carries the system `core.autocrlf` as a minimal system config file, so a user's global or repository setting still takes precedence.

## 0.49.1

### Patch Changes

- 9ead286: Fix several command and coordination bugs found in a code review:

  - `grep --no-default-excludes` now disables the default skip list; the flag was parsed but never applied.
  - `storage maintain --dry-run` now refuses to run with `--transaction` instead of executing the transaction anyway.
  - `run` and `approval` next-step hints name the real commands (`run resume`, `run integration apply|prepare`, `run cleanup`, `approval approve`) instead of a nonexistent `workflow` command.
  - `agents trace --since` reports an unsupported window instead of silently showing no events, and its text view no longer prints the JSON payload first.
  - A journal entry body that contains a `## ` markdown heading is no longer dropped when the journal is rewritten.
  - One malformed `.name-history` row no longer erases every agent's name binding.
  - Resuming a workflow tolerates a torn last transcript line.
  - The claim guard logs a failed claim read instead of swallowing it.
  - Agent-facing hints from `init`, `work`, `doctor`, council messages, and the backup scheduler use the host's command name instead of a literal `harn`.
  - `docs` git calls pass file names as arguments rather than through a shell.
  - Removed unused internal functions.

- 732450e: Council hints in agent messages, session context, the council invite, and the fallback instruction block now name the real `council` commands (`council show`, `council contribute`, `council archive`, `council list --mine`) instead of the removed `agents council` group.
- f444cd1: The pid-map, hook run-marker, and supervisor service liveness checks share one probe that never treats a process id of zero or below as alive. Signal 0 sent to id 0 reaches the caller's own process group, so a missing id could previously read as a live process.
- f459bf7: Stop low Windows host memory from raising resource pressure on its own. The host now also reports commit against its limit and the hard page-in rate, and is raised only when low availability comes with one of those strain signals for three samples. Raised states name their cause, host and machine memory-occupancy findings are reported as information, and status labels the cumulative OOM kill count as history.
- 2802523: Read every relative duration flag (`events --since/--until`, `admission history --since`, `web performance --since`, `storage maintain --budget`, `backup snapshot --if-stale`, `agents` timeouts) with one parser, so each accepts the same units: `ms`, `s`, `m`, `h`, `d`, `w`, case-insensitive, with decimals such as `1.5h`. Each command keeps its own limits.
- 897e1be: Probe process liveness through two shared helpers instead of twenty private copies. Lock, lease and admission-slot owners recorded with a process id of 0, a negative id or a non-integer now count as gone, so a corrupt owner record can no longer hold a lock forever. Tunnel and presence-relay status now count a process owned by another user as running.
- dad2448: Judge native Windows memory by the strain rule as well, so low available memory alone no longer raises resource pressure there, and count commit near its limit as strain only when the paging file cannot grow.
- 049618e: Find `cmd.exe` and `powershell.exe` at their standard Windows paths under WSL when the process has no Windows folders on PATH. A dashboard or service started outside an interactive shell now reports installed desktop drivers correctly and can show the computer-use confirmation pop-up.

## 0.49.0

### Minor Changes

- 2b95cd4: Browser launches keep the Chromium sandbox on by default, headed and headless. `HARNERY_BROWSER_SANDBOX=0` is the explicit opt-out for containers without user namespaces; a `--no-sandbox` launch argument is refused while the sandbox is on, and a sandbox start failure names the remedy. Headless `harn browse` now uses the installed Google Chrome when its version is at least the bundled Chromium's, because the bundled build is pinned at the Playwright release and can miss later Chrome security fixes. New toolkit helpers: `browserSandboxEnabled`, `assertSandboxArgs`, `explainSandboxLaunchError`, `chromeVersionFromExecutable`, `compareChromeVersions`, `preferredChromeChannel`.
- 8bfc1a1: Add `harn events epochs` and `harn events query`, which read the active ledger epoch and every retained archive as one history. The active file alone covers only the time since the last size rotation. The shipped agent instructions now mention the archives and point to `events query`.
- f9f1c79: Require Node 22.23.4, 24.22.1, or 26.12.1 and later releases on supported lines. These releases fix the Brotli decoder vulnerability. Doctor now rejects older Node versions and installed Bun versions below 1.4.4. CI and release jobs also use patched runtimes.

### Patch Changes

- 84d04fb: Accept an explicit `--json` option on artifact create, show, and list commands so scripts can request structured output without a parser error.
- ab0df7b: Keep the session's task, claims, and lifecycle when epoch onboarding stops after creating a new generation. The calling command finishes restoring that state before it reports status. Session onboarding now has a 15-second limit so ledger transactions can finish on a busy machine.
- 5cbb92c: Detect complete fenced status boxes in the current assistant reply. Keep earlier turns and tool results from satisfying the current turn's box requirement.
- bb456e1: Decode numeric and named HTML entities in Markdown headings when checking link fragments. Preserve literal entities inside code spans and escaped ampersands so accepted anchors match the rendered heading text.
- d1521dc: End-turn remediation no longer tells an agent to commit and push when the only problem is that its checkout is behind work another session pushed. A project can name its safe catch-up command with `agents.gitSyncCommand`, and the message then names it. `artifacts delivery-card` now explains that the artifact folder itself is already on the card when a delivery path names it, instead of saying the path escapes the folder.
- 485c883: Link recovery turns to the closed turns they continue. Use the same turn boundaries for Stop checks, elapsed time, and recorded edits without merging late events across a new prompt.
- 9c77218: Allow synchronous nested event publications to share their outer writer's lease. Keep epoch cutovers exclusive until every in-flight ready row has been published.
- 872e1ce: Let a late recovery from an older prompt yield to the current prompt's retry. Preserve the retry's edits, elapsed time, and reply observations even when the older recovery has not received its own Stop signal.
- cc52d12: Update Playwright to 1.65.0 so default browser downloads use Chromium 158.0.8127.18 with current security fixes.
- 9af60c5: Require mailparser 3.9.47 or newer so fresh installs exclude its vulnerable Nodemailer dependency versions.
- 31be8c6: End-turn status can fast-forward a clean peer submodule to its pushed parent pointer and complete in the same call. Recovery verifies the declared origin branch, preserves dirty files and unpublished history, and reruns every ownership and freshness check. Submodules touched by the session remain subject to the existing stale-input check.
- cde88eb: `--check-placeholder` no longer flags text inside `<code>`, `<pre>`, `<kbd>` or `<samp>`. Those elements show literal text, so an API reference that prints `null` or a `{{click_id}}` link token now passes, while the same tokens in ordinary prose or a bound value still fail.
- abb8d6d: Require Playwright 1.64.1 or newer. Its bundled Chromium 156 replaces the 149 build that 1.61 downloaded, which was missing about 2,600 Chromium security fixes.
- f0a73dd: Preserve durable ready events across epoch cutovers and add a bounded archive recovery command that defaults to a dry-run and skips previously imported events.
- f94e0ac: Correct the Claude Desktop documentation to match the supported commands.
  Remove archive instructions for the retired `tidy` subcommand and identify
  the earlier implementation as historical in the session-state decision.
- 1065f1e: The shell `rm` denial now shows a copyable quoted `rm --root "$DIR" "$DIR/old.txt" --yes` example, says it covers files in the agent's own artifact workspace, and names `artifacts remove` for deleting a whole owned artifact (`artifacts discard` only shortens retention).
- d7299b4: `--check-runts` no longer flags the last wrapped line inside a `<pre>` block. A soft-wrapped code sample cannot be reworded, so a short final line there is not a prose runt. Inline `<code>` inside a sentence is still checked.
- e37bd9c: Fix status-box wrapping and padding for multiline and Unicode text. Normalize stored task text and render external labels without terminal control sequences.
- a311a63: Recheck owned Git work when a guarded turn ends so later edits cannot reuse an earlier clean check. Preserve incomplete claim history and unverifiable Git state as failures, and keep unavailable observations separate from the existing Stop rules.
- 3aefe2b: Report a supervisor schema mismatch as an unsupported observation capability. Keep incompatible authority rejected, and distinguish the observer's inability to validate it from a verified ledger or writer outage.
- 05e847d: Frame Unicode line and paragraph separators in stored status values so they cannot draw lines outside the box.

## 0.48.0

### Minor Changes

- 5495050: Add session closeout support. `agents release-claim --all` releases every claim the current session holds. `agents lifecycle done` now refuses while the session still holds file claims and names that remedy. `artifacts list --mine --min-bytes <n>` narrows the inventory to the current session's workspaces at or above a disk-use threshold. Totals and budget warnings still cover the whole store.
- 2bfd161: `computer` gains approval modes. `computer.mode` is `off`, `ask-each-task`,
  `ask-once-per-session`, or `on` (`enabled: true` without a mode still means
  `on`; a malformed or contradictory section counts as `off`). The project sets
  the default; where it is not `off`, each person may choose their own with
  `computer mode <mode>` (this project or `--all-projects`), stored in
  `~/.config/harnery/computer.json`, and loosening it asks them first. In an ask
  mode, `call` and `lease acquire` exit 4 until the agent runs
  `computer grant --purpose "<text>"` and the person approves a Yes/No prompt
  (terminal, or a native dialog on Windows, WSL, macOS, or a Linux desktop with
  zenity); no answer counts as no. Task approvals last up to `grant_minutes`
  (default 20) and end at `computer done` or `lease release`; session approvals
  last until `computer revoke` or 12 hours. Decisions are logged beside the
  lease. A call now holds the lease for at least the driver's call timeout, so a
  slow call can no longer outlive it. The `harn-computer` skill teaches the
  grant, work, done loop and the no-sending rule. New exports from
  `core/config`: `ComputerMode`, `readComputerPreferences`,
  `writeComputerPreference`, `computerPreferencesPath`.
- ce79b7b: `computer` now ships two pinned desktop drivers that share one desktop lease: Cua Driver and agent-desktop 1.0.2, which reads the accessibility tree as snapshots and acts on refs scoped to each snapshot, with no daemon. `--driver <id>` on `call`, `tools`, `describe`, `install`, `up`, `down` and `doctor`, or `computer.driver` in project config, picks one; `install`, `up`, `down` and `doctor` cover both by default. Both drivers now install and run on macOS (Cua Driver's signed app bundle goes to `/Applications`) and Linux desktops as well as Windows and WSL. `status --json` lists drivers under `drivers` with `default_driver`; `doctor --json` reports `{ ok, drivers: [...] }`. Inline base64 screenshots under any key are redacted from `call` output. ADR 0231.
- 0f5a92d: Background daemons now restart when the installed Harnery code changes. Before, the presence relay client, the semantic reader and the local supervisor kept running the code they started with, so a fix that arrived by a pull or an upgrade had no effect until someone killed the old process by hand.

  Each daemon now records which code it loaded: the package version, plus the checkout's HEAD commit when Harnery runs from a Git checkout. The commit is read from files, with no `git` process started. About every 30 seconds the daemon checks again. When two checks in a row see the same new code, it logs `code changed (old -> new); exiting for restart`, finishes its current work (the semantic reader completes its current model call; the relay closes its socket), and starts a replacement from the new code. A daemon whose code identity cannot be read never restarts for this reason, and a daemon stopped with its stop command does not restart.

  The launchers also replace a live daemon that runs older code: `ensureRelayDaemon`, which the session hooks call, plus `ensureSemanticServiceRunning` and `ensureSupervisorRunning`. A daemon started before this release carries no code identity and cannot be asked to hand over, so the launchers leave it running until it exits on its own; restart it once with its stop and start commands to pick up the new code sooner. `ensureSemanticServiceRunning` and `ensureSupervisorRunning` can now return the state `"replaced"`, and `ensureRelayDaemon` now returns its outcome instead of nothing, including `"pending"` while another launch is already under way. A launcher never signals a daemon to replace it: it asks the daemon to hand over after its current model call or cycle, never writes or removes a stop or pause, and starts nothing while one exists. A relay daemon now holds an operating-system lock (a named pipe on Windows, a TCP listener on 127.0.0.1 at a port derived from the project path elsewhere) for as long as it runs and connects only while holding it, so at most one relay daemon per project is connected; a replacement connects only after the daemon it replaces has exited, and a duplicate launch exits on its own. If another program occupies that port, the relay does not connect and `presence relay-status` reports the lock as unavailable with the reason and port; git-ref presence continues.

- 2fd7674: `browse --login --detach` returns as soon as the sign-in window is open and prints a sentence for the agent to pass on to the person, plus a close file and a log. A background process waits for the window to close and copies the cookies as before. The `harn-computer` sign-in step now uses it, so an agent no longer waits silently on a person, or loses the cookie copy to a command time limit.
- 9873d7f: Add two toolkit subpaths for embedding hosts that work with the 1Password CLI. `harnery/lib/op` provides `createOpClient(config)`: it finds `op` (including `op.exe` from WSL and an optional host forwarding helper), reads fields with stdin ignored, writes items through a whole-item template so untouched fields survive, masks concealed and OTP values, explains common `op` refusals, translates aliased account addresses to account IDs, refuses to write a secret to a path Git would commit, and enforces a read-only write policy before any process starts. `harnery/lib/creds` provides `createCredsEngine` and `registerCredsCommand` over a host registry of pull scripts and the files they write: pull reuses usable local files before resolving 1Password, heal repairs missing or rotated files with per-key retry backoff and always exits 0, check reports file age and host probes, and verify confirms every item and field the scripts read still resolves.
- af4a008: New `harn open <url>` opens an http or https address in the person's default browser (Windows and WSL through the URL protocol handler, `open` on macOS, `xdg-open` on Linux) and returns at once; anything else is refused. The `harn-computer` routing uses it when the person asks to see a page, so "show me" works the same in every agent app.
- 14ea7e4: New `permissions` command and dashboard page: what the coding agents on this computer may do, read from each tool's own settings. It reports Claude Code's permission mode and allow, ask and deny rules from every settings file, Codex's effective approval policy, sandbox, project trust and hook trust (asked through `codex app-server`), Cursor's approval mode, sandbox and allow and deny lists, and every live desktop-control approval on the computer. Read-only; only permission fields are read back. The dashboard's `/permissions` page adds the computer-use status and a plain-language meaning for each value. Dashboard pages that run the CLI now start `bin/harn.mjs` with the runtime instead of the POSIX `bin/harn` script, and without the dashboard's `NODE_OPTIONS`, so they work on Windows.
- aaa47ad: New `presence relay-status` command shows whether the presence relay is working on this machine, using local files only. Its JSON lists the configured relay URL, the first 8 characters of the room id (never the key), the daemon's pid record and whether that process is alive, the latest connect, disconnect and idle exit from the presence-relay log, the other machines heard from over the relay and over git refs (names, agent counts and ages, no task text), and the last git publish. On a terminal without `--json` it prints a short summary.

  The relay daemon now logs each dropped connection as a `relay.disconnected` record with the close code, a shortened reason, whether the close was clean, how long the socket was up, any socket error, and the reconnect delay. Before this change, drops showed up only as extra "connected" lines. Backoff now resets only after a connection has stayed up for 30 seconds, so a relay that accepts and immediately closes the socket no longer causes a reconnect every second. A run of failed attempts logs only a few records, and each one says how many were skipped since the last.

### Patch Changes

- ee66e13: The artifact sweep now asks Git which files are tracked once per pass instead of once per workspace. On a host where each `git ls-files` takes seconds, the old check held the artifact store lock for about a minute at session start. The listing now runs before the lock is taken, and one fresh listing under the lock still guards the deletions, so a file Git starts tracking mid-sweep keeps its workspace. If Git cannot answer, nothing is deleted, as before. A throttled sweep starts no Git process at all.

  When two session workers start together and one finds the other holding the store lock, `autoCleanArtifacts` now returns `reason: "busy"` instead of throwing, so the expected overlap no longer logs an error or marks the hook degraded. A lock whose owner cannot be verified as the same live process (an empty or invalid lock, another host, or a reused process id) still throws.

  Three tests now pass on Windows: the backup schedule test accepts native path separators, the sparse-file size test expects full-length counting because NTFS allocates an extended file in full, and the failed-deletion sweep test holds the directory open as the working directory, since Windows ignores a directory's write bit.

- 37ac969: Self-update no longer fires from inside a Git hook (`GIT_INDEX_FILE` or `GIT_EXEC_PATH` set). A host command run by a pre-commit or pre-push hook could otherwise start the project's update steps, typically a pull, in the middle of the commit or push, or write update state into a hook's temporary snapshot while the hook deletes it. A project root without `.git`, such as a hook's exported snapshot, never fires one either. `HARNERY_AUTOUPDATE=off` (or `0`) turns it off for a process tree, for tools that run host commands inside their own scratch repository.
- 91550ea: Scheduled backups now run on Windows. The SessionStart snapshot used to start through `bash`, which a Windows machine often lacks or resolves to the WSL launcher, and that launcher cannot run the Windows CLI path, so the snapshot never ran. Session start now launches a small background worker on the same Node or Bun runtime that runs the hook, and that worker runs the CLI with the same runtime. The log, its rotation past 256 KiB, the start and exit lines, and the status file keep their current format. A CLI that cannot start is still recorded as exit 127.
- 3d71722: The commit guard groups a committer with its own subagents again. When the hook passes no session, the guard now uses the committer's own session id, the value its subagents carry, so a parent committing a subagent's work is no longer blocked by its own team.
- 328561c: The `harn-computer` routing puts an agent app's own browser (a built-in pane, or the app's control of the person's Chrome) last, after every other route failed, and never uses it for a sign-in. "Show me" now counts as asking to open a page, which opens in the default browser. A request for a result no longer reads as permission to build and push a new integration.
- 4e7a6c1: The `harn-computer` routing names the agent apps' own browser tools (the Codex app's connected-Chrome and side-browser tools, Claude Desktop's browser pane) and requires a yes in the chat before the first call. Reading the person's open tabs, including tabs earlier work left open, counts as using their browser.
- 8c2ac8c: `harn computer` on macOS: `status` lists agent-desktop's command hosts and `down` stops them (left alone while another agent holds the desktop, exit 3). agent-desktop calls time out after 30 seconds plus the wait they ask for instead of 120 seconds, and a timed-out call restarts the command host. `doctor` names the app a macOS permission grant belongs to, explains Cua Driver's `permissions_pending` and a stopped daemon as failing checks with next steps, and reports unknown Automation as information. The skill covers agent-desktop's window-less `launch` and its unsaved headless edits.
- f1a6b30: `harn computer` now names the right agent when it acts on another project's `.harnery/` (`HARNERY_COORD_ROOT_OVERRIDE`) than the one its session is registered in. It used to find no session in that root and label the caller after the operating-system user (`shell-<user>`), so the approval dialog did not say which agent was asking, and every such agent shared one approval and one lease. The owner is now looked up in the project that registered the session, through the adapter's project directory, the roots enclosing the working directory and the acting root, and the git-derived roots, and only a verified match (session id or pid map) counts there. The dialog, the approval and the lease carry that agent's id and name, while the approval stays scoped to the project the command acts on. The dialog also says which project the agent is working in. A sole live agent in the acting project no longer stands in for a caller whose own session is found elsewhere. The new `resolveOwnerAcrossRoots()` in `harnery/core/agents` does the lookup, and `LeaseOwner` gains an optional `sessionProject`.
- b38b911: Correct the `harn-computer` skill's route into the person's signed-in browser. Attaching through `browser_prepare` with an existing profile needs a driver-level grant that covers every agent on the machine, so the skill now tells agents to drive the person's own browser window through accessibility (agent-desktop refs or cua element tokens), which attaches nothing, after the person says yes.
- cf1eb59: The generated instructions and the `harn-computer` skill now route web and desktop work in three steps: what the task is, how to do it, and how the person receives it. Agents work invisibly first (APIs, CLIs, files, `fetch`, headless `browse`), deliver results in the chat as an answer, a link that reproduces the page's state, or a picture of just the relevant part, and open a page in the person's browser only when asked. The desktop is for a desktop program with no file or API route, a site that refuses the headless browser, or work the person continues in a window no link can hand them. The skill also covers asking once at the start for every sign-in and approval a task needs, keeping the desktop, outside-change and message approvals separate, the `browse --login` sign-in path, stopping instead of escalating to riskier tools, and checking the screen before the first capture. This replaces "the default whenever work needs a visible window", which sent agents to the desktop merely to show a page.
- 8fd924f: Stop the `harn-computer` skill from sending a person to sign in inside a driver-owned isolated browser. That browser runs under the DevTools protocol, so sites such as Google flag it as automation, show bot checks and may lock the account. The skill now keeps isolated browsers for pages that need no sign-in, asks before attaching to the person's running browser when their session is needed, and falls back to the plain `browse --login` window for a sign-in.
- e915a57: Make computer use the default for work that needs a visible window. The generated instructions, the `harn-computer` skill and `browse --headed` help now send agents to the computer command when they show a person a page, use the person's real browser, or operate a desktop app. APIs, CLIs and headless browser tools stay first for reading and checking data, and an automation-controlled headed window is kept for what only Playwright provides.
- 55b8bec: Respect Set-Cookie default paths and Max-Age precedence, reject malformed Max-Age values, and keep deletion cookies expired even when their date predates the Unix epoch. Correct the fallback parser for combined Set-Cookie headers without splitting Expires dates.
- 2e13a01: The durable history lease (mailboxes, approvals, name history and other append-only records) no longer jams on Windows. Like the log segment lease, an empty lease left by an interrupted claim is removed instead of blocking every writer, a lease that is not a directory fails closed, and a release blocked by a reader's open file is retried instead of silently leaking the lease.
- c5bc579: `harn fetch` is now signed in after `harn browse --login` on Windows, macOS, and Linux, not only under WSL. When the plain sign-in window closes, Harnery reopens the browse profile headless with the same installed Google Chrome, reads the cookies for the sign-in site's registrable domain and its subdomains, and merges them into the shared cookie store that `fetch` reads. Cookies for other domains are never copied. A failed read is a warning and the sign-in still stays in the profile; `--no-cookies` or `HARNERY_BROWSER_LOGIN_SYNC=off` skips the copy.
- 7141b83: `init` now installs its Git hook regions in each checked-out first-level submodule as well as the project, and `init --check`, `doctor` and `deinit` cover them too. A commit made inside a submodule runs that submodule's own hooks, so before this the commit guard and claim pruning never ran there, and the session-start wiring warning told people to run `init`, which did not fix it. A submodule whose `core.hooksPath` already points at the project's hooks folder counts once. The wiring check also accepts an absolute `core.hooksPath` on Windows (`C:/...`); it used to treat that path as relative and report the guard as missing.
- bb401cb: Sealing a shared log segment no longer fails on Windows. Emptying the active file after a rotation opened it with `O_TRUNC` and no `O_CREAT`, which Windows rejects with `EINVAL`, so every rotated log family, including the governor service log, stopped at its first seal. The file is now opened for writing, checked against its parent directory, and then truncated through the open descriptor, so a path swapped in between is never emptied.
- 26ab32d: Background work no longer opens terminal windows on Windows. The session-maintenance worker starts detached with no console, so every console program it ran (the artifact sweep calls `git ls-files` once per candidate) got a new console of its own, and Windows Terminal showed each one as a window: one about every three seconds for the length of the sweep. The artifact sweep's `git` call, presence `git`, the process-log wrapper, the backup scheduler, the session-sync script, and the session-maintenance and runtime-context-retry workers now all spawn with `windowsHide`.
- 557d1a3: Hook sound and session-sync scripts now run on Windows. Harnery used to start them with whatever `bash` came first on PATH, which on Windows is often the WSL launcher: it cannot open a Windows script path, and it fails when no Linux distribution is installed. Harnery now finds Git for Windows' bash (through `git --exec-path`, the standard install folders, or PATH) and never uses the WSL launcher. Set `HARNERY_BASH_PATH` to choose a specific bash. When no usable bash exists, these optional scripts are skipped quietly.
- 8c4446a: Render repeated object and array references in colorJson without falsely marking them circular. Guard cycles introduced by toJSON and handle toJSON returning the original object without unbounded recursion.
- c133f92: `browse --login` refuses while a Chrome window already has the sign-in profile open, instead of starting a second sign-in that ends at once and copies nothing. A detached sign-in's background process now prints the host's command name.
- a4531da: The OpenCode plugin runs on Windows. When `harnery.json` names a launcher path, the plugin used to spawn it with `bash`, which cannot run the POSIX launcher script on Windows; it now runs the launcher's sibling `run.mjs` through Node, the same command `harn init` writes for native Windows hooks. Tool shells also get the Bun install directory on their PATH when it holds `bun.exe`.
- 1ecd0d7: The dashboard's Permissions page lets a person change their own computer-use
  mode for the project (off, ask before each task, ask once per session, on, or
  the default). It runs `computer mode`, so loosening still shows the
  confirmation pop-up; the page waits for the answer and reports whether the
  mode changed, was declined, or timed out. The change is accepted only from a
  browser on the same computer: requests through a tunnel or proxy, or posted
  from another site, are refused, and remote viewers see no control. Every
  other setting on the page stays read-only.
- a7a4665: The `harn-computer` skill now says that some chat apps show a local picture in an agent's reply only as a link (Claude Desktop's Code tab), while others show it inline (the Codex app), so the sentence that goes with a picture must make the point on its own.
- 91df104: The managed Git hook regions are now identical on every platform. They used to differ between Windows (`node agent-coord.mjs`) and Linux or macOS (`agent-coord`), so a checkout reached from two systems, such as a Windows folder opened from WSL, flipped between two forms that each reported the other as stale. The region now runs the `.mjs` launcher with Node when Node is on PATH and the POSIX launcher otherwise. Run `init` once to refresh existing hooks.
- 82a3939: Quote CSV headers and values containing carriage returns so embedded line breaks remain inside their fields.
- ca792cc: The presence relay daemon and the governor background service now start on Windows. Both spawned `bin/harn` from a `new URL(...).pathname`, which on Windows is `/C:/...` (so the existence check failed and the relay silently fell back to git refs) and names a POSIX shell script Windows cannot execute. They now run the CLI entry with the current runtime (`process.execPath`), like the self-update runner, through a shared `harnCliEntry()`. The relay daemon is also pinned to the project that started it (`HARNERY_COORD_ROOT_OVERRIDE`), so an inherited project directory naming another checkout no longer makes it exit with "no relay configured".
- f97f5a4: Fix the shared log rotation lease on Windows. Releasing the lease no longer fails silently when another writer is reading its owner record, which left the lease held and made every later writer time out. A claim now takes over an empty lease directory left by an interrupted writer, and a lease path that is a file or symlink fails closed instead of being replaced.
- d180e03: On Windows, an agent's own pid-map anchor now verifies against the process start time, so a nested agent whose shells inherit another adapter's session id resolves to itself instead of to the session that spawned it. The owner lookup also stops treating a recycled Windows pid as the process that first recorded it.
- b5cb467: Keep HTTP request timeouts active until response bodies finish reading, including bodies drained before a retry. Clear the timer when response handling fails and start it after request-body serialization succeeds.
- 9033788: `harn tokens --format plain` now prints one tab-separated line per file (token count, then path), and an unknown `--format` value is refused instead of ignored.
- 51eb5cf: `harn web up --prod` and `harn web start` now rebuild the dashboard before starting when its production build is missing or was made from different sources, so pages added by an update no longer return 404 until someone runs `harn web build`. Each build writes a source stamp into the build directory: Git tree hashes of `web/` and `src/` plus uncommitted changes in a checkout, or modification times elsewhere. A build without a stamp counts as stale. The check runs after the port check, prints one line saying why it rebuilt, and starts the server only if the build succeeds. `--no-rebuild` serves the existing build as before.
- 8f5580e: `agents whoami` names the calling agent when it acts on another project through `HARNERY_COORD_ROOT_OVERRIDE`, looking the session up in the project that registered it and reporting both roots, instead of failing with `session_generation_unavailable`.
- 6bb5ed2: Every child process Harnery starts now passes `windowsHide: true`, so a background process on Windows no longer opens a terminal window when it runs git, ps, rclone, ripgrep, an adapter CLI or any other console program. The earlier fix covered the paths that had been seen opening windows; this one covers the remaining 65 calls. The two `--login` launches of Google Chrome stay visible on purpose, because the person signs in to that window. A new check, `bun run check:windows-hide`, which also runs as a unit test, fails when a `node:child_process` or `Bun.spawn` call in `src/` leaves the option out. A call that is meant to show a window carries a `// windows-hide-allow: <reason>` comment on its line or the line above.

## 0.47.0

### Minor Changes

- 522f448: New opt-in project self-update, fired by agent activity instead of a
  scheduler. With `"autoUpdate": { "enabled": true, "steps": [...] }` in
  `.harnery/config.jsonc`, every prompt, session start, and host CLI command
  built on `createHarneryProgram` calls a tick whose hot path is one stat of a
  throttle stamp. When the stamp is older than `checkMinutes` (default 15), a
  detached run compares HEAD with the upstream branch through `git ls-remote`
  (no fetch), fingerprints the configured `watch` paths, and runs the project's
  own `steps` only when the branch moved, a watched path changed, or the last
  run failed. `dailySteps` run at most once a day. A step's `harnery-notice:`
  output lines reach each agent session once, through the prompt and
  session-start hooks, as `Auto-update:` lines; exit code 75 marks a run that
  needs a person. Harnery also adds a notice when an update changed agent
  instructions or hook settings. New `autoupdate status|check|run` command, new
  config keys under `autoUpdate`, and `readAutoUpdateConfig()` in `core/config`.
  Projects without the section are unchanged.
- 955b7c6: Claude Code children that Harnery spawns (`agent()` in `run` workflows and the
  `harnery/lib/headless` claude-code backend) now load no MCP servers and no
  claude.ai connectors by default. They pass `--strict-mcp-config` with an empty
  `--mcp-config` and set `ENABLE_CLAUDEAI_MCP_SERVERS=false`, which keeps about
  130 unused connector tool schemas out of every turn. Project settings, hooks,
  and `CLAUDE.md` still load. A stage that needs a connector opts in with
  `agent(prompt, { mcp: "inherit" })`, or names exactly the servers it needs with
  `mcp: { mcpServers: {...} }`; `runHeadless` accepts the same `mcp` field. The
  new `ClaudeMcpMode`, `claudeMcpLaunch`, `CLAUDE_NO_MCP_ARGS`, and
  `CLAUDE_NO_CONNECTORS_ENV` are exported from `harnery/lib/headless`.
- fc87618: New opt-in `computer` command drives a Windows desktop (native or from WSL2)
  through one pinned, checksum-verified desktop driver, called through its CLI.
  It stays inert until a project sets `"computer": { "enabled": true }` in
  `.harnery/config.jsonc`. `computer install` previews the pinned download and
  applies it with `--yes`; `status`, `up`, `down`, `doctor`, `tools`, and
  `describe <tool>` manage and inspect the driver; `call <tool> [json]` runs one
  tool call. Each call takes a desktop lease shared by every agent on the
  machine, so a second agent waits (bounded) and then exits 3 naming the holder.
  `computer lease status|acquire|release` manage it directly. A call without
  `session` uses the agent's name, and inline base64 screenshots are redacted
  from the output unless `--keep-screenshot` is passed. With computer use
  enabled, `init` also renders a `harn-computer` skill and one pointer line in
  the instructions block; other projects' rendered output is unchanged. New
  config keys: `computer.enabled`, `computer.idle_seconds`, and
  `computer.wait_seconds`, read by `readComputerConfig()`.
- a917a83: `HarneryProgramContext.headerPolicy(host, name, value)` lets a host CLI check
  each `-H` header `fetch` was given before any request is sent. A refusal stops
  the run with the host's message and a nonzero exit. The new
  `FetchHeaderDecision` type is exported from `harnery/commander`.
- d3beb3c: `grep` now clips printed lines at 500 characters by default instead of 300.
  On the context bench's v2 tune split, a 300-character clip cut a line that
  held an answer, and 500 kept every claim the unclipped search found while
  still roughly halving the output. `--max-columns <n>` and `--max-columns 0`
  work as before.
- 2015671: `grep` now bounds its output. A search shows at most 50 result rows unless
  `--limit <n>` or `--all` is given, and clips each line to 300 characters
  (`--max-columns <n>`, `0` for no clipping). When rows are left out, a count
  pass supplies the totals and the last line states the matches and files left
  out and the `--page <n>` that continues. Pages are cut from one sorted order,
  so consecutive pages never repeat or skip a row and both engines select the
  same rows. The `--json` envelope adds `limit`, `page`, `available_matches`,
  `available_files`, `omitted_matches`, `omitted_files`, and `next_page`, plus
  `clipped` on a clipped row.
- 8681297: `grep` no longer bounds result rows by default; `--all` is removed. Every
  default tried from 50 to 300 rows dropped evidence that an unbounded search
  found, so a search shows every row unless `--limit <n>` sets a page size.
  Paging, the count pass, and the "left out" line with the `--page` that
  continues are unchanged. `--page` now needs `--limit`. Lines are still clipped
  to 300 characters by default (`--max-columns`).
- 5699e05: Add the project-only `hooks.portableCommands` setting. When it is `true`, `harn init` writes `agent-hook <event> --adapter <adapter>` from `PATH` as every adapter hook command on every OS, adds the same command as each Codex `commandWindows`, and `init --check`, `harn doctor` and the session-start drift nudge treat that form as current everywhere. A project that commits its adapter settings and is cloned on Windows, Linux, WSL and macOS keeps one committed form. Projects without the setting are unchanged.
- aa83037: Per-prompt context now carries only news. The peer table reprints when a live
  peer arrives, leaves, changes lifecycle, or changes its claims, not when its
  activity changes; peers with no recent heartbeat are counted in `+N more`
  instead of listed, and unnamed sessions show their full instance id. The
  Stop-enforced turn-ritual reminder appears on a session's first prompt, after a
  compaction, and after a bounced turn. `agents status` prints a compact box
  (task, lifecycle, files, peers, time) with diagnostic rows only when they
  report a problem; `--full` prints every row.
- 988ee79: `fetchWithJar` and `harn fetch` now follow redirects in the client for every
  `redirect: "follow"` request, with or without a cookie jar. A cross-origin hop
  keeps only `User-Agent`, `Accept`, `Accept-Language`, and `Range` from the
  caller's headers, and a cross-origin 307 or 308 on a request other than GET or
  HEAD throws instead of resending the body. Same-origin hops are unchanged. The
  `clientRedirects` fetch option and `HarneryProgramContext.clientRedirects` hook
  are removed because client-side following is now always on.

### Patch Changes

- 1e515de: `docs lint` now lists error violations before warnings in its report. In a
  repository with thousands of advisory warnings, the error that fails the run
  used to sit deep inside the list, past where a truncated or skimmed output ends.
- 49bc50a: `docs lint` and `docs metadata sync` now name the accepted values when they
  reject a document's `status`, a `relations` key, or an `access` field. For
  example, a plan with `status: active` reports "use one of: proposed,
  in-progress, shipped, abandoned", so the fix needs no trip to the validator.
- 26beb83: Run the source CLI and adapter hooks on native Windows without Bash. Add Node launchers, support Windows process creation tokens, handle unsupported directory fsync separately from mandatory file flushes, and interpret state permissions through the platform's inherited ACLs. Keep POSIX permission and directory flush checks on Unix. Start the dashboard without shell-specific port expansion, launch its semantic reader through the active runtime, hide background subprocess windows, and build with native filesystem paths and cleanup.
- 0c858ca: Launch bundled coordination helpers through their native JavaScript entrypoints on Windows. Preserve argument boundaries, stdin, and nonzero guard exits for task declarations, claims, canonical events, recovery commands, and hook journal effects. Keep background helper windows hidden.

## 0.46.1

### Patch Changes

- f6930cf: A refused file claim now names the coordination ledger's actual refusal reason (for example `heartbeat_missing`) instead of the generic "V3 authority is unavailable", and records a `claim_authority_refused` diagnostic. A regression test confirms a Claude Code session with no open turn can still acquire a claim.
- 2271474: Stop no longer bounces a Claude Code agent whose foreground command was moved to the background to deliver a user message. While that task is still running, the status-check and status-box demands wait for the turn its completion notification starts; task declaration and session naming stay enforced, agent-chosen background runs and monitors earn no exemption, and a handoff older than 30 minutes stops deferring.

## 0.46.0

### Minor Changes

- 5a2affb: Record every finished admission ticket in a persistent history and add `admission history` to report queue wait, hold time, what each ticket waited behind, and timed-out or abandoned tickets. `AdmissionHandle.release()` accepts an optional `{ exitCode, signal }`.
- 08f1cf6: The agent hook queues heavy shell checks for an admission slot when `admission.guard.resource` is configured, rewriting each typecheck, full test suite, or build segment into `admission run` for Claude Code and Codex. It also denies `git commit-tree`, which builds a commit that skips the index lock and pre-commit checks; `HARNERY_ALLOW_COMMIT_TREE=1` overrides.
- b8f30b2: `admission run` reads per-resource defaults (capacity, timeout, memory-pressure deferral) from `.harnery/config.jsonc` `admission.resources`, runs nested calls on a held resource directly through `HARNERY_ADMISSION_HELD`, honors `HARNERY_ADMISSION_SKIP=1`, and defaults its queue to `/tmp/harnery-admission` on POSIX so sessions with a private `TMPDIR` share one queue.
- 563bf57: Cap every critique invocation at 160 vision calls. `qa-run` tile budgets, `review-pack create --max-tiles`, and `browse --check-critique-max-tiles` stop at 160, and `review-pack judge` refuses a larger pack without calling the provider. Job files that asked for more than 160 tiles are now rejected. Signoff on a page whose complete review would need more than 160 tiles now passes on a sampled critique that kept every edge band, gate hit, and required scope, recorded as `coverage_mode: "sampled"` on the run's critique row and the pack's critique record.
- fb9dcdb: Record the tokens each critique tile spent. `CritiqueProvider` receives an optional `reportUsage` callback; the judge stores each tile's usage in `critique_pool.tile_timings[].usage`, sums it in `critique_pool.usage` (with `tiles_unreported` for backends that report nothing), and prints the totals in its log and in `review-pack judge`. `runCritique` returns the same totals as `usage`. New toolkit exports: `CritiqueUsage`, `CritiqueUsageTotals`, `addCritiqueUsage`, `sumCritiqueUsage`, and `formatCritiqueUsage`.
- deb4783: `agents ping` now reaches agents on other machines that share the repo's origin. A name not known locally is matched against other machines' presence and recent mail senders, queued in this machine's `refs/harnery/mail/<machine>` ref, and imported into the recipient's inbox when its machine next fetches. New `presence mail` shows unacknowledged cross-machine messages (ADR 0222).
- 10acd5f: Peer messages now copy a verified, safely addressable direct parent and report
  each recipient's actual result. Exact generation checks and stable operation
  IDs prevent retries from selecting a different task. Replay-only attempts keep
  missing history unknown, and a parent copy that exceeds the existing 4000-byte
  limit fails explicitly. Agent show and status expose the selected task's parent
  relationship and its evidence source without changing claim or lifecycle
  authority.

### Patch Changes

- 05264ed: Honor explicit QA capture bands within the selected provider's declared pixel limit. Keep planning and capture consistent, with a conservative default when usable sizing metadata is absent.
- 5321034: Make tool-use hooks and cold ledger reads cheaper. The pre- and post-tool-use hooks answer their session-name checks from the heartbeat cache and read the full ledger only when that cache cannot decide, which brings a hook pair from about 1.3 seconds to 0.3 seconds on a 22 MB active segment. Event validation checks only the union member named by `event_type`, and canonical JSON skips Unicode normalization for ASCII strings and keys; both produce identical results and roughly halve the remaining full-read validation cost.
- e9f93b9: Prevent incomplete layout and content scans from passing. Add an explicit traversal budget for larger pages. The clipping check supports pure two-dimensional translations and keeps unsupported transforms unknown.
- a616436: Detached `admission run --detach` jobs now wait out configured memory pressure before queueing, record that wait in the history, and pass `HARNERY_ADMISSION_HELD` to their command, matching foreground runs.
- abbc3ed: `docs metadata sync --check` now rejects lifecycle timestamps later than the current time (with a 10-minute allowance for clock skew). When a committed `status_changed_at` is already in the future, sync accepts a correction to a time that has passed instead of pinning the impossible value until the clock catches up.
- a8edf2d: Send a cookie with no leading-dot domain (host-only) to its exact host only, in `fetch`, `cookies header` and every redirect hop. Domain cookies still reach subdomains. `fetch` now follows redirects itself whenever a cookie jar is in use, so each hop takes its Cookie header from the jar and saves its own Set-Cookie. Set-Cookie parsing drops a Domain that does not cover the response host and cookies that break their `__Host-` or `__Secure-` prefix rules, and browser cookie injection skips such cookies. Secure cookies are also sent to loopback hosts over HTTP, as browsers do.
- 088371e: Validate a V3 producer state with the reader's own validator before publishing it, so a state no reader would accept fails in the hook that produced it and the previous file stays in place. One invalid producer-state file no longer fails every listing in the checkout: listings skip it and record a `producer_state_invalid_skipped` diagnostic naming its adapter and session hash, `agents health` and `ledger-v3 status` report it by name, and readers that target that session's own state still fail closed. Pending runtime contexts reconciled past the retry limit by an externally driven retry are now readable.
- 0206ef8: Key diagnostic home-path pseudonyms with a per-install secret so a shared bundle no longer lets anyone confirm a guessed user name by hashing it. The secret is created on first use at `$XDG_STATE_HOME/harnery/diagnostic-identity.key` (default `~/.local/state`, mode 0600) and never enters a bundle. Pseudonyms stay stable on one install and distinct per home; finding and timeline IDs derived from home paths change once on upgrade.
- 42c1f3f: Choose default log segment seal times after acquiring the family lease so concurrent writers preserve manifest ordering.
- 1ac1cba: Keep page review source checks stable after temporary capture overrides. Correct terminal-line detection around inline markup and boxed code while retaining checks for genuine prose runts.
- 3b45f56: Under WSL, copy a site's cookies from the Windows sign-in profile before each headless `browse` run when the profile changed since the last copy and is closed, so a sign-in made in that window outside a waiting `--login` run reaches headless runs. An open profile is left alone with one log line. Add `browse --sync-login <url>` to run the copy on demand, and `HARNERY_BROWSER_LOGIN_SYNC=off` to turn the automatic copy off.
- b70efbd: Allow browse runt checks to retain an explicitly bounded findings list through
  `--check-runts-max-findings` or `Browser.checkRunts({ maxFindings })`. The default
  50 findings, 5,000-block scan cap, detection rules, and failure behavior stay
  unchanged. Invalid bounds fail before the sweep.
- c8f4c91: Make cold ledger reads and command recording cheaper. A process with no cached read now trusts the authenticated validation checkpoint that writers already keep, when it names exactly the storage being read: it skips the per-event contract and canonical-byte checks, still applies every ledger-level rule, and keeps the result only if it reproduces that checkpoint exactly. Anything else falls back to full validation. A full read of a 23 MB active segment drops from about 430 ms to 90 ms with an identical result. Command output summaries are now staged durably and appended together with the command's completion under one lease.

## 0.45.2

### Patch Changes

- 87ade20: Read context continuity capsules without re-validating the shape Harnery wrote itself. Recovery still reports the repository as unverified whenever a Git read failed, timed out, or returned an empty result.
- b499936: Context samples recorded by hooks no longer take an fsync'd per-session lease. A changed sample now costs 11 file system calls instead of 48, and an unchanged one 5 instead of 42. Recovery completion stays bound to its prepared checkpoint (session, task instance, generation and capsule ID) and uses compare-and-write, so a checkpoint that lands mid-completion is never overwritten. The checkpoint token no longer carries a capsule digest.
- 944f67c: Workspace allocation no longer takes a provider-wide publication lease or scans the reservation directory before writing each claim, and reclaim and cleanup no longer hold a per-binding reclaim reservation. Reclaim still refuses before changing any file when a retained peer workspace overlaps the target, and rechecks that before each destructive step and before removing the worktree.
- e153300: One process-identity check, `verifyProcessGeneration`, replaces `checkPidToken` and `tokensAgree`. A Linux start token written without a boot segment is compared on its tick count: a different count proves a recycled pid, and an equal count stays unknown, so such a token can no longer be read as proof of the same run, and a service whose recorded tick count differs is now reported as stopped instead of unknown.
- fe4a2fe: Service and server stops signal processes on macOS again, and on Linux hosts without Python pidfd support. The start-token recheck before each signal stays, and the semantic service stop sends SIGTERM again after writing its durable stop request.
- 0c43d7e: Context recovery and workflow proofs now decide whether two repository snapshots can be compared through one shared check, `repoComparisonProblems`, which replaces `observationsComparable`. A proof whose snapshots are truncated or lack a branch, HEAD or matching root now reports all repository drift as unknown, the same rule recovery briefings already follow.
- 4c767ab: The governor service, local supervisor and legacy resource observer now share one owner check, one singleton lease, one stop request and one build-status comparison. A failed process probe now reports the governor's generation as unknown, the same as the other two services, and the start refusal wording is the same for all three.
- 42d1123: Workspace reclaim checks liveness, ownership and retained peers once before taking its leases, relies on ordinary cleanup's checks under those leases, and checks liveness once more immediately before the destructive reset. The reclaim preview reads lease holders through the lease module's validated owner reader.
- 68e5971: The workflow resume lock now lives in its own module, so the dashboard's read-only work and codec readers no longer load process-identity code that can spawn `ps`.
- b1a0d2a: A resume lock left by a process on this host that has exited, or whose PID now belongs to a different process, no longer blocks `run resume` or `run reclaim`; it is retired automatically. `run unlock` and the digest-pinned `run reclaim --unknown-liveness --actor --reason` override are gone. To reclaim a run whose liveness evidence is missing or corrupt, pass `run reclaim --force --yes`; it still refuses active evidence and records one `reclaim_forced` event in the workspace ledger.

## 0.45.1

### Patch Changes

- 137efc5: Claim log and durable-history leases atomically. The owner record is written and synced in a private claim directory, then renamed into place, so a writer stopped mid-claim no longer leaves an ownerless lease that blocks every later append until someone removes it by hand. An empty lease directory left by the earlier protocol is replaced on the next claim. A lease whose owner record is empty or malformed still fails closed, and the timeout now says it has no valid owner. Release and stale recovery rename the lease aside before deleting it. A writer that found the lease released between two checks no longer reports it as the wrong type.
- 863a760: Session start no longer waits for storage maintenance. The journal and image janitors, the artifact sweep, V3 archive cleanup and the automatic maintenance pass now run in a detached worker, so an adapter that stops a slow hook still receives the session context. Artifact inventory sizes each workspace and finds its newest change in one walk instead of two. The cleanup time budget now covers deletions rather than the inventory that precedes them, so a slice can delete more than one entry. A sweep that deleted nothing waits a full interval before retrying instead of one minute.
- d92359d: Failed agent launches retry again. Since 0.44.0 a rate limit or provider error ended the agent on its first attempt and charged the work budget, because retries required no-effect evidence that no adapter can produce. A failed spawn now retries unless the binary is missing, and a run that failed only on missing binaries or provider errors is uncharged (ADR 0221, superseding ADR 0213).
- 0efe61c: Dashboard action buttons go back to plain requests. The per-command receipt store, the command status route and the browser recovery panel added in 0.44.0 are removed (ADR 0211, now withdrawn).
- 2d4426a: Server and tunnel commands work again. Since 0.45.0, a server record written by an earlier version made `servers` listing, stop, gc, unregister and port allocation fail, and every tunnel started before the upgrade showed `unknown`, so tunnel file links, `tunnel down` and `tunnel reload` refused. Server records are back to schema 1, tunnel readiness uses the live state check, and stopping a server signals its process group again so child processes stop with it. This reverts ADR 0220, now withdrawn.
- f7b26fd: Session start does less work. The stale sweep and cache cleanup no longer take a generation-custody lock per instance or run a crash-recoverable delete protocol for heartbeat and pid-map cache files; those files are disposable copies of the coordination ledger. This reverts the 0.44.0 change recorded in ADR 0215, which is now withdrawn.
- a3a15d0: Removes two 0.45.0 additions that nothing needed. The per-turn content rollback command and its `./core/turn-rollback` export are gone; no hook, command or workflow called it (ADR 0216, withdrawn). Dashboard tabs alert on their own again instead of electing one recipient through `/api/attention`, which wrote a file per tab every 2 seconds and silenced every tab when the request failed (ADR 0217, withdrawn).
- b958987: Hook signals and authority writes are cheaper. Each hook signal no longer takes a second generation-custody lease, and each authority write no longer rereads every producer state file to confirm the writer's generation. A workflow child still publishes `agent.end`, the resume-cache boundary, only after its terminal is recorded, and a terminal recording failure now fails the run instead of being logged. This reverts the generation-custody part of 0.44.0 (ADR 0214, now withdrawn).

## 0.45.0

### Minor Changes

- 3a5521a: Add preview-pinned, audited recovery for unknown workflow liveness and abandoned resume locks. Confirmed recovery requires an actor and reason, writes durable intent before effects, and preserves unknown outcomes after interruption. Keep active owners, workspace authority, retained peer reservations, and existing lease checks protected.
- 6c978aa: Tunnel readiness now requires the original registration receipt and saved process generations. Commands retain unknown state instead of reusing or replacing it, and file links use only verified ready tunnels.

  The toolkit replaces `isTunnelStateLive` with `tunnelReadiness` and a mandatory verifier. Embedding hosts can use `createTunnelReadinessVerifier` from `harnery/core/servers`. Cloudflare state uses only `cloudflared_pid` and `cloudflared_start_token`; obsolete provider fields remain unknown and cannot authorize actions.

- 3832b99: Add explicit per-turn content capture and reviewed exact-path rollback in owned
  local Git workspaces. Preserve separate staged, unstaged and untracked content,
  refuse stale or overlapping authority, and retain unknown outcomes after an
  interrupted capture or restore.

### Patch Changes

- 223e20c: Give local server registrations immutable receipts and serialize registration, activity, stop and cleanup by ID. Export the existing no-clobber lease primitive for host launch custody. Preserve exact receipt custody through asynchronous host effects. Refuse live duplicate registrations, stale cleanup and older records without custody. Tunnel lifecycle commands preserve launch witnesses, use retained process handles and keep uncertain state instead of terminating processes by PID, command line or port.

  Serialize tunnel lifecycle and actual Tailscale routes across provider effects. Atomically retain pending provider intent before effects, publish ready state only after success, and preserve route custody when cleanup fails.

- cae43d9: Honor configured project-state permissions for rollback indexes and newly created state directories.
- 18f4d4b: Bind service and server signals to retained Linux pidfds or Windows process handles. Refuse direct signals when native handle support is unavailable, preserve durable service stop requests, and keep Windows process creation tokens consistent across native and standalone readers. Remove the unreachable legacy resource service launcher.

## 0.44.0

### Minor Changes

- 4bd8654: Report unreadable repository observations as unknown in checkpoint recovery and workflow proof. Failed reads no longer claim a checkpoint match or cleared dirty paths.

  Guard governor, supervisor, and server stop signals with a process-generation recheck. Missing or different start tokens send no signal. Service status reports generation, running and installed builds, and whether a restart is needed. Server records with unknown identity remain visible; arbitrary stop commands and automatic adoption from old tunnel state are removed. Registry stop controls a tunnel's recorded gate; saved provider-helper PIDs lack generation evidence and are left alone.

  Preview `run reclaim` without `--yes`. Both salvage and discard now prove run inactivity and workspace ownership, and hold the resume, binding, and repository leases before changing files. Refusals leave workspace files untouched. The raw reclaim preparation helper is no longer a public export; callers use the guarded provider operation. See [ADR 0207](https://harnery.com/decisions/0207-fail-closed-on-unknown-state/).

- bf87b5a: Add an explicit removal entry limit up to 100,000 for one verified
  caller-owned managed artifact. Keep the 10,000-entry default and all existing
  path, ownership and hold protections.
- 3e5c1f0: Add a portable ZIP toolkit for embedding hosts, with bounded decoding, checksum validation, collision checks, and extraction that rejects existing symbolic links. Existing outputs require an explicit overwrite option, and atomic replacement preserves other hard links to an existing file.

### Patch Changes

- e1bc022: Keep governor runs moving after a planner returns an invalid dependency graph. Record the failed plan and charge the existing replan budget, then let the governor retry within its frozen limits. Workflow, storage, and persisted review-input failures keep their existing error behavior.
- 4f21b48: Add guarded removal of clean repository copies inside an owned artifact. The command refuses unpublished HEAD, branch and tag commits, uncommitted work, and registered worktrees while preserving the surrounding artifact and evidence.
- 1631d37: List pending and recently surfaced task messages in context recovery briefings. Recovery leaves inbox receipts and checkpoint history unchanged.
- 232b5c4: Bind context recovery acceptance to the exact prepared checkpoint and task instance. Refuse stale or mismatched acceptance without changing newer state, and keep repeated completion idempotent.
- 5ec2fac: `harn doctor` now reports the `node` executable on PATH. Under Bun it previously showed the Node version Bun emulates, which could hide an old or missing Node install. A missing Node under Bun is a warning, and Node older than 20 still fails.
- 79dd3e2: Make session-name Stop remediation open a fresh verification boundary before requesting the exact display, so a previously rejected reply cannot keep recovery pending.
- 2c09514: Stale workspace lease recovery no longer strands the winner. The winning claimant now moves its recovery directory to a private name before emptying it, so a contender's claim can no longer replace the emptied directory and fail the winner's cleanup after it already holds the lease.
- 229f842: Keep literal inline-code contents when checking Markdown heading anchors. Angle-bracket text and underscores inside matching code spans now survive markup removal, while actual HTML tags outside code still disappear. Matching backtick runs and duplicate headings retain their heading-anchor behavior.
- d67c8a6: `browse --login` under WSL now keeps browser-session cookies and reports where the sign-in ended. Before the Windows sign-in window opens, the dedicated profile is set to continue where it left off, so closing the window no longer deletes cookies that have no expiry date, and the headless read restores the last session so those cookies are copied into the store. The read also lists the pages left open on the sign-in site and prints the last one as `[--login] Last page: <url>`, plus a JSON `login` summary on stdout with `lastPage`, for sites whose landing address carries a per-session token. Closing the profile now fails loudly when a Chrome process survives, and both the sign-in and the read refuse to start while Chrome is still open on the profile instead of handing off to the open window.
- f213979: Record mailbox drains as injection-unconfirmed instead of claiming delivery before hook output succeeds. Approval decisions remain separate from unread message notifications.
- 340224a: Allow explicitly named copied Harnery state inside an authenticated caller's owned managed artifact while preserving live workspace, artifact record, peer claim, Git and path protections.
- b9a3beb: Bind peer pings to known task instances, including stale and done recipients. Route CLI and web messages through the private instance inbox, surface them after native output succeeds, and provide a supported inbox watcher without changing presence or file claims.
- df42f60: Keep private home-path owners distinct in diagnostic exports and preserve captured finding episodes and their evidence links during replay. Freeze the producer's output before redaction so replay checks the original result independently.
- b754332: `harn section` now picks the header that exactly matches the query when other headers only contain it, so "Media" selects `## Media` beside `## Media recipes`.
- 40865b3: Keep stale-sweep observations bound to the captured generation. Coordinate cache publication with exact-file cleanup, preserve refreshed and replacement state, and recover retained files after process death without overwriting newer publications.
- 623b80e: Preserve partial output from failed spawns and carry explicit effect and refusal
  uncertainty into retry decisions, workflow proof and work charging. Require
  positive no-effect evidence and observed absent output before granting an
  automatic retry or an uncharged attempt; keep genuinely unstarted processes
  uncharged and stopped.
- 623b80e: Keep workflow terminal writes and cache cleanup bound to the generation captured at dispatch. Fail the run when terminal confirmation fails, reject stale authority mutations and pending replay, and recover held cache cleanup after process death without consuming a replacement generation.
- 987976f: Protect retained peer workspace authority before reclaim changes files. Claim
  publication and cleanup now share recoverable path reservations, while
  unrelated allocations can continue during reclaim preparation.
- 43c6212: The ZIP toolkit now accepts an archive, base, or destination whose parent directories pass through a symbolic link, such as `/tmp` and `/var` on macOS. It still refuses a link at the named path itself or anywhere below it.

## 0.43.0

### Minor Changes

- be5a79d: The shared PreToolUse hook now denies shell `rm` (including `xargs rm`, `find -exec rm`, and `bash -c` forms) and points agents to `<bin> rm`, `git rm`, or `artifacts discard`. `HARNERY_ALLOW_RM=1` on the command overrides.
- cf57ac6: Claude Code forks record their lineage again. Both fork flows now start under the fork's own id, so Harnery detects the parent at session start (from copied rows that keep the parent's session id) or at the fork's first tool call (from preserved message uuids), and treats inherited history from a finished session as a continuation. A fork of a live session is told the parent's name, task, and files and not to end it; peer tables and `agents status` label the parent and the fork; and `agents end` and `agents lifecycle --session-id` refuse a fork ancestor without `--force-ancestor`.
- 8323bce: `tunnel` runs on macOS and Windows and from a single-file host bundle, and its gate allowlist understands ranges. Entries in `tunnel allow` can be CIDR ranges (`203.0.113.0/24`, `2601:db8:1:2::/64`) as well as addresses, and IPv6 spellings are normalized. `tunnel allow add --current` allows this machine's public IPv4 /32 and IPv6 /64 as Cloudflare sees them, replaces only the entries the previous `--current` added, and reloads running gates so public URLs are kept. When the gate script is not on disk (a bundled host CLI), the CLI re-executes itself with hidden `tunnel gate` and `tunnel log-worker` tasks (the log wrapper launcher is now an option of `spawnRotatingProcess`). Process and port discovery gains macOS and Windows paths and tolerates missing tools. `HARNERY_CLOUDFLARED` and the config's `cloudflared_path` name an explicit cloudflared binary, and `HARNERY_TUNNEL_DIR` moves tunnel state. Host programs can mount the command with `registerHarneryTunnelCommand` and refresh the allowlist with `refreshTunnelCurrentAddress`.

### Patch Changes

- 77e4a9a: Settle support-pack decompression reads before closing the verified payload handle, preventing malformed packs from disrupting later file reads.
- 5006cfb: `tunnel down` no longer kills a live tunnel that shares a stale instance's old gate port. After a reboot a new instance can be allocated a stale record's port; stopping the stale record used to sweep that port, kill the live gate, and make the heal loop reroll the live tunnel's public URL on every pass. The orphan sweep also passes `--` to `pgrep`, which had read the `--url ...` provider pattern as an unknown option and never matched a stray `cloudflared`.
- 63a8c42: `harn web up` works again from an npm install. The first-run dashboard fetch now installs the repository root's dependencies as well as `web/`'s, so `next.config.ts` can resolve `playwright`; it previously stopped with `Cannot find module 'playwright/package.json'`. `next dev` now receives one combined preload, `web/server-preload.mjs`, which loads the keep-alive and request-diagnostics hooks. Next merges every `--import` it forwards to its dev server into a single space-joined path, so the two separate preloads made the dashboard exit with `ERR_MODULE_NOT_FOUND` before it started. A cached dashboard with only `web/` installed is fetched again.

## 0.42.0

### Minor Changes

- a61ee57: Add `artifacts allow-big <ref>`, which records the `create --big` acknowledgement on an existing workspace. Work that grows past the per-bundle ceiling after creation can now be exempted from that ceiling while its expiry stays in force; previously the only protection was a hold, which also suspends expiry. The size warning in `list` and `show` now points to this command, and `artifactCapabilities()` reports `allow_big_after_create: true`.
- 26ac453: Bound artifact holds and report disk use. A new hold lapses after `artifacts.hold_days` (default 14) unless renewed by repeating `artifacts hold` with the same id and reason; `hold --days` and `--minutes` choose another window, and embedding hosts can set `persistent: true` (or pass `create --hold-persistent` / `hold --persistent`) for holds that mirror an external lease. When every hold has lapsed, the workspace returns to ordinary retention anchored at the lapse. Holds recorded earlier have no expiry and stay in force, with a warning. `list` and `clean` now report held bytes against an advisory `artifacts.max_held_bytes` budget (default 20 GiB, never deletes), the largest held workspaces, and free disk against `artifacts.min_free_bytes` (default 20 GiB); `meta.warnings` is now a list of sentences, and the per-row warning count moves to `meta.row_warnings`. `create` and `hold` include `usage` and `warnings` from a cached measurement plus a live free-space reading, and `create --big` refuses below the floor unless `--allow-low-disk` is passed. `artifactCapabilities()` reports `hold_expiry`, `persistent_holds`, `held_budget`, and `disk_free_report`.
- 55581ba: Artifact size cleanup no longer deletes a workspace that someone may still be using. The per-workspace ceiling and the repository budget now delete an unexpired workspace only after it has been idle for 24 hours (no file change, renewal, release, or owner heartbeat); set `artifacts.idle_grace_hours` or `HARNERY_ARTIFACT_IDLE_GRACE_HOURS` to change it. Previously a stale heartbeat, which is also what an agent waiting on a human looks like, made a large workspace deletable at the next session start. Both limits now measure disk use (allocated blocks, hard links counted once) instead of file length, so sparse images no longer inflate the total, and held workspaces no longer count toward the repository budget. Inventory rows add `apparent_bytes`, `idle_since`, and `warning`; `create` without `--big` reports `size_ceiling_bytes`. Every deletion is appended to `.harnery/artifact-deletions.jsonl` (kept 30 days), `list` returns `recent_deletions`, and `show` on a deleted workspace names the rule that removed it. The config schema now documents `auto_clean`, `max_bytes`, `max_unit_bytes`, and `idle_grace_hours`.
- 4e44aa6: Add a read-only `disk` command for checkout usage, including nested repositories
  and submodules. Filter by Git state, file type, excluded paths, and minimum size;
  group by directory, repository, extension, Git state, or largest files. Reports
  distinguish allocated disk blocks from file lengths and deduplicate hard links.
- 851ad85: Add `browse --collect [preset]`, a scroll-and-collect mode for infinite feeds. Virtualized lists keep only on-screen items in the DOM, so collect mode scrolls in reader-like steps (mouse-wheel notches, randomized step sizes and pauses, occasional reading pauses and small scroll-backs, all seedable with `--collect-seed`), harvests every item after each scroll and during each pause, de-duplicates by key in first-seen order, and stops on `--collect-max-items`, `--collect-max-scrolls`, `--collect-max-seconds`, idle or end of feed, or a rate-limit or login-wall message. Presets are a data table (`generic`, `x`, `threads`, `bluesky`, `reddit`, `linkedin`, `instagram`, `tiktok`, `mastodon`, `youtube-comments`), and `--collect-item`, `--collect-key` and `--collect-field name=<selector>[@attr]` define or override any of them. `--collect-expand` clicks "show more" buttons with rate limits and action-button guards. Output is a JSON envelope with `items`, `stats` and `stopReason`, or JSONL, to stdout or `--collect-out`. It runs in the normal browse session, so it uses the same profile and cookie jar.

  `browse --batch` now keeps semicolons that sit inside JavaScript quotes or brackets in an `eval` step, so `eval (() => { a(); return b })()` no longer needs escaping. Other verbs still split on every `;`, and `\;` is still a literal semicolon.

- 3367ff9: `browse --login` now opens the installed Google Chrome with nothing attached (the Windows host's Chrome under WSL), which is what `--login --plain` did before. Sites can detect an automation-controlled browser however its launch flags hide it, and some disable the account that signed in through one. The automation-controlled headed window now needs an explicit `--login --attached`, and `--control-file` requires both flags. `--plain` is removed: drop it from `--login --plain` commands, and add `--attached` to `--login --control-file` and other agent-driven `--login` commands.
- 8a0f0d1: Add `claude-desktop share`, which shares Claude desktop sessions between a person's computers through a synced folder (iCloud Drive by default on macOS). Each machine publishes its recent sessions under its own folder and imports every other machine's, so a session started on one computer is listed and resumable on the other. A remote transcript replaces a local one only when the local file is missing or an exact prefix of it; longer, diverged, or live local transcripts are never overwritten. Dry-run by default; `--yes` applies.
- 0d8e637: `harn init` now writes a `timeout` on every Codex hook entry: 20 seconds for most events and 3 for `SessionEnd`. Codex's default is 600 seconds, so a stalled hook could hold a tool call for ten minutes; a timed-out Codex hook fails open and the tool proceeds. Existing entries gain the value on the next `init`, and `harn doctor` and the session-start re-wire notice report a missing or different timeout as stale. Changing an entry changes its Codex trust hash, so re-approve the hooks in Codex after re-wiring. Other adapters are unchanged, and a hand-set timeout on their entries is preserved.
- 0abaa43: A project can now route Windows-native Codex hooks through a resident WSL bridge by setting `hooks.codexWindowsBridge.entryPoint` in `.harnery/config.jsonc` (project config only). `harn init` then writes a `commandWindows` on each Codex hook that runs the named command when it is on `PATH` and the working directory is a WSL path, and the usual command otherwise; removing the setting removes the field, and `harn doctor` reports a missing, different, or unexpected `commandWindows` as stale. The value must be a plain command name. Codex hooks now also leave a start marker under `.harnery/active/hook-runs/` that is removed on completion, and a new `codex:hook runs` doctor check reports runs from the last 24 hours that never finished, which is what a hook Codex killed at its timeout looks like. A `codex:Windows hook route` check reports the opt-in. See decision record 0197.
- d88520c: Add rm for guarded removal of untracked local outputs, with an explicit allowed root, preview by default, and protection for source files, coordination state, symlinks, and peer claims. Agent instructions now direct local cleanup through this command.
- 90e7981: Add `servers adopt` to register running servers that never registered, and per-type port ranges: `.harnery/config.jsonc` `servers.port_ranges` with `servers port <type>` and `allocateServerPort()`. `servers.idle_hours` and `servers.owner_stale_hours` set the `gc` defaults.
- 6d301fc: Add a local server registry (`harnery/core/servers`) and `servers list|stop|gc|logs|open|register|unregister|touch`. Tools record the servers they start under `.harnery/servers/`; the list also scans for listening processes inside the project that never registered. `gc` stops idle session servers whose starting agent has ended. Tunnels now register on `up` and `reload`, are removed on `down`, and are adopted when found running without a record.
- 62d79a1: Add `artifacts remove <ref> --reason <text> [--yes]` to preview or immediately
  delete one reviewed workspace belonging to the current agent. Removal preserves
  holds, peer claims, tracked files, and filesystem safety checks, and records
  the reason and actor in the deletion log.
- 0bf3fc2: `tunnel up` now requires a path scope. Pass `--allow-path <prefix>` (repeatable) to name the URL paths the tunnel shares; the gate refuses every other request with a 403 "not shared" page and a `path-deny:` log line, for every provider and for WebSocket upgrades. `--allow-path /` publishes the whole upstream, and `up` with no scope refuses to start. The gate also refuses request paths that carry an encoded slash, backslash, dot, or percent sign. The scope is saved in tunnel state as `allow_paths`, shown by `tunnel status`, and kept by `tunnel reload`; an instance saved without a scope cannot be reloaded and must be started again with `up`. Artifact delivery cards use a dashboard tunnel only when its scope covers `/browse` and `/files`. Previously a tunnel in front of the Harnery web UI published the whole dashboard, including the repository file viewer.
- 0e84d8c: Let a workflow worker launch without its vendor sandbox when the host enables `workflow.workerFullAccess`, the launching session has full access itself, and the worker's model and effort meet a configured floor. Every launch records its access mode and the reason in the transcript and proof.
- 4b80391: Under WSL, `browse --login --plain` now opens the Windows host's Google Chrome on a dedicated Windows profile, because some sign-in flows (X) reject every browser running inside WSL. When the window closes, Harnery reads that profile's cookies for the sign-in site's domain through a short headless DevTools session run from PowerShell and merges them into the cookie store that later `browse` runs attach. `HARNERY_BROWSER_WSL_PLAIN=linux` keeps the previous Linux Chrome behavior.

### Patch Changes

- b96f047: When a session is still live but the event ledger withholds its authority, `agents set-task`, `agents status`, `agents lifecycle`, and `agents heal` now name the blocking diagnostics and the events behind them. Previously they reported `heartbeat_missing`, `no_live_generation`, or `authority_missing`, and the first two suggested `agents lifecycle active`, which only reopens an ended generation and cannot help a live one. The messages now say so and point at `agents health`. Sessions that really ended still get the reopen hint.
- 35f5bd6: Fix tunnel path-scope imports in the packaged Node runtime. The built imports now include the file extension, so loading the CLI no longer fails with `ERR_MODULE_NOT_FOUND`.
- fc0c24d: `servers adopt` records the adopted process's real start time. The macOS scan routines are exported as `lsofListeningSockets()`, `lsofConnectionCounts()`, and `psProcessInfo()`, and tests exercise them wherever `lsof` exists.
- 5c3c489: `claude-desktop share` no longer hangs or aborts on a synced-folder file whose contents have not downloaded yet: such sessions are skipped as `not-downloaded`, a download is requested, and the next pass imports them. A session that still fails to copy is listed under `failed` while the rest of the pass completes.
- a415330: Sending a message to a running background subagent no longer strips the parent session's coordination authority. Claude Code fires SubagentStart again when a message resumes a subagent, and the recorder wrote a second `agent.started` for the already-open delegation. The reducer counted that as a conflicting duplicate start, which blocked authority for the whole parent generation, so `set-task` failed with `heartbeat_missing` and `status --end-turn` with `no_live_generation`. The recorder now suppresses a repeated start for an open delegation and records a `duplicate_subagent_start_suppressed` diagnostic. The reducer also accepts an exact repeat with the same parent and child as a resume, which restores sessions whose ledger already holds such repeats. A repeat that names a different child still blocks authority.
- 1c24a41: Record the elapsed time and outcome of each attempted page QA critique tile in the run result.
- befd371: Headless workflow children (`HARNERY_WORKFLOW_CHILD=1`) no longer receive prompt-time coordination context or a pool name. Previously only SessionStart context and the Stop rule honored the flag, so a child was told to name itself and follow the end-of-turn ritual, registered as a named peer, and drained mail held for that dormant name. The prompt hook now returns no context for a child, session-start and turn-start naming skip it, and the session-name display prompt and gate do not apply.

## 0.41.0

### Minor Changes

- 1040f84: Add `storage.sharing` to `.harnery/config.jsonc`. The default, `private`, keeps
  project state owner-only as before. `group` writes state directories `2770` (setgid) and
  files `0660`, so several Unix users who share the project directory's group can
  coordinate in one project, and integrity checks accept group access while still
  rejecting any access by other users. The setting is read from the project file
  only; `HARNERY_STORAGE_SHARING` overrides it per process.
- fa18ba6: Headed `browse` sessions (`--login`, `--headed`) now launch the operator's installed Google Chrome when one exists, drop Playwright's `--enable-automation` default, and disable Blink's AutomationControlled feature, so pages no longer see "Chrome for Testing" or `navigator.webdriver`. Sign-in flows that screened for automation and refused clicks in the headed window (X was the reported case) now behave as in a normal browser. New `--browser-channel <chrome|chrome-beta|msedge|chromium>` and `HARNERY_BROWSER_CHANNEL` choose the browser explicitly; headless runs keep the bundled Chromium. The `BrowserClient` gains `channel` and `hideAutomation` options. Headed sessions also run with the Chromium sandbox on (no `--no-sandbox` banner) and no longer add `--disable-gpu` under WSL, because software WebGL (SwiftShader) is itself a bot signal; `HARNERY_BROWSER_WSL_DISABLE_GPU=1` restores the flag for machines whose headed window paints blank without it. `HARNERY_BROWSER_NO_WSL_DEFAULTS` is removed. `browse --login --plain` spawns the installed Chrome with nothing attached, for sign-in verification steps that detect the DevTools protocol itself; the cookies land in the shared profile that later automated runs reuse. Every `browse`, `browse-session`, plain login, and `fetch` load now presents a normal Windows (macOS on a Mac) Chrome user agent at the launched Chrome's major version, never desktop Linux and never HeadlessChrome, because WAF rules deny those outright; the value is stored at `~/.cache/harnery/user-agent.json` and reused, `--user-agent <ua|auto|native>` manages it, and `HARNERY_BROWSER_UA` overrides per environment.
- 200b420: Read pages at human pace by default. `browse`, `browse-ai`, `fetch`, and the headed browse-session verbs now wait a random 3 to 9 seconds between consecutive loads of the same registrable site, tracked in a shared machine-local ledger (`~/.cache/harnery/pace.json`) so separate processes queue behind each other instead of firing together. Different sites never wait on each other, and loopback, private-network, single-label, and reserved-suffix hosts (`.localhost`, `.local`, `.test`, `.internal`) are exempt so local development and page QA keep machine speed. Each command takes `--no-pace` for one run; `HARNERY_PACE=off` disables the gate machine-wide, and `HARNERY_PACE_MIN_MS`, `HARNERY_PACE_MAX_MS`, and `HARNERY_PACE_EXEMPT` tune it. The gate ships as the `harnery/lib/pace` toolkit export for hosts that load pages through their own clients.
- 13b0d3c: `harn init` wires a set of adapters instead of exactly one. `--adapter` is
  repeatable, accepts comma-separated ids, and accepts `all`. With no flag, init
  wires every adapter whose CLI is installed on the machine, plus every adapter
  the project already has wired; a machine with neither falls back to
  claude-code. `--instructions-only` keeps its single-adapter scope.
- af7ff21: Add first-class OpenCode (V2) support. OpenCode joins the workflow adapter
  registry (`opencode run --format json` spawner, offline bench fixture, effort
  validation) and the Event Ledger V3 adapter census with its own capability
  profile. Because OpenCode V2 intercepts lifecycle events through an in-process
  plugin rather than a settings-file hook map, the adapter spec carries an
  install mode: `harn init --adapter opencode` installs the Harnery OpenCode
  plugin (`opencode-plugin/`, copied to `.opencode/plugins/harnery/` under an
  ownership header, auto-discovered so `opencode.json` is never edited) instead of
  writing a hooks map, and skips the CLAUDE.md shim and skills mirror because
  OpenCode reads `AGENTS.md` and `.agents/skills` natively. The plugin bridges
  prompt, tool, permission, compaction, and session-bus events to `agent-hook
--adapter opencode`, injects returned context through OpenCode's own channels,
  rejects a denied tool call, and stamps `OPENCODE_SESSION_ID` into tool shells.
  `init --check`, `deinit`, `doctor`, and the wiring summary understand the plugin
  install mode, and every `--adapter` option accepts `opencode`. Stop verdicts
  are observe-only for OpenCode, like Codex. This change adds an adapter
  capability digest, so `harn init` archives the prior Event Ledger V3 epoch and
  mints a new one; the three published digests stay byte-identical. Enforced Stop
  re-prompting and SQLite-backed context telemetry are follow-ups.
- 1752248: Add `webview`, a lightweight headless page probe through `Bun.WebView` (experimental, Bun 1.4+), as a Harnery command. It starts a fresh browser per call with ephemeral storage unless `--profile` is given, never attaches to a running user browser, scrolls before clicking, waits for same-URL replacement documents after actions, and takes the human-pace gate with `--no-pace`. On Node it fails with a clear `webview_unavailable` message, like `tunnel`. Embedding hosts that carried their own copy can delete it and take the command from `createHarneryProgram`. ADR 0185.
- 8301d24: Show recorded lines added and removed in the agent status box for the turn being reported. Preserve counts after commits and label incomplete measurements. Run init after upgrading to refresh the event schema.

### Patch Changes

- 11cda98: Move per-adapter hook behavior out of the hook CLI and the V3 producer into
  one module per adapter under `src/core/hooks/adapter/behaviors/`. Session-start
  labels, sound and journal effects, prompt-context nudges, transcript discovery,
  the Codex WSL bridge, and runtime-context retries are now looked up by adapter
  id instead of decided by scattered equality checks. Event payloads, the ledger
  schema, and capability digests are unchanged.
- a59e90d: Accumulate command output counts and fingerprints in bounded memory, then record
  one summary per stream at completion or process exit. Streaming output no longer
  pays a durable ledger write for every emission. Forced termination can lose
  unflushed output summaries; command start and completion retain their existing
  durability.
- 202eda9: Align driven Chromium client hints and navigator platform with the selected
  desktop user agent, including initial popup documents. Headed browsing uses
  the real window viewport unless a viewport is explicitly requested. Chrome
  WebView probes now reuse the shared user-agent resolver.
- f217dca: Detect a stored cursor-agent login for billing checks. The probe reads the
  CLI's `auth.json` at the same location the CLI resolves (`CURSOR_CONFIG_DIR`,
  then the platform config directory), so `harn doctor` and workflow billing no
  longer report the Cursor login as unverifiable, and a `CURSOR_API_KEY` that
  would override a subscription login is refused like the other adapters.
- 87937e2: Recover Cursor Stop followup replies onto a derived remediation turn so afterAgentResponse can record the status box after the original turn has already closed. Pin Cursor Stop `loop_limit` to 2 on `harn init` so a missed box cannot retry five times.
- a33f46a: Stamp Cursor's verified contract from a live cursor-agent 2026.09.18-9a7762b
  attestation. Invocation, final result, and session id stayed supported; cost
  stayed unsupported. The previous verified version was 2026.08.11-e8db854.
- 6a4d306: Load the selected lazy command when a root option carries its value inline,
  such as `--format=json`. The scanner now leaves the following command token in
  place instead of mistaking it for a separate option value.
- 3537939: Name `agents lifecycle active` in every refusal a continuing session hits after its generation ended: `whoami`, `status`, `set-task`, `identity assume`, and `heal` now point at the one command that opens a fresh generation instead of leaving the caller to guess.
- 1a66671: Pace top-level document requests triggered by links, forms, scripts, popups and
  session actions. Redirects share the original reservation; assets are not paced.
  Block service workers while pacing is enabled so they cannot bypass the gate.
- 12149f5: The OpenCode plugin prepends the project's `bin/` directory and an existing
  Bun install directory to each tool shell's PATH, so bare project launchers
  resolve in sessions whose server started from a minimal environment.
- 289e298: Count the non-empty lines inside one `command.output_observed` chunk instead of
  reporting one line per event, so a host can record a whole output body as a
  single event without losing the line total.
- 0fef7f6: Keep delayed Codex context observations on their original hook producer sequence
  during approved session shutdown. This prevents finalization from introducing a
  producer sequence gap that makes the shared event ledger unavailable.
- 238d0a3: Re-attach the session-name display instruction as PostToolUse context on up to two ordinary tool results while the requested title stays pending. The fail-open gate from ADR 0182 stays; the reminder gives a model that skipped the block a second chance without a denial the transcript cannot support.
- f8c1869: Fix session-name display checks for Claude Code transcripts that stream thinking before visible text. Keep tool access available with an explicit diagnostic when transcript evidence is missing or malformed, and preserve that unavailable state through Stop enforcement and V3 observations.
- 26de7ea: Replace the seven copied platform-to-adapter normalizers with one shared
  implementation next to the `Adapter` union. Three of the copies did not know
  `opencode` and silently judged an OpenCode session as Claude Code in claim and
  commit conflicts and in `agent-coord` repairs. Both adapter censuses are now
  checked for completeness at compile time, an unrecognized platform value is
  reported on stderr instead of being swallowed, and `harn checkpoint` accepts
  every workflow adapter.
- d315470: Reject recognizable inline shell polling waiters and delayed log-only checks in PreToolUse. Denials direct agents to existing task handles, immediate output reads, or reviewed scripts with deadlines and producer failure detection.

  Allow delayed sed edits: sed's executable name alone does not establish that a command is only reading a log.

- 4aaf523: Copy the browser Host to X-Forwarded-Host in the tunnel gate so upstream
  origin checks can see the public tunnel hostname after the vhost rewrite.

## 0.40.0

### Minor Changes

- d29d1c6: Keep name resolution out of the config and process-launching graph.

  `readLiveNames` and `assignName` now require an explicit `freshnessSecs`
  instead of falling back to `coordFreshnessSeconds()`. That fallback made
  every consumer of the name pool import `core/config.ts`, which resolves the
  coordination root through a `git rev-parse` spawn. The dashboard's read-only
  Codec director reaches name resolution, so its dependency-boundary guard
  failed on the transitive `node:child_process` import.

  Callers that assign names already hold the coordination root and now pass the
  configured freshness themselves. Resolution behavior is unchanged.

### Patch Changes

- d29d1c6: Gate the registered-screenshot thumbnail test on an installed browser, matching
  the renderer suite. The dashboard workflow installs no Chromium, so the test's
  post-edit re-render assertion failed there instead of skipping.

## 0.39.0

### Minor Changes

- 4874b4c: Add cached resource status for agents, disk capacity and Linux pressure measurements, and native macOS and Windows machine collectors. Keep WSL and Windows host measurements separate, report stale or unavailable data explicitly, and reuse supervisor diagnostics for resource advice.
- 63858bb: Add zero-configuration delivery cards for managed artifact workspaces.

  The new `artifacts delivery-card` command automatically lists safe, visible
  root-level files and folders, capped at five entries. Optional saved web and
  local destinations form an allowlist for remote results, friendly labels, and
  nested files. The linked list uses concise labels, while the plain-text block
  keeps the full copyable destinations. Artifact links automatically use a live
  dashboard tunnel and fall back to the local dashboard when no matching tunnel
  is running.

- e744895: Clear resource pressure on the recovery dwell alone, raise the I/O entry bar, say when only the dwell holds a state, carry stall readings in supervisor history so the trend is real, and log every pressure state transition with its reasons.
- b4ce66a: Derive resource pressure from contention evidence instead of finding severity,
  and stop control-state reads from scaling with ledger history.

  The assessment now comes from one pure policy module. State is set only by
  signals that show a shared resource is actually contended: pressure-stall
  averages, a new out-of-memory kill, swap-out rate, direct reclaim, exhausted
  memory with exhausted swap, and exhausted storage. Findings that name who holds
  a resource are carried as contributors and can no longer raise the state, so a
  single large process no longer tells every agent to stop working while the
  kernel reports no stalls. Entry and exit use different thresholds with a dwell,
  a counter reset or observer restart starts a new baseline, and a dimension the
  platform does not expose is reported as unavailable rather than healthy. New
  `/proc/vmstat` rates (swap in and out, direct reclaim, major faults) back the
  memory signals on Linux. `resources status`, the prompt notice, the dashboard,
  `diagnostics explain`, bundle replay, and shadow admission all read the same
  published assessment, and every threshold now lives in one policy object that
  is included in the bundle threshold digest.

  The authenticated storage witness now covers a validated candidate epoch, so a
  hook no longer parses the whole active segment when the control state is
  `candidate`. Candidate creation and activation became one locked step,
  initialization can resume a stranded candidate, the route resolver repairs one
  at its next boundary, size-based rotation applies to a candidate epoch, and a
  non-active control state opens a diagnostic finding instead of showing up only
  in an initialization check.

  Breaking: diagnostic advice moves to schema version 2 and carries the
  assessment plus the prior hysteresis state; there is no version 1 reader. The
  resource snapshot moves to schema version 2 and supervisor findings to version
  3, which adds a required finding class.

- aba6664: Add `artifacts discard` to retire reviewed temporary evidence with a one-hour
  grace period, a recorded reason, and existing ownership and hold protections.
  Expose minute durations on artifact creation and renewal, surface discard advice
  after QA, and check for expired artifacts hourly during active work.
- 7646037: Add a project-owned prompt-context extension to the normalized hook path.

  Embedding hosts can opt into one versioned provider contract while Harnery
  keeps adapter routing, bounded execution, and redacted audit behavior in one
  place. Claude Code, Codex, and Cursor receive context directly through their
  prompt hooks.

- 1b04d2d: Derive backup snapshots from the storage catalog, enforce a configurable size limit, add per-host freshness throttling, and allow SessionStart to launch scheduled snapshots without delaying the agent. The detached runner owns no hook stdio, records its exit status for the next session's start-up context, and a local per-host freshness cache bounds remote restic round trips to about one per window.
- 16c1df9: Keep native tiles as the evidence for page review and snapshot reuse. Version 2 packs store a half-size overview, bind reviewer decisions to exact native pixels and finding text, and require recapture of older packs. QA runs allocate one tile budget across all contexts, report gaps explicitly, and retain capture evidence when a deterministic gate fails. Reviewed decisions survive pack expiry and can affect later signoffs only when explicitly enabled.
- 0ae9c3f: Add an OpenClaw Event Ledger V3 adapter and a self-contained OpenClaw plugin with trusted-location redaction, memory-only raw intake, a bounded recorder worker, portable state roots, fingerprints for both runtime bundles, native-fixture intake, and Node 24 record-mode coverage.

### Patch Changes

- 8247625: Capture public cross-origin stylesheets and media without credentials so wildcard CORS responses can be inlined. Keep cookies for authenticated same-origin assets.
- d67827d: Assign workflow children canonical roster names while keeping workflow labels as task descriptions.
- 1e70296: Register the dashboard storage snapshot as a repairable cache so inventory and
  maintenance account for its files.
- 4963fcb: Preserve setup arguments when a QA job context exactly matches required planner coverage, so deterministic gates and visual captures use the same setup. Reject conflicting context IDs or rendering identities instead of silently dropping their arguments or check targets.
- 20867a7: Automatically associate full-page standalone browser captures with their saved screenshots inside artifact workspaces, so file thumbnails can reuse verified captures. Selector fragments, unresolved assets, and changed outputs are excluded.
- ec5a98a: Read the event ledger tail through the validated snapshot cache in `readLedgerV3Since`
  instead of rediscovering and revalidating every frame per call. A poller now pays for the
  bytes appended since its last read; on a 24 MB active segment a no-change read drops from
  about half a second to nothing.

  Back the semantic service's fallback wake timer off while sweeps find nothing (doubling up
  to 30 seconds) and snap it back on the first new event or pass. The ledger watcher still
  wakes it immediately on an append, and a stop request wakes a backed-off wait at once.

- dbfd7e6: Report Linux full memory and I/O stalls separately from partial stalls, show their
  direction, and detect recent kernel out-of-memory kills without treating old
  counter totals as new incidents.
- 7ac231e: Retry page-review gates and allocation when a lazy image changes document geometry during an incomplete native capture. Stable out-of-bounds captures still fail, and every tile must retain native coverage.
- 5ae3d25: Name dropped evidence distinctly in the OpenClaw adapter's redacted failure log.

  When the memory-only recorder reports `busy` and a signal is dropped, the
  `record_failure` debug row now carries `error_name: "RecorderBusyError"`
  instead of the generic `"Error"` shared with every other crash. The injected
  `recorderFault` switch reports `"RecorderFaultInjectedError"`. Only the fixed
  class name is logged, so error text still never reaches the debug log.

- 2c507ab: Preserve rolling artifact expiry across manifest migrations, release, and hold
  updates. Payload edits, renames, and deletions still extend retention. Add a
  preview-first activity repair for unchanged older migrations with verified
  preimages, preserving explicit retention windows and recording correction receipts.
- 8f4ae0a: Stop the observer publishing a negative sample age, which made the resource
  status reader reject its own assessment as malformed on about half of all
  cycles. The observer read its clock before sampling, so the snapshot's time sat
  a few milliseconds ahead of it. A sample time inside the tolerance now reads as
  zero, one beyond it reports an unreadable age with a stale reason instead of a
  negative number, and the observer assesses against a clock read after sampling.
- af9b75b: Retain private source identity inputs beside explicit review capture outputs so a source mismatch can be reproduced from disk. Keep the digest and acceptance checks unchanged, preserve failed retry evidence, and reference the saved bytes without printing raw page source.
- 8934bb5: Recover dead local artifact-lock owners, limit automatic cleanup slices, and
  distinguish interrupted attempts from completed sweeps. Remind agents to retain
  or discard reviewed evidence when releasing artifacts.

  Require boot-scoped process tokens for PID-reuse recovery; wall-clock process
  start times never justify removing a live PID's lock.

  Release an initializing lock when writing its owner record fails, including a
  partially written record.

- 058854f: Include one-minute load average in supervisor history so the resource dashboard
  can chart load alongside CPU, memory, and process count.
- e4d8fb2: Run authoritative QA gates and native capture on the same page visit within a globally reserved tile budget. Retain preliminary and retry evidence, reject source changes, and allow one complete gate and allocation retry without increasing browser concurrency.
- 476e38e: Include fixed and sticky controls inside open shadow roots when capturing native page tiles. This prevents repeated controls in stitched screenshots while preserving ordinary shadow content and restoring control styles afterward.
- d0fb443: Skip hard-expired live-display generation files on read and sweep them from the supervisor every five minutes. A directory of stale generation files no longer costs the dashboard a full parse on every request.

## 0.38.0

### Minor Changes

- 0580685: Add artifact schema v2 with durable, owner-scoped holds. Held work survives expiry,
  byte-budget cleanup, release, and nested review-pack cleanup. Clients can create
  an artifact with its initial holds already recorded and check hold capabilities
  before starting work. Manifest changes and deletion share a filesystem lock.

  Existing v1 manifests require the explicit, dry-run-first `artifacts migrate`
  command, which preserves each original manifest before adding an empty holds
  array. Unsupported manifests remain protected. The public manifest type is now
  `ArtifactManifestV2`; clients must update their imports.

- 032b457: Run any heavy command as a durable detached job. `admission run --detach` hands
  the command to a supervisor that queues for its slot, runs it with output on
  disk, and records the terminal exit code, so losing the client no longer loses
  the job. `admission wait <job-dir>` reconnects and returns the command's own
  exit code, `admission jobs` lists recent jobs with their state, and
  `admission status` reports detached jobs in flight beside queue holders. A
  supervisor that dies is classified dead rather than left ambiguous, which is
  what lets a caller retry safely instead of guessing.
- a50ae60: Export the admission toolkit so host CLIs can join the same machine-wide
  queues as `qa-run` and `admission run`. `harnery/lib/admission` now ships
  `acquireAdmission`, `admissionStatus`, and `admissionBaseDir` (the shared
  `$TMPDIR/harnery-admission` / `HARNERY_ADMISSION_DIR` helper). Command
  modules keep using that helper; they no longer own the path formula.
- e3fd7fc: Add a synchronous `extraCookies` host hook so embedding CLIs can mint
  session cookies into the shared jar before `fetch` and `browse` attach
  it. `--no-cookies` skips the hook. `extraHeaders` cannot merge a Cookie
  header once the jar has already set one.
- 1b316b5: qa-run and qa-record now create isolated managed workspaces under
  `.harnery/artifacts/` when `--out-dir` is omitted. The output participates in
  artifact retention and byte budgets instead of leaking into the project source
  tree. Explicit output directories are unchanged, and qa-status without a path
  now finds the newest run across managed QA workspaces.
- 021c67f: Page review pack follow-ups. `review-pack expand <dir> --tile T012 [--context <id>] [--dpr 2]`
  re-captures one tile region of an existing pack at a higher device scale factor into
  `contexts/<id>/tiles/<tile>@<dpr>x.png` and records it as an optional `expanded` entry on
  the context record, leaving every existing tile untouched; `browse` gains
  `--review-pack-expand <tile-id>` and `--device-scale-factor <n>` to do the render.
  Every context with tiles now carries `contacts.png`, a box-filtered row-major grid of its
  tiles with ids stamped, recorded as `contact_sheet` on the context record and linked from
  `review.md`; `finalizePageReviewPack` builds a missing sheet from disk.
  Gate records in a pack can carry `hits` (rectangle-bearing findings lifted from the gate's
  browse envelope: runts, truncation, contrast, placeholder, image, clip, overlap, crowd, align,
  gap, overflow, target size); the inspection plan maps each hit to the tiles covering it under
  `gate_hits`, adds those tiles to `primary_tiles`, and `review.md` links them per gate line.
  The pack schema stays `harnery-page-review/v1`: every new field is optional and additive.
- 5940108: Page review pack hardening. Every pack now carries `retention` and expires 90
  minutes after its judge finishes (after capture when no judge runs); the whole
  pack directory is deleted by `review-pack clean` (preview by default, `--yes`
  to delete) or, when `review_pack.auto_clean` is on, before the next `qa-run` or
  `review-pack create`, leaving only `pack-expired.json`. `--retain <minutes>`
  on `qa-run`, `review-pack create`, and `review-pack judge` overrides the
  default; `policy.review_pack_retention_minutes` does the same in a job.
  Capture fidelity is checked while the capture browser is open: two probe bands
  are re-shot by scrolling and compared with the full-page screenshot, and a
  context whose full-page capture is wrong is tiled from scrolled band captures
  instead (`capture_fidelity` on the context record). The judge still opens no
  browser; each tile's rubric now carries its band position and capture source.
  Gate hits below the tile cap get their own `hit band` tiles
  (`browse --review-pack-hit-rect`, wired from `qa-run`). Reviewer findings and
  dispositions have a command surface: `review-pack findings add`,
  `review-pack disposition`, and `review-pack verdict` (writes
  `evidence/verdict.json` and a reviewed outcome beside the machine outcome).
  `review-pack list` and `review-pack show` inspect packs on disk. The gate
  stage skips its duplicate full-page PNG when a capture stage runs, and the
  pack's DOM is stored gzip-compressed. The pack schema stays
  `harnery-page-review/v1`; every new field is optional.
- 551ea59: Split page QA into capture and judge through a page review pack. `qa-run`
  now renders each context once into `run-<id>/pack/` (full-page screenshot,
  tiles as PNG files, DOM, signature) and closes its browser, then judges every
  tile of every context through one bounded in-process pool of vision calls
  (`policy.critique_pool` / `--pool`), and persists signoff snapshots from the
  pack's files. New `review-pack create|judge` command and `browse --review-pack`
  capture flags. Result schema version 4: stage `capture`, `wall_time_ms.capture`,
  `critique_pool`, `review_pack`; per-row `latency_ms` moved to `critique_pool`.
- 607ded2: qa-run now takes turns and survives disconnects. Every run queues on the
  machine-wide "browser-qa" admission resource by default (capacity 2, tunable
  via HARNERY_QA_ADMISSION_CAPACITY or --queue-capacity, opt out with
  --no-queue); the wait is recorded as wall_time_ms.queue and never counted in
  total, and an admission timeout (--queue-timeout, default 20 minutes)
  finalizes a normal incomplete result with an "admission" blocker so the
  evidence trail survives a full queue. Runs are durable: every run directory
  now carries job.json (the effective validated job, usable with qa-verify
  --job) and run-status.json (live state, current stage, and a 15-second
  heartbeat), and --detach launches the matrix as a detached background process
  with output in runner.log, printing the run directory and returning
  immediately. Two new commands complete the loop: qa-status reports a run's
  live state (launching/queued/running/completed, plus derived dead), reconnects
  to detached runs with --wait using the runner's own exit codes, and shows the
  admission queue with --queue; admission is the generic wrapper (admission run
  --resource <name> -- <command...>, admission status) that makes any heavy job
  take turns on one machine via crash-safe FIFO file tickets with dead-PID and
  TTL pruning under $TMPDIR/harnery-admission or HARNERY_ADMISSION_DIR.
- 411be3d: Report critique tile coverage and refuse a capped signoff. Full-page
  critique keeps at most `--check-critique-max-tiles` bands per context
  (default 24) and drops the rest, so on a tall page the bottom was never
  reviewed and nothing said so. `tilesFromFullPage` now returns
  `{ tiles, coverage }`, `browse` records `coverage` (page height, reviewed
  height, bands total and reviewed, `capped`) on the critique envelope, and
  `qa-run` lifts it onto each critique row. A capped context in signoff mode
  is a `critique` blocker and the run finalizes `incomplete`; review mode
  keeps the outcome and carries the flag. New `policy.critique_max_tiles`
  (1 to 200) reaches the planner and every critique child so the predicted
  ceiling and the real coverage agree.
- 42661cf: Record vision-call latency on each `qa-run` critique row. The critique
  provider already reports per-backend call counts with p50/p95 latency in
  the browse envelope's `provider_meta`; the runner read it only for the
  provider label and dropped the timings. `QaRunCritiqueOutcome.latency_ms`
  now carries them keyed by backend, so a straggling tile is visible in
  `page-qa-result.json` rather than only to someone watching `ps`. When a
  context runs several scope commands, counts sum and the percentiles keep
  the slowest scope. Absent when no backend reported a call.
- a1dd855: `agents status` now shows the session's latest page-QA verdict on the runner's
  own clock, so runner time is never read off session age. A new `qa` line
  renders as `passed 4m ago · 90s runner (2m queued)`, reporting the verdict, how
  long ago the run completed, and how long the runner took, with admission-queue
  wait shown separately because it is never part of runner total. Hand-recorded
  evidence renders `manual 12m ago · not a pass` rather than a verdict and a
  clock, and a result older than 24 hours collapses to `stale (2d)`. The line is
  absent when the session has recorded no run. Backing this is a per-session
  pointer at `.harnery/qa/<instance-id>.json`, written atomically by the command
  layer (the matrix runner is toolkit tier and cannot reach the coordination
  core). Every read is best-effort: a missing, unreadable, or partial pointer
  renders no line and can never fail the status command.
- 28a99f7: qa-run results are now verifiable evidence, and qa-verify checks them. Result
  schema v2 gives every invocation a run identity block (run_id, start/finish
  timestamps, tested revision with source and dirty-worktree flag, a SHA-256
  digest of the effective job, and the recorded output directory), host-pressure
  samples, and last_completed_stage. Output is isolated per run: --out-dir names
  a parent and each invocation writes into run-<run_id>/ beneath it, maintaining
  an atomically-renamed latest.json pointer, so a reused workspace can never
  present a stale result as current. The new qa-verify command resolves a result
  file, run directory, or parent (via latest.json), matches the identity block
  against expectations (--run-id, --revision, --job digest reconstruction,
  --max-age, and always the moved-result rule), and exits 0 fresh / 3 stale or
  unverifiable / 1 on usage or invalid-job errors. Alpha cutover: no v1
  compatibility reader.

### Patch Changes

- 5f50d3a: Serialize shared cookie-store updates across processes, replace the store
  atomically, and report stable parse failures as a cookie-loading stage with the
  exact store path while preserving the malformed file.
- 19121bd: Codec keeps a declared task on stale sessions, and mid-flight sessions get a pool name instead of an 8-character id. Task prose still lives only in the generation cache; evidence panels now inherit it from that cache. Unnamed hook sessions stamp the same pool name onto the cache that SessionStart would have assigned.
- 7fa35b8: Attribute Codex WSL tool process trees from exact bridge session identity validated against the live coordination projection.
- df3a926: Generated council instructions now use the active project's configured dashboard port instead of assuming one fixed local URL.
- 107b8b4: A correct session-name display now closes the latch on Cursor.

  Three changes. A leading fenced block accepts any single-word fence label, so a
  title shown in a `txt or `markdown fence counts; the block must still be the
  reply's first content and hold exactly the title on one line, and a closing fence
  must match the opening run. The title the agent was last instructed to display is
  recorded and its display also satisfies the latch, so a suggestion that changes
  after the instruction went out cannot strand a session. The hook log now
  separates "no pending title" from "the reply did not open with the block", and
  records every session-name denial.

  Cursor sessions could previously stay latched for their whole life: its only
  closing surfaces are one PreToolUse narration sample and one completed reply, and
  when both missed nothing could reopen the window.

- f2b5f77: Require page-review-pack instructions to delegate every primary-tile image read
  to review subagents. The coordinating agent assigns tiles, serializes the
  reports, and makes the final judgment without opening tile images itself.

  Add `harn review-pack reviews add` and v2 findings/verdict contracts so a
  verdict remains incomplete until completed subagent records cover every
  primary tile in the inspection plan.

  Pin review-subagent selection to GPT-5.6 Luna, then Composer 2.5, then Haiku
  4.5, and record the chosen model with each delegated review.

- 6d22675: Session-name gating now treats a readable transcript that omits the name-mint
  tool result as unavailable evidence. Adapters with assistant-only transcripts
  fail open instead of rejecting every later tool, while a transcript that
  contains the mint followed by a malformed first reply still denies the tool.
- 8074559: Diagnostic bundle pages now validate the selected managed artifacts directly
  instead of inventorying every artifact in the repository first. Digest, schema,
  path, symlink, and byte-limit checks remain unchanged.
- e8fb020: Ignore canceled Next.js React Server Component prefetches in browser diagnostics
  so Chromium's `net::ERR_ABORTED` event does not fail a healthy page. Other
  aborted requests still count as failures.
- 8c9479a: Keep a live session recoverable when the V3 ledger rotates mid-turn. A size
  rotation (ADR 0137) archives every producer state, and the session re-onboards
  on its next hook through mid-flight onboarding (ADR 0078). Two gaps left that
  session stranded until a human submitted the next prompt. Onboarding only
  opened a turn for a user prompt, so a session onboarded by a tool hook had a
  generation with no current turn: command telemetry refused every join with
  `turn_not_started` and the end-of-turn ritual could not close. And onboarding
  inherited the hook's deferred drain, so the derived `session.started` sat in
  the spool where the coordination view could not see it, and `set-task`,
  `status --end-turn`, and `heal` all reported no live generation. Onboarding now
  commits its own events eagerly and, when the triggering signal is one an
  adapter can only deliver inside a turn, opens a derived turn that keeps the
  payload's native turn id. The session recovers on its very next tool call.

  This also closes a quieter loss on the same path. A session first observed at
  a turn terminal had no turn to close, so the signal was ignored and that turn
  never reached the ledger; it is now recorded as a derived pair. A permission
  wait, which is only recorded inside a turn, is likewise no longer dropped.
  Compaction signals still onboard without opening a turn, because they can run
  between turns.

- 996e53d: qa-run timeouts are now enforceable. The executor spawns each command detached into its own process group and escalates at the deadline (group SIGTERM, then SIGKILL after a 5s grace), settles on exit instead of waiting for pipes an orphaned grandchild may hold open, and reports a timed-out command as an error even if it later exited 0. A new `policy.run_deadline_ms` (default 900000) bounds the whole run: past it, remaining commands are skipped, a `deadline` blocker is recorded, the result finalizes incomplete, and the admission slot is released.
- e9df266: Keep command telemetry joinable across a size-triggered V3 epoch rotation.
  Rotation now uses the atomically archived producer directory to start a fresh
  generation for every live session and to reopen any turn that was active at
  the boundary. The successor therefore has joinable producer state before the
  session's next adapter hook. Producer-state writes now carry the same epoch
  fence as event writes, and an old-epoch hook that finishes after rotation
  cannot overwrite the re-anchored state.
- 795cab9: Keep an attributable coordination projection defect inside its own session.
  The coordination view now partitions global diagnostics from diagnostics tied
  to one generation, and unaffected sessions remain able to declare tasks, claim
  files, and complete finalization. Canonical reader failures and shared claim or
  decision-state failures still close the global authority gate. `agents health`
  reports isolated diagnostics immediately, including the affected generation
  IDs and diagnostic codes.
- c3f1427: Recognize a session-name mint whose JSON reached the transcript cut short.
  The PostToolUse announcer and the Stop inspector only accepted a tool result
  that parsed as complete JSON, so `agents suggest-name --json | cut -c1-160`
  (or any wrapper prose or tail window that clipped the object) hid the mint,
  and the session-name latch could never close no matter how many times the
  agent displayed the block. The detector now also accepts text that carries
  the exact quoted name under `suggested_session_name` together with a true
  `first_of_session`, `name_reminted`, or `session_name_retry` flag. Output
  with the name but no flag, another name, or a longer name still never mints.

## 0.37.0

### Minor Changes

- 56751e7: Add a live structured-log flow dashboard with bounded per-family reads, severity filters, pause controls, and record inspection.
- d299154: Improve local diagnostic findings with incident recurrence, validated process ownership, bounded agent activity context, and explicit service-staleness reasons.
- 78074e3: Add `--color-scheme <light|dark>` to `browse`: emulates `prefers-color-scheme` for the whole session (threaded to Playwright's context colorScheme), so theme-aware pages render in either scheme without page-specific toggles. Absent flag keeps today's behavior.
- 94ae820: Add `harn diagnostics explain --json` for deterministic local pressure and fan-out advice. Live advice requires a current supervisor heartbeat, so an old findings file cannot masquerade as current pressure. Advice is included in frozen diagnostic bundles and replay digests, while repetitive related timeline events are compacted into counted first-to-last clusters. The supervisor remains observer-only and never starts, stops, or throttles work.
- b65c3ae: Record bounded terminal hook-health receipts, project them through the local
  supervisor, surface deterministic findings, and show completed hook health on
  the resource dashboard.
- f5ae171: Add an optional local resource observer with process-tree attribution, bounded snapshots, and service lifecycle commands.
- 576a2ff: Add deterministic comparison for two frozen diagnostic bundles, including
  finding regressions and recoveries, advice and capability changes, completed
  hook health, and bounded shadow-admission evidence.
- 5aab533: Replace the resource-only daemon with an optional local supervisor that collects bounded resource history, service and hook health, anomalies, and incremental structured-log feeds for the dashboard.
- c8c2db7: Make `agents ping` deliver to an agent name rather than to a running instance. A message to a name with no live session is now held in a durable mailbox and delivered when a session of that name next starts, instead of being refused. A message to a live agent is surfaced in their next prompt, which previously never happened: the entry landed in their journal and nothing showed it to them.

  The refusal that remains is a name no agent has ever held, and that error lists the closest known names. Senders therefore need one command and no lookup of who is currently running, which is what the previous behavior forced. Per-message and per-mailbox ceilings bound the queue, and delivered messages are archived for audit.

  Also fixes the prompt-context route resolving the agent name: the hook does not pass `--name`, so every name-addressed section, pending council invites included, was silently skipped. The name is now read from the heartbeat when the caller omits it.

- 7528cc3: Add `qa-run`, a one-command page-QA matrix runner: it executes the QA planner, deterministic gates per viewport/theme/state through a bounded process pool, interaction assertions, manifest-required critique, and the QA snapshot in a single invocation, writing one fail-closed machine-readable result. Jobs are validated (secret-bearing fields refused) and may widen but never narrow the planner's coverage.
- 6da5243: Add sanitized diagnostic bundle capture, strict frozen-bundle validation, and offline finding replay through `harn diagnostics`.
- d2894e3: Add opt-in shadow admission telemetry to workflow and governor runs. `--observe-pressure` demand-starts the optional supervisor only before a real child dispatch, waits for a fresh cycle, records bounded diagnostic advice in the transcript, proof, and run report, and always leaves dispatch unchanged.
- 9dd6e3e: Bound repository-local coordination storage with artifact byte budgets, explicit
  large-workspace acknowledgement, loose-file adoption, closed Event Ledger V3
  epoch retention, and verified compression for sealed legacy V1 shards.

### Patch Changes

- 182c71f: Correct the `agents health` finding text for heartbeat cache issues. It said the listed rows were files "the sweep isn't reaping", which was true only while the sweep was absent from the reconcile pass. Now that it runs there, a surviving row means the sweep deliberately kept it (malformed but mtime-fresh, or neither audit write could persist) or it aged past the freshness cutoff since the last pass. The old wording reported working behavior as a fault.
- d1d891c: Do not drain an agent's mailbox on a prompt an adapter cannot deliver. Cursor's prompt hook can allow or block a turn but cannot inject model context, so rendering messages there removed them from the queue and then discarded the output. Those sessions now keep their messages until SessionStart, which Cursor does deliver. The capability is exported as `canReceiveContext` so any future consumer of state-spending context has one place to check.
- 8c7513b: Make `qa-run` execute every deterministic check in the planner manifest, fail on recorded browser diagnostics when `console` is required, and stop incomplete when a future planner check has no executable mapping.
- 4546bfb: Run hook coordination effects in-process so one adapter event no longer
  launches several nested `agent-coord` runtimes.
- 0074b5c: Verify that local file URLs target a dashboard serving the same repository root.
- 2de364d: Rename the `agents health` JSON field `zombies` to `heartbeat_cache_issues` so it matches the rendered `cache issues` row and the condition it actually measures. Stale or malformed heartbeat cache files are not zombie processes.
- 15edcde: Restore stale coordination-cache reaping in the reconcile pass. Both `agents reconcile` and the session-start pass now call one shared composition that runs the stale sweep before V3 session finalization and reports `swept_heartbeats`, `swept_pidmaps`, and `swept_peer_hashes`. Previously each called only the finalizer, so the sweep ran nowhere but its own uninvoked subcommand and stale rows accumulated indefinitely.

  Also fix the finalizer predicate for `lifecycle.sweep_observed`, which matched `stale_sweep` (the finalization-request name) instead of `stale_heartbeat` (the observation the sweep emits). From a cold start that branch was unreachable, so a swept session never produced its finalization request.

  The sweep's safety contract is unchanged: configured coordination freshness for valid rows, an extra stale-mtime gate for malformed or missing timestamps, a durable audit record before any deletion, and keeping the row when neither audit write can be persisted.

- a40880d: Keep a blocked committer's staged paths in its durable claim set. When two sessions have unfinished changes in one file, the original claim holder's later commit is now blocked too instead of silently sweeping the other session's working-tree edits. Canonical Codex session rows also bypass the PID-based transient-identity heuristic because Windows-hosted sessions cross a process boundary and have no usable WSL PID anchor.
- 9def66f: Require Cursor replies to show the Harnery status box. The response hook now records only privacy-safe visibility booleans for Stop, and Cursor projects receive a generated Always Apply rule with the paste instruction.

## 0.36.0

### Minor Changes

- 66275fd: Add segmented durable histories, crash-safe private coordination inboxes, and bounded conversation archive, query, context, and dry-run lifecycle surfaces.
- 92d4be4: Add `harn init --instructions-only` to refresh managed `AGENTS.md` regions and
  Harnery-owned skills without changing adapter hooks, managed Git hooks,
  configuration defaults, or Event Ledger V3 state.
- 441870d: Add deterministic Event Ledger V3 support packs, logical authority readers, exact-transaction shadow migration controls, and sealed legacy V1 inventory and gzip canaries with replacement disabled.
- 2088e25: Add user-controlled soft storage budgets, pressure reporting, and exact manual retention for manifest-backed operational and debug logs.
- 7ead96a: Add bounded operational logging, rotating shared segments, query and export commands, storm controls, metrics, and guarded agent diagnostic producer cutovers.
- f247e48: Add a source-owned storage catalog, validated host registrations, inactive lifecycle policies, and read-only inventory and health commands.
- 97a9469: Add budgeted storage-maintenance planning, exact-target execution, immutable receipts, automatic claim-first slices, and receipt consolidation with dry-run defaults and fail-closed destructive-action controls.
- d1934a6: Expired artifact workspaces are now swept automatically. The first session start of each day runs the same guarded deletion as `artifacts clean --yes` (only `managed-expired` entries, each re-classified immediately before removal; unmanaged and legacy directories are never touched), throttled by a stamp file at `.harnery/artifacts-auto-clean.json` that also records the last run's result. Retention previously depended on someone remembering a manual command, so expired workspaces accumulated indefinitely on busy hosts. Disable with `artifacts.auto_clean: false` in `.harnery/config.jsonc` or `HARNERY_ARTIFACT_AUTO_CLEAN=0`.
- 6ecc4df: Bound V3 event-ledger epochs with automatic size rotation and an epoch fence on writes.

  Every canonical read validates the complete epoch, and hook producers are one-shot processes, so an unbounded active segment made each hook's cold read scale with all recorded history (memory and latency grew without limit). The route boundary now rotates a valid active epoch into `.harnery/ledgers/v3-archives/` once `active.ndjson` reaches a threshold (default 32 MiB; `events.rotate_active_bytes` in `.harnery/config.jsonc` or `HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES` override it, `0` disables). The replaced epoch archives whole and unmodified; live sessions re-onboard into the successor on their next signal.

  Because producer boot sequences must start at 1 and causal links must resolve inside their own epoch, writers gained an epoch fence: producers stamp events and producer state with the genesis id they were built against, the writer refuses (`epoch_replaced`) or quarantines (`.epoch-replaced` beside the spool) anything produced for a replaced epoch, and stale producer state is never adopted across an epoch boundary. `LiveEventLedgerRouteV3` now carries `genesis_id`, and `publishAuthorityTransactionV3` / `reconcileAuthorityTransactionV3` accept an optional epoch fence.

- 2c3a3df: Add bounded dashboard request and event-loop diagnostics plus `harn web performance` summaries.
- 4bd9294: Record exact Codex context tokens, inferred Claude model-window measurements, and Cursor's first-party percentage in canonical V3 context observations without fabricating token counts.
- 14f9c11: `init` now excludes the `.harnery/` coord root from editor indexing: it appends a managed entry to `.cursorindexingignore` and merges `"files.watcherExclude": {"**/.harnery/**": true}` into `.vscode/settings.json` (creating either file when absent, and leaving a settings file it cannot merge safely untouched with a manual-step notice). `deinit` reverses exactly the managed pieces. Git-aware tools already skipped runtime state via `.harnery/.gitignore`, but Cursor's codebase indexer and the VS Code/Cursor file watcher do not read gitignore, so a busy coord root (tens of thousands of ledger events plus working artifacts) turned editor startup into an indexing storm on session-heavy hosts.
- 4e09fbe: Load only the selected CLI command implementation during async dispatch while
  keeping root help, aliases, command order, completion, and whole-tree discovery
  available through lightweight metadata and explicit materialization helpers.
- 9d8db8e: Add bounded semantic-reader soak reports for recent outcomes, controlled phase
  and expression frequency, cue stability, rapid reversals, and token usage.
- a48beef: Add `harn files url <path>` to mint port-aware local links for HTML pages and other repo files, and teach generated agent instructions to use it.
- 46324e1: Add a bounded local review queue for labeling accepted semantic meaning, phase,
  expression, portrait usefulness, and state transitions from Codec.
- a018cd5: Add a project-owned `instructions.promptReminder` that Harnery injects on every
  supported prompt without duplicating native adapter reminders or persisting the
  host text in coordination state.
- 887bc00: Let agents repair their current V3-backed coordination cache with `harn agents heal` and no identity flags.
- dcb0778: Add provenance-labelled token receipts and bounded usage aggregates to the
  Semantic Expression V2 readers, CLI status, and Codec. Native harness counts
  remain separate from visible-payload estimates, while missing legacy or failed
  call usage stays explicitly unreported.
- 97c29c1: Authenticate active V3 control state without replaying the complete epoch in every hook process.

  Active epochs now carry a root-key-authenticated witness bound to the immutable control pair, the reader's complete storage fingerprint, and a repairable semantic validator checkpoint. Matching witnesses answer the active control question without loading event history. The canonical writer validates each appended suffix against the checkpoint before advancing the witness. Any invalid append, rewrite, segment change, inode replacement, forged witness, or crash gap falls back to canonical full validation, and valid crash gaps repair the witness automatically.

  Ordinary hooks also reuse the recorder-proven generation for payload owner resolution, epoch-restoration checks, and the generation-bound session-name cache. A 30 MiB fresh-process `pre-tool-use` benchmark fell from a 1.16-second median and 354,700 KiB maximum RSS to 0.195 seconds and 84,322 KiB.

- 1ec02fe: Add cached repository views to documentation lint and metadata validation so
  pre-commit checks validate the exact Git index without reading unrelated
  working-tree edits.

### Patch Changes

- 9625e0a: Record fresh Claude and Cursor context evidence in Event Ledger V3 during
  active turns, including exact Cursor pre-compaction token counts.
- 84c1694: Hold ready Event V3 rows until their causal parents and attestation declarations are committed. This prevents concurrent re-onboarding from appending a dependent event before the event that mints its attestation.
- a9852da: Report every missing end-of-turn signal in one Stop verdict instead of one per continuation.

  The Stop rule returned on its first failing check, so a turn that was missing the status observation, the pasted status box, and the task declaration cost three separate continuations to repair. Each continuation forks a fresh hook process, so on a busy multi-agent host the ritual's own enforcement added to the hook load it polices. The verdict now collects every failing signal, keeps the first failure's rule id so `blocked_rule` telemetry and the adapter's `rule=` stderr contract are unchanged, and enumerates the rest in the reason so a single continuation repairs all of them.

- c531f97: Bound duplicate V3 producer-diagnostic file creation. While a key is below 32
  loose exemplars for a UTC day, the writer adds a key digest suffix to each
  loose filename and the gate counts those names from the directory. No summary
  or lease state is created below the bound. At or above the bound, a short
  per-key lease protects one summary for that key and day. The summary preserves
  the logical count, first and last times, represented bytes, hourly buckets for
  that UTC day, bounded exemplar digests, and approved metadata. Concurrent
  writers may admit a few extra exemplars because the flood stop is approximate,
  not an exact quota.

  Coalesced writes return the summary path. Mitigation failures fail open to a
  loose write and append a best-effort health record to the size-capped,
  append-only `mitigation-health.ndjson` log. Existing loose diagnostics are
  never moved, rewritten, deleted, or reclassified. `agents health` and `doctor`
  report logical occurrences from loose files plus summaries, with physical
  counts shown separately. `HARNERY_V3_DIAGNOSTIC_SUMMARIES=0` disables the gate.

  Storage-catalog and support-pack registration will be added when ADR 0129 and
  ADR 0131 are implemented. This patch does not claim those registrations.

- 454805f: Retry the bounded Codex terminal-row lookup for up to 250 ms at Stop so a just-flushed context row is not missed.
- cb4e370: Stop Cursor session-name loops by recording exact title blocks from
  `afterAgentResponse` and by treating later `preToolUse` narration as unavailable
  rather than proof that the earlier title response was missing.
- 1dcbe90: Reuse immutable coordination projections so dashboard readers do not repeatedly reduce the complete event history during one render.
- acd6608: Fix Claude Code Stop remediation so recovered tool turns share ritual evidence without changing whether the original turn used tools. Reuse the strict assistant-text status-box scanner at Stop time, repair the whole ritual in one retry message, and retain cap-exhaustion diagnostics.
- 98cc676: Keep Event V3 rotation configuration inside the vendorable ledger runtime so embedded writers retain the epoch fence.
- b77176f: Give every pending semantic generation rolling-hour coverage before repeat reads, raise the hard ceiling to 120 calls, and slow priority refreshes to two minutes.
- 18b7832: Describe every `harn browse-session` action in nested help and composed command indexes.
- 6b0d276: Discover unstaged and untracked Markdown in `docs metadata sync` write mode so the documented edit, sync, and stage workflow updates timestamps on the first run.
- 395db05: Fail `agents status --end-turn` and withhold its status box when the required
  `coord.status_observed` event cannot be recorded, so agents can retry the
  command instead of losing a turn to the Stop hook.
- 7b0f40a: Prevent Codec scene refreshes from blocking the dashboard by projecting a bounded incremental event tail and sharing one scene builder across browser tabs.
- d34b9fc: Parse fenced semantic-reader JSON with a bounded linear scan instead of a backtracking regular expression.
- c772fb8: Correct Event Ledger V3 lease inventory, account for hard-linked file allocation once, let storage owners declare safe descendant link handling, and classify unmatched paths as unknown instead of degraded.
- 23d4b3e: Let `harn agents heal` establish one derived V3 generation for a validated current Claude Code, Codex, or Cursor session when its authoritative generation is missing, while refusing explicit, ambiguous, mismatched, or terminal targets.
- c22947d: Repair disposable coordination caches by rematerializing them from Event Ledger V3 even when their generation markers look current.
- b208b19: Keep the active Event Ledger V3 epoch when a Harnery update changes only the producer build, so live sessions remain authoritative across ordinary upgrades.
- f4d25c8: Keep Codec and dashboard ledger observation read-only while preserving automatic epoch repair for commands and event producers.
- 50fdf41: Describe old heartbeat cache files as stale instead of implying their timestamps are corrupt.
- 38abe36: Load the artifact janitor and the storage maintenance pass at session start instead of on every hook invocation.

  Both are called only inside the `session.started` branch, so importing them eagerly made every `pre-tool-use` and `post-tool-use` process load them too. Measured effect on a real hook invocation against an isolated epoch: about 1 MB of the 77 MB resident floor, with no change in wall time. The remaining floor is the V3 recorder and its contract layer, which the hook genuinely needs in order to record an event.

- 19820f8: Separate path-only coordination-root discovery from session-aware authority resolution so configuration consumers no longer load the event recorder and V3 contract graph.
- fb6f18c: Bind semantic citations to the request's exact event IDs, report privacy-safe invalid-output categories, and pace routine generation reads at five-minute intervals while keeping urgent reads responsive.
- cfd568f: Preserve content-encoded response bytes in `harn fetch --output` so the saved body remains consistent with its HTTP headers.
- 932b84e: Keep binary and non-UTF-8 downloads intact when `harn fetch --output` writes them to disk.
- 209de0b: Preserve lifecycle-reopen provenance until the next real prompt and avoid reporting expected pre-prompt commands as unjoinable.
- 6fad815: Add an operator-approved recovery mode that quarantines one irreconcilable prepared coordination transaction without writing its abandoned event to the ledger.
- 51ff8b8: Reconcile Codex context usage after the synchronous Stop hook releases the
  harness, so completed pathless turns produce exact V3 observations without
  waiting for another hook.
- 8f86e3f: Recover pool names for mid-flight Codex sessions before their first task title,
  report recent bridge drops in `doctor`, and give unnamed status and Codec rows
  distinct short instance-id labels.
- 2614026: Serialize overlapping first-task registration so mid-flight sessions receive their pool name before Harnery returns a title, and repair any pending `Agent unknown` title when the real name arrives.
- 0b4ee9e: Repair schema-incompatible runtime epochs at the next live boundary and keep
  bridged session coordination state through the handoff.
- 9cbd418: Restore cross-machine presence publication and relay-daemon startup after the
  V3 hook cutover, using the canonical V3 coordination projection.
- b425d18: Record exact, turn-matched Codex context usage in Event Ledger V3 during long
  active turns, with bounded sampling cadence and source-witness deduplication.
- 33c4c4d: Skip semantic service passes when every matured pending generation is still inside its per-generation call cooldown, while preserving the pass that records deferred work at the hourly cap.

## 0.35.0

### Minor Changes

- dcaf4c8: Rearrange the agent name pool so gender alternates letter by letter within each 26-name pass, with five passes starting female at A and five starting male. Every pass is now 13 female and 13 male, every letter carries five names of each gender, and the pool is 130/130, so one fixed set of 13 female and 13 male portraits can dress a whole pass. Eleven names were substituted to make the split reachable, two of which removed near-duplicates (Kaleb duplicated Caleb, Ulrich duplicated Ulrik). Counter positions now map to different names than before; already-assigned names are unaffected because name history stores the resolved name.
- 7a31784: Add an extended tier of ten optional Codec expressions (observing, wrapping-up, compacting, conducting, weighing, planning, verifying, strained, blocked, dormant) on top of the eleven required ones. Packs may ship extended art; a pack that lacks it renders the expression's required fallback parent, so art lands incrementally without invalidating any pack. Deterministic ladder rules derive eight of them from evidence already on the panel (lifecycle, typed waits, compaction boundaries, subagent counts, image artifacts, context band); planning and verifying arrive through the semantic phase mapping, which now gives them and wrapping-up their own faces. Weighing is typed and fallback-mapped but has no deterministic rule yet.
- 56b76d1: Read attributable Codex context usage from bounded local telemetry. Latency
  reports now include per-kind wait completeness and response timing while
  unsupported inference and missing context stay unknown. Codex transcript
  flush races reconcile from owner-only state on a later hook without delaying
  turn completion or exposing native paths and identifiers in the ledger.
- e3f31b1: `harn browse` trio mode now writes a standalone `<prefix>.html`: stylesheets are inlined, fonts and images are embedded as `data:` URIs, and every remaining reference is rewritten to an absolute URL on the captured origin. Root-relative asset paths previously resolved against whatever host served the saved file, so a snapshot opened anywhere but its own origin rendered as unstyled text with broken images. Scripts and preload hints are dropped, and the trio `.json` reports what was inlined under `htmlSnapshot`. Print mode and `--selector` captures still emit the raw serialization.
- 2d8f75d: Reset managed artifact expiration whenever files in the workspace change.
- d191265: Attest effective per-session telemetry support separately from static adapter capability profiles, and join Claude Code usage to native prompt ancestry without claiming a context limit the runtime does not report.
- 5d1afac: Carry effective runtime telemetry capabilities into V3 latency reports and add a stable evidence key that prevents comparisons across unlike telemetry support.
- f7f24be: Observe model effort and speed from native runtime signals. `readRuntimeTuning` reads the newest Codex `turn_context` row (effective per-turn reasoning effort, including overrides) and the newest Claude Code assistant transcript row (model, effort, and usage speed from the same row). `scanTranscriptRuntime` replaces `scanTranscriptModel`, returning the paired model + tuning values. The V3 runtime attestation gains a `tuning` observation populated at session start, refreshed via `session.attestation_changed` when the observed value moves, and rendered on the codec card.
- 3941b33: Add Semantic Expression V2. Semantic readers may propose an optional,
  evidence-cited expression cue for an otherwise neutral Codec portrait. The cue
  uses a controlled vocabulary, model-synthesis basis, and medium or low
  confidence. Event-backed expressions retain precedence, and the derived
  read-model storage moves to `.harnery/semantic/v2/` without reading V1 caches.
  Each structured reply is bound to the request's exact generation ID and
  evidence digest before it can be persisted.
- 99b04ee: Add the product-tier `harnery/core/semantic` contract, deterministic Event Ledger V3 evidence projection, exact harness-routed readers, typed receipts, bounded scheduling, atomic derived storage, the explicit-start `harn semantic` reader service and inspection CLI, and local-only semantic meaning with reader health in Codec.
- 998834b: Ship harn-team, a fourth generic skill covering the run/work/governor tier choice, the governor artifacts, and the drive loop; the injected block points at it (with a governor --help fallback when excluded) and its intent paragraph now names the event-ledger path and links the tool-intent guide.

### Patch Changes

- 8d02beb: Adopt a mid-generation re-attestation into the joined V3 coordination and
  command producer states instead of refusing forever. The producer state path
  is derived from the generation alone, so after a `session.attestation_changed`
  the stored attestation id could never be superseded and every later authority
  transition (for example `agents set-task`) was refused for the rest of the
  generation. The producer now adopts the hook's live attestation id in place,
  preserving its sequence, clock, and observation dedupe, the same continuation
  the hook producer itself performs.
- cff2f31: Start the bounded semantic reader automatically with the Harnery dashboard for
  an active V3 coordination root, recover after a V3 genesis rollover, and
  preserve manual pause and deterministic fallback.
- 454805f: Record exact Codex context usage when Stop hooks omit transcript paths by caching a verified rollout source in owner-only V3 producer state.
- 45d6331: Normalize approved out-of-root claim paths so releases match across absolute
  and dot-dot forms without exposing the external path in Event Ledger events.
- 0c6d95b: Verify the pending session-name display on Codex: the PreToolUse latch and the Stop-time naming ritual now discover the Codex rollout transcript by session id when the hook payload omits `transcript_path`, so an exact display can be stamped as seen on that adapter instead of remaining pending for the session's whole life.
- 1fe67f3: Export `discoverCodexSessionTranscript` from the runtime-telemetry adapter: locate a Codex rollout transcript by session id across the native and WSL-mounted sessions roots when a hook payload carries no `transcript_path`. Codex omits the path on every hook event except Stop, which left evidence-dependent verdicts such as the pending session-name display permanently unverifiable on that adapter.
- c7b5643: Decision and presence observations now join the active V3 hook generation with the adapter's native session ID instead of its privacy-safe session fingerprint.
- 03d05ea: Export the Event Ledger V3 active watch path used by the semantic service from the public V3 barrel.
- bb41057: Rotate urgent semantic readings across every pending generation instead of alternating only the two oldest entries.
- f5cf15a: Preserve the semantic rolling call window when ledger, model, or contract changes invalidate derived state.
- 15caade: Owner resolution no longer lets an inherited foreign-adapter session-id
  environment variable hijack a nested agent's identity: on a cross-adapter
  conflict, the nearest token-verified pid-map anchor (claude-code/codex) now
  outranks the session-env join, while same-adapter conflicts, Cursor's shared
  shells, bridge-marked children, and unverified rows keep the existing env-first
  order. `harn agents health` also surfaces stop-hook remediation-cap
  exhaustions (count, latest, session samples) as an anomaly, so a session whose
  end-of-turn evidence never lands is visible without grepping the debug ledger.
- 5ec35aa: Bound Codex session-name recovery when assistant transcript evidence is unavailable. Routine `agents set-task` calls stay title-silent, pending prompt reminders emit once per minted name, and `agents suggest-name --json` creates the explicit retry boundary with the exact stored name.
- b1e7378: Remove stale heartbeat cache rows for terminal V3 generations after preserving the failed lifecycle observation in the producer diagnostics spool.
- 5b66829: Record privacy-safe per-harness semantic call latency and byte metrics in the bounded service log.
- afdef32: Carry session-naming evidence (`suggested_session_name`, `session_name_seen_for`, `session_name_seen_at`) across a coordination generation reopen of the same native session. A resume or mid-flight onboarding names the same adapter tab, so rebuilding the cache without that evidence re-minted a fresh title and demanded its display again; a multi-day Codex session accumulated five pending names this way. The carry is dropped when the durable identity observably changed.
- c902bee: Preserve bounded semantic call metrics by omitting deferred-only pass logs and throttling repeated sweep errors.
- 0f122e5: Instruction template now names the live V3 ledger location (`.harnery/ledgers/v3/`) instead of the retired `.harnery/events.ndjson` path in the intent-declaration guidance.
- 5fe991e: Keep an already-seen session title silent when the first task update materializes a restarted Event Ledger V3 generation.
- 413e382: Stop-hook remediation backstops: the finish sound no longer replays on stop
  continuations (`stop_hook_active`), so a blocked-stop loop cannot become a
  repeating alarm; consecutive blocked stops in one cycle are capped (default 5),
  after which the stop is allowed so a session whose ritual evidence can never
  land terminates instead of bouncing until its budget dies; and remediation
  messages now carry `--session-id` so evidence from processes that don't
  descend from a pid-map-registered anchor lands under the correct owner.
- eb7791d: Make a semantic service stop finish only the in-flight model call before exiting.
- 0f1de1d: Reject path, URL, command, environment, and secret-shaped text in accepted semantic readings before local persistence.
- 534e7fc: Wake the explicit-start semantic service when a rate-deferred document becomes eligible, even when no new ledger evidence arrives.

## 0.34.1

### Patch Changes

- 4e5e850: Let a latched session recover by repeating `agents set-task`. While the current session name is still pending, the command now returns the unchanged name with `session_name_retry: true`, and PostToolUse creates a fresh ordered display boundary for the next exact block.

## 0.34.0

### Minor Changes

- 34b4c31: Keep wait latency unknown until a completed turn attests wait-channel completeness.
- 34b4c31: Use mnemonic port 4276 as the Harnery dashboard default, honor environment and project-config overrides, and report occupied ports before starting Next.
- 34b4c31: Add an idempotent command that quarantines an invalid V3 authority and starts a clean epoch.
- 34b4c31: Emit bounded delegation, input-wait, progress, and context evidence for Codec, and extend encrypted presence with a privacy-safe remote activity digest.
- 34b4c31: Concurrent critique tiles and provider provenance: `runCritique` now dispatches tiles through a bounded worker pool (provider-tunable via the new optional `concurrency` property on `CritiqueProvider`, default 4) while keeping findings in tile order, and a provider may expose `meta()`, read once after the run and attached to the result as `provider_meta` so hosts can surface route, fallback, and usage provenance in the JSON envelope.
- 34b4c31: Install `harn-decide`, `harn-council`, and the new `harn-end` skill for Claude
  Code, Cursor, and Codex during `harn init`. Cursor and Codex use the shared
  `.agents/skills/` root; Claude Code uses `.claude/skills/`. Drift checks and
  deinit now cover the selected adapter's installed skills, and no unprefixed
  aliases are created.
- 34b4c31: Bring the installed Claude Code, Cursor, and Codex hook sets up to their current
  native lifecycle contracts. `harn init` now repairs stale, duplicated,
  misplaced, and retired Harnery handlers without removing unrelated commands
  from mixed hook groups. `harn init --check` verifies hooks, skills, instructions,
  managed Git hooks, and the V3 runtime profile. V3 now admits Codex session-end
  events and verified Cursor pre-compaction events, and init refreshes an
  incompatible immutable epoch while preserving its archived ledger.

  Workflow children no longer receive operator-only SessionStart remediation
  context, live adapter attestations allow the bounded setup rituals required by
  host repositories, and every package build starts from a clean V3-only `dist/`
  tree so deleted ledger generations cannot leak into a tarball.

- 34b4c31: `agents health` now reports the V2 event ledger's producer health in a new
  `event_ledger` section (JSON) and an `event ledger` row plus anomalies (text).
  The counters are read-only and cover: open tool spans per live generation,
  flagging generations whose turn has closed while spans stayed open (the orphan
  signature that blocks a clean session end); pending finalization requests with
  trigger, age, and allowed-open-span count; intake-spool depth with per-group
  counts; diagnostics-spool counts by category with a last-24h split; and
  span-count pressure against the producer-state reader's span cap. When no V2
  ledger route is live the section degrades to `{ state: "unavailable" }`, and a
  sub-surface that fails to read lands in `collection_errors` instead of
  aborting the report.
- 34b4c31: Pending explicit-end requests can no longer wedge forever. A request whose
  allowed span never closes is cancelled (never terminalized) after a 24-hour
  grace period — cancellation is safe because re-requesting is cheap — and a
  repeated explicit end now reports its exact blocker (open span ids, turn
  state, pending age) alongside the existing request instead of a bare
  already-requested result. The finalization reconciler also drains the hook
  intake spool at the start of every pass, acting as the terminal drainer for
  signals whose appender lost the state lease and exited.
- 34b4c31: New toolkit export `harnery/lib/headless`: run a one-shot prompt (optionally with images) through a locally installed AI coding harness CLI — Claude Code (`claude -p`), Codex (`codex exec`), or Cursor (`cursor-agent -p`) — and get the reply back as text. Promoted from host CLIs that had each grown their own copy for vision-critique providers.

  The API is `runHeadless(request, options?)` (walk the backend chain), `runHeadlessOn(name, request)` (exactly one backend), `availableHeadlessBackends()`, and `whichBin()`. Baked-in lessons from production use: every call runs from a neutral temp cwd so the nested session loads no repo instructions or hooks; the child's stdin is closed immediately (an open pipe deadlocks codex); an empty reply throws so gating callers fail closed; and the chain falls back **per call** — a backend that is installed but errors (rate limit, timeout, transient exec failure) hands the same request to the next backend instead of failing the call. `HARNERY_HEADLESS_BACKEND` forces one backend; `HARNERY_HEADLESS_MODEL` overrides the model.

- 34b4c31: Report explicit V3 context coverage states at completed-turn boundaries. Current
  Claude Code, Codex, and Cursor native hooks now declare context usage unsupported
  unless a terminal payload supplies both used and limit tokens, and latency
  projections preserve partial and missing reasons without storing content.
- 34b4c31: Hook signals now survive producer-state lease contention. Each signal is
  appended to a durable per-session intake spool before any producer state is
  read or validated; whichever process holds the session's state lease drains
  the spool in append order and rescans until an empty pass, and the
  finalization reconciler drains groups whose final appender never acquired the
  lease. `recordHookSignalV2` gains a `spooled` result state and a bounded lease
  retry, `unpairable_tool` results now carry a machine-readable reason, and
  signals that cannot become ledger events (unpairable posts, missing session
  start, unreadable or gate-mismatched intake records, rejected command emits)
  are preserved in an owner-only diagnostics spool with raw content fields
  reduced to byte counts and digests instead of being silently discarded.
- 34b4c31: Route native subagent tool hooks through their session owner's V2 generation,
  classify commands without an open turn as unjoinable rather than rejected, and
  make `agents health` separate current failures from historical diagnostics.
  Active-agent health now follows V2 ledger generations instead of disposable
  legacy heartbeat caches after cutover.
- 34b4c31: Replace every event-recording, coordination-authority, workflow, CLI, web, and
  downstream runtime path with the canonical V2 ledger. Harnery now initializes a
  V2 epoch automatically, validates one generated TypeBox and JSON Schema
  contract, uses deterministic canonicalization and keyed fingerprints, records
  explicit spans and causal links, and fails closed when V2 authority is missing
  or invalid.

  This is a breaking removal of the legacy event contract, its readers, writers,
  rotators, projectors, cutover commands, rollback paths, generated mirrors, and
  compatibility tests. Historical log files are left untouched, but no shipped
  runtime opens or appends to them.

- 34b4c31: Diff-aware QA planning: `harn browse --qa-plan` classifies the rendered page against a persisted baseline and emits a machine-readable review manifest (change class, scope selectors, required contexts, provider-call ceiling) before any vision spend. Text/data-only edits plan zero model calls; a local component change scopes review to its stable anchor (`#id` / `data-qa-scope`); stylesheet changes, unprovable boundaries, and missing baselines widen — never narrow. `--qa-snapshot` persists a render (signature, DOM, full-page screenshot) as the baseline atomically; `--qa-target`, `--qa-theme`, `--qa-state`, `--qa-scope`, and `--qa-states` control keying and explicit inputs. New `harnery/lib/browser` exports: `classifySignatures`, `buildQaManifest`, `saveQaSnapshot`, `loadQaSnapshot`, `resolveQaBaseline`, and the `QaSignature`/`QaManifest` type family; the browser client gains `qaSignature()` (structural fingerprints plus applied-stylesheet digests, including fetched external sheets). Critique verdicts persist with `--qa-snapshot`, and `--qa-reuse` replays them for tiles whose document rect pixel-matches the baseline screenshot at or below a strict band-diff threshold (default 0.001) — regions with baseline findings always re-review, so reuse can produce false re-reviews but never false passes. Providers can declare `tileBudgetPx` to cap band height at the routed model's vision input budget.
- 34b4c31: Add a report-only run-quality subsystem with exact pre-clamp tool-input hashes,
  bounded rotation-aware evidence reads, crash-recoverable coordination, durable
  per-instance snapshots, typed health transitions, validated
  `coord.run_quality` configuration, and optional advisory output in
  `harn agents status`. The package default remains off, and the subsystem never
  changes execution verdicts.
- 34b4c31: Event ledger V2 gains the ADR 0078 recovery contract: `tool.requested`,
  `tool.completed`, and `command.completed` accept an optional `recovery` block
  (`reason` + `requested_event_id`) marking machinery-minted recovery events,
  with validator-enforced rules (derived attestation, unknown outcome,
  per-event-type reason binding). The schema digest advances, and
  `harn ledger-v2 advance-epoch` performs the resulting ledger epoch advance in
  one idempotent, crash-resumable pass: quiesce the ready spool, carry undrained
  intake rows, archive the prior epoch read-only under its genesis ID, then
  install and activate the new candidate anchored to the archived ledger file.
- 34b4c31: ADR 0078 recovery mechanics land across the hook recorder, command recorder,
  and session finalizer. The recorder pairs an unmatched post with a derived
  `tool.requested` instead of discarding the result, suppresses late signals for
  closed spans via a two-turn closed-span memory, stamps spans with native
  payload turn ids (Claude Code's `prompt_id` now counts), sweeps the ending
  turn's spans with derived terminals at every stop boundary and lost-stop
  turn start, relieves span-cap pressure from already-ended turns at the 128
  watermark, and onboards a mid-flight session (fresh epoch, lost session-start
  hook) with a derived `session.started` while still refusing resurrection after
  authoritative termination. Explicit-end salvage terminalizes exactly the
  approved open-span set and completes the end; salvage precedes the 24-hour
  expiry, and only native new work cancels a pending explicit end. A session-end
  command closer gives every abandoned command span a derived
  `command.completed`. Producer state upgrades in place from format 1 to 2.
- 34b4c31: Make derived recovery terminals and pending session finalization visible in
  agent traces. Expose tool pairing, command pairing, and recovery as distinct
  run-quality corpus categories so recovered or incompletely paired sessions
  remain audit-visible without entering healthy corpus quotas.
- 34b4c31: Add one crash-safe V2 session finalizer for native callbacks, explicit end,
  verified archive, idle timeout, parent/run and delegated-agent cascades, stale
  sweeps, supersession, and host disappearance. New `agents end`, `reconcile`,
  archive-observation, and host-observation commands provide manual and supervised
  recovery paths without deleting heartbeat projections or inventing native
  telemetry. Explicit end requests made from inside a live adapter turn are now
  durably deferred until that exact turn and its existing tool spans close; new
  work cancels the request. `agents status --end-turn --end-session` provides one
  safe final command for the `harn-end` workflow.
- 34b4c31: `agents set-task` now registers a fresh session's identity from the
  adapter/connector-stamped session-id environment channel when the
  heartbeat-validated resolver finds nothing. A brand-new (bridge) session has
  no heartbeat until its first set-task, so the validated resolver returns null
  there by design and the session's first ritual command previously errored and
  hard-exited without a command terminal. The env id carries the same trust as
  an explicit `--session-id` argument. Adds `sessionIdentityFromEnv()` to the
  agents core surface.
- 34b4c31: Add the inactive span-native V3 event contract, generated schema, capability profiles, validation, and additive schema-advance checks.
- 34b4c31: Content-aware critique tiling: band seams now snap into content gaps instead of cutting at fixed offsets. The browser client extracts visual atoms (text line boxes, replaced elements, small bordered boxes), and each seam lands at the cheapest cut within a bounded window above its target — clean seams carry a 16px margin instead of the full 120px overlap, while unavoidable cuts keep the overlap and the rubric's artifact mitigation. Selector-mode tiles taller than the band budget are banded internally instead of shipping as one over-tall tile the provider would downscale. New `harnery/lib/browser` exports: `snappedBandRects`, `bandOversizedRect`, `cutCost`, `VisualAtom`, `SnapSeam`, `SnapOptions`; `tilesFromFullPage` accepts an optional `atoms` input and falls back to fixed bands without it.
- 34b4c31: Make `agents status` source its peer and stale counts from live V2 generations
  after cutover instead of counting disposable legacy heartbeat-cache files.
- 34b4c31: Delete the complete Event Ledger V1 and V2 implementation and make V3 own its contract branches, hook normalization, IDs, capability profiles, fingerprints, schema generation, fixtures, and tests.
- 34b4c31: Restore Claude Code and Cursor Stop enforcement from privacy-safe V3 ritual observations, including monotonic Cursor remediation windows and repeatable empty task declarations.

### Patch Changes

- 34b4c31: Surface an explicit note when adapter-probe sample replay finds no fixtures, so an empty replay is distinguishable from a passing one in JSON and TTY output.
- 34b4c31: agents ping now emits a canonical `state.ping` event carrying the complete delivery record (sender via the envelope, `peer_instance_id`/`peer_name` in data, bounded `body_summary`). Previously a ping was only a journal append plus generic command capture, so no read-only observer could see that a directed message happened without joining journal files. Additive event type per the schema's forward-compatibility rules; consumers that don't know it ignore it.
- 34b4c31: browse checks: three false-positive fixes learned from one QA session. The runt gate skips a lone token hosted by a padded, boxed inline element (a code chip, pill, or badge is a UI control, not a prose word — it cannot be rebalanced by rewording, tag rows legitimately wrap to a single chip, and its shifted glyph box buckets as a phantom line beside normal text). The crowd gate excludes code-family tags (CODE, KBD, SAMP, VAR, OUTPUT) from panel classification — a flex/grid tag row blockifies their computed display, which defeated the inline-display exclusion and made bordered chips read as crowded cards. The critique rubric now tells the vision model that content cropped by a tile's own top/bottom slice boundary is a tiling artifact, not a defect — boundary crops were surfacing as spurious findings up to high severity, and their noise camouflaged real clipping reports.
- 34b4c31: Keep repeated Cursor prompt signals inside one canonical V3 turn boundary.
- 34b4c31: Keep recovered command and session terminals ordered across finalizer processes.
- 34b4c31: Preserve each turn's slowest observed hook duration beside its bounded hook name so latency reviews can distinguish one slow invocation from broad harness overhead.
- 34b4c31: Clarify the run-quality rollout gate by separating evaluator-detectable stall
  recall from the reported detection rate for independently reviewed silent
  stalls that the two-precursor corroboration rule intentionally cannot detect.
- 34b4c31: Stop treating `health.capability_drift` as a generation-scoped event after
  `session.ended`. That signal is emitted on purpose once the generation is
  terminal (`generation_ended: true`); folding it through `event_after_terminal`
  fail-closed the whole ledger and blocked every agent from editing.
- 34b4c31: Commit causally related V3 ready rows in parent-before-child order across concurrent producers.
- 34b4c31: A claim re-acquire by its current holder is idempotent and refreshes the
  holding; only a different subject's acquire is an authority-blocking conflict.
- 34b4c31: browse checks: the clip gate now excludes two intentional-hiding idioms instead of failing on them. Visually-hidden (sr-only) content is a ~1px absolutely-positioned box whose clipping IS the accessibility pattern — its box is not zero-area and the legacy `clip: rect(0,0,0,0)` it relies on is not an overflow style, so nothing recognized it and every accessible page failed the gate. Single-line ellipsis truncation (`text-overflow: ellipsis` + nowrap + hidden overflow) is deliberate design owned by the dedicated truncation check. Both now land in the result's `excluded` list with audit reasons (`visually-hidden`, `ellipsis-truncation`) rather than in `issues`.
- 34b4c31: Codex archive reads now lazy-load `bun:sqlite` so Node importers (the dashboard) can load the module and fail closed instead of crashing at import. The Bun CLI path still opens the database the same way.
- 34b4c31: List live-display rows across generations and write the owner-only overlay from command and hook producers so local Codec can merge scrubbed intent without storing it in the ledger.
- 34b4c31: Report native-hook inference timing as unsupported for current Claude Code and Codex runtimes instead of promising a field their Stop schemas do not expose.
- 34b4c31: agent-hook now no-ops a `--adapter claude-code` invocation whose payload is
  Cursor's dispatch envelope (top-level `cursor_version` field). On hosts wired
  for both adapters, Cursor executes the Claude Code project hooks too, piping
  them the same payload as its own hooks; recording that stray dispatch minted a
  twin generation per session start, could supersede the real generation, and
  flooded missing_session_start diagnostics. Detection reads the payload rather
  than the environment: Cursor's hook processes do not carry CURSOR_AGENT, and a
  genuine Claude Code session nested under a Cursor agent shell must not be
  skipped. The skip fires before notification sounds, pid-map writes, and V2
  recording, and leaves a `cursor-payload-claude-adapter` breadcrumb in the hook
  debug log.
- 34b4c31: Keep Cursor tool counts unknown when no tool hook attests the turn instead of recording an exact zero.
- 34b4c31: Classify Cursor tool coverage by local or cloud execution mode so private-worker turns no longer promise an unavailable exact aggregate.
- 34b4c31: Say why the coordination dashboard is empty. A blocked ledger route or an unsafe authority view produced the same blank agent list as an idle repo, so a web build older than the ledger looked identical to nobody working. The empty state now carries the reason and names the restart that fixes the common cause.
- 34b4c31: Strengthen diff-aware page QA before manifest enforcement. QA signatures now fingerprint opaque SVG and canvas content, so pixel-bearing edits cannot be mistaken for text-only changes. Scoped manifests fail closed when a selector matches nothing, record interaction outcome assertions, and accept an explicit component boundary for stylesheet-only changes. Reuse also rejects failed or partially covered baselines.
- 34b4c31: Scan first-level in-tree packages for `docs/audits` and `docs/issues` indexes, not only the host root and git submodules. Packages that live in the monorepo without a `.git` dir (so they are not submodules) were skipped, and their README tables went stale.
- 34b4c31: Limit session-name changes to the initial task declaration and the terminal done transition. Active and blocked lifecycle changes no longer re-mint or display titles; done now prepends exactly `[DONE] ` to the original session name.
- 34b4c31: Require a newly suggested session name to appear as the next copyable assistant block before later tools can run. PostToolUse now injects the exact block, PreToolUse verifies it across Claude Code, Codex, and Cursor, and prompt reminders continue until the current name is actually observed. The gate always permits single `agents set-task` and `agents status` remediation commands, so it cannot deadlock its own turn-closing workflow.
- 34b4c31: Make connector-marked owner attribution require a heartbeat-validated session identity. Codex commands crossing the Windows-to-WSL bridge now fail unattributed instead of falling through to a foreign PID or singleton owner, hook and CLI resolvers share session-before-PID precedence, and command events record their owner-resolution source and bridge marker.
- 34b4c31: End-turn Git finalization now fails when the coordination repository is behind
  its fetched upstream, when a submodule checkout is behind its parent gitlink,
  or when a checkout has diverged from that gitlink. A checkout ahead of its
  gitlink remains treated as another session's in-flight work rather than a
  global blocker.
- 34b4c31: Direct work retries now inherit the previous attempt's recorded specialist profiles when the caller does not supply a replacement map.
- 34b4c31: Durable governor and work listings now skip unreadable records and report a warning for each one while direct record loads stay strict. Governor creation also rejects specialist profile keys that the frozen governor schema does not support.
- 34b4c31: Two coordination-attribution fixes. Owner resolution via adapter session-id env vars no longer lets a subagent or workflow-child heartbeat outrank the session's own heartbeat when both carry the same session id (in-process subagents inherit the adapter env, and the busiest child could capture the session's journal/decision/artifact writes). And a pre-tool-use guard deny now emits `claim.release` for its targets: the write never happened, but the already-emitted `tool.pre_use` event would otherwise resurrect the path as a held claim on the next heartbeat rebuild and block the end-turn finalization check until a manual release; `readSessionWriteClaims` subtracts these `guard_denied_*` releases while keeping every other release reason in finalization scope.
- 34b4c31: Cache complete V3 ledger reads by storage identity and validate only newly
  appended active-ledger frames, while retaining full fallback checks for
  rewrites, replacements, catalog changes, and corrupt frames.
- 34b4c31: The AGENTS.md orientation block now teaches the `agents lifecycle` command: declaring `blocked`, `done`, and `active`, the Git finalization gate on `done`, and that ordinary `set-task` calls never change lifecycle. Consumers pick the paragraph up on their next `init` re-splice.
- 34b4c31: Mark a regressing wall clock on V3 producer events instead of writing an unmarked regression that fails the canonical reader and darkens every live agent.
- 34b4c31: Keep end-turn Git finalization paths repo-relative on macOS when the working
  tree crosses the system's `/var` to `/private/var` filesystem alias.
- 34b4c31: Add an opt-in deferred V3 WAL drain path for matched harness experiments while keeping production writers on immediate draining by default.
- 34b4c31: Fix Codex session-name verification after later commentary or a turn boundary. PreToolUse now preserves the first exact post-mint display as evidence. An unavailable transcript remains explicitly unverified and does not block the tool.
- 34b4c31: Make `browse --check-clip` catch in-flow elements that escape the horizontal bounds of their nearest block parent when CSS overflow remains visible, and report the nearest boundary responsible for an overrun.
- 34b4c31: Keep adapter hooks portable when Harnery is installed outside the consumer repository. `harn init` now writes the installed `agent-hook` executable from `PATH` instead of a developer-machine-relative path, while embedded checkouts continue to use their repository-relative launcher.
- 34b4c31: Allow `harn agents heal --kind heartbeat` to accept `--adapter`, so external restart tooling can recreate a missing Codex or Cursor heartbeat without mislabeling it as Claude Code.
- 34b4c31: Retry no-clobber lease acquisition when the observed owner releases during contention.
- 34b4c31: The V2 coordination recorder now completes a stale pending transaction left by a crashed writer instead of refusing every subsequent mutation. Hook observations are one-shot, so a pending entry whose owner died between the durable apply and the bookkeeping clear could never be retried by its own source, wedging the authority permanently. When the idempotent outbox can still settle the stale transaction (receipt present, or the ready record reconciles cleanly), the recorder finishes the bookkeeping and processes the new observation; a pending mutation that cannot be settled is still refused rather than guessed at.
- 34b4c31: Expose same-boot recovery intervals as tool-time upper bounds while keeping swept V3 durations unknown.
- 34b4c31: Keep Windows-hosted Codex identity attached after a WSL process-tree refresh. Payload-free hook and pre-commit guard calls now join the forwarded thread ID to one live V3 generation, reject missing or ended generations without falling back to old PID maps, and remain isolated when several Codex tasks share a checkout.
- 34b4c31: Status observations now use the native owner ID when a new V3 projection has no cache. Previously, they tried to join the hook generation with the canonical session fingerprint and emitted `hook_generation_not_joinable`.
- 34b4c31: Distinguish a prior V3 schema digest from malformed genesis fields so hosts can rotate the epoch through init instead of treating an upgrade as authority corruption.
- 34b4c31: Harden release boundaries identified by CodeQL: heartbeat cache paths now require canonical direct-child instance IDs, QA anchor selectors use complete CSS escaping, snapshot keys avoid backtracking regexes, and instruction splicing trims whitespace without repetition-sensitive patterns.
- 34b4c31: Keep the session-name display latch's remediation exemption working when the command carries a trailing stream redirect. `agents status --end-turn 2>&1` previously failed the shell-control-syntax check on the `&`, which disabled the one exemption that can close a latched turn: the latch blocked every tool call, and the end-of-turn rule required the very command the latch was blocking, so the session could satisfy neither. Redirects to `/dev/null` or another descriptor are now stripped before the check, while pipes, chaining, substitution, and redirects to a named file stay rejected.
- 34b4c31: Stop repeating the same suggested session-name block after unrelated tools while adapter transcript evidence is still catching up. Harnery now injects the display instruction only for the result that minted the initial name or the terminal `[DONE]` name.
- 34b4c31: Make simultaneous first-time lease acquisitions tolerate another contender creating the lease directory.
- 34b4c31: fix: the stop-hook naming rule now honors the session-name sighting stamp on the live coordination row. A remediation stop cannot record a fresh turn.completed (the turn's first stop closed the turn span), so when that first terminal lost the transcript flush race and recorded present: false, the rule blocked every retry forever. The stamp written on first sighting is durable evidence the name was shown; the rule consults it before blocking.
- 34b4c31: When a later generation for the same instance is superseded, the safety
  projection retargets current generation to the surviving live sibling so
  whoami and set-task still see the live session.
- 34b4c31: Treat successful NotebookEdit and StrReplace tool outcomes as run-quality progress alongside the existing write-tool set.
- 34b4c31: Route hooks without repeated native session identity through their single live instance authority.
- 34b4c31: Add the `harnery-doc/v2` markdown metadata validator and `docs metadata validate` audit command. The audit reports valid, invalid, legacy, and missing files and provides a strict cutover mode for hosts migrating their documentation corpus.
- 34b4c31: Restore first-task session naming after the V2 ledger cutover. Task prose and
  the suggested title live only in the generation-bound disposable coordination
  cache; the durable V2 ledger continues to retain only privacy-safe task state
  and fingerprints.

## 0.33.0

### Minor Changes

- 6fe8e44: Add dry-run-first Claude Desktop cleanup backed by durable task lifecycle
  events, with account scoping, atomic archives, and an explicit legacy-title
  compatibility option.
- 9b1bf98: Add explicit agent task lifecycle declarations with durable transition events,
  Git-finalized completion, idempotent repeats, lifecycle-neutral task updates,
  and active, blocked, or done session-name re-mints.
- c2dc561: Add event-derived activity and task lifecycle state, durable replay helpers,
  and verified Codex permission-request evidence.
- c5b5a1c: Expose activity and task lifecycle across CLI, prompt context, cross-machine
  presence, and web views, with durable ended-session reconstruction.

### Patch Changes

- 955fe43: Diagnose Codex hook authorization separately from manifest wiring, and require
  hook review before starting a freshly initialized Codex task.
- 3825c40: Stop-enforcing adapters (Claude Code, Cursor) now receive a fresh per-prompt turn-ritual reminder from UserPromptSubmit: declare the turn focus with `agents set-task` and finish with the end-of-turn status command. Satisfying the contract up front is far cheaper than the bounce-and-retry the Stop hook otherwise forces; enforcement-only compliance was measured missing on a double-digit share of turns. Claude Code's variant asks for the status box pasted verbatim; Cursor's does not, since Cursor renders the box inline. Subagents, transient sessions, and workflow children are exempt, matching the status footer. Enable via `agent-coord prompt-context --turn-ritual-nudge <adapter>` (the shared hook path wires it automatically).

## 0.32.0

### Minor Changes

- b466ae5: `doctor`: flag an adapter whose CLI is installed but that has no hooks wired

  The `adapter hooks` check only reported drift for an adapter already carrying at
  least one Harnery hook. An adapter with none — including one whose settings file
  does not exist — was skipped before any check ran, so a project could have Codex
  or Cursor installed, have no hook manifest for it at all, and still see every
  `doctor` check pass. Agents starting a session through that adapter registered
  nothing, and nothing in the output said so.

  `doctor` now warns when the project plainly uses Harnery hooks (some other
  adapter is wired) and the unwired adapter's CLI is installed, with the
  `init --adapter <id>` remedy. Both conditions are required, so a project that has
  never run `init` and a project without that CLI both stay quiet.

  Adds `summarizeAdapterWiring()` to `core/hooks/adapter/wiring.ts` for the
  wired/unwired split. `loadAdapterWiring()`'s contract is unchanged: it still
  reports drift only, and a bare settings file still never false-warns.

- 44300db: Replace ambiguous compatibility aliases with one canonical CLI, hook,
  configuration, adapter-state, workspace API, and durable-workflow contract. The
  guarded status command is now `agents status --end-turn`, with no `--final`
  alias.
- 8a3dff3: Git hooks join the managed lifecycle: `init` installs them, upgrades ride the package, `deinit` removes them

  Coordination behavior in a consumer's git hooks used to be the consumer's
  problem: hosts copied the staged-path collection, submodule canonicalization,
  gitlink probe, verdict call, and claim-pruning shell into their own
  `pre-commit` / `post-commit` / `post-checkout` files, and those copies sat
  outside the upgrade path. The first host's copies decayed for months (one hook
  had a recycled-pid guard the other two never got; all three shared an identity
  blind spot) and even shipped calls to an `agent-coord log` subcommand that does
  not exist. Nothing in `init`, `deinit`, or `--check` knew git hooks existed.

  Now the whole surface is machine-owned, on the same contract as the AGENTS.md
  instructions block:

  - **`agent-coord git-hook <event>`** owns every piece of hook behavior
    in-process: staged/committed/checkout-removed collection (rename-aware,
    submodule-canonical, gitlink-discriminating, clean-in-worktree gating), the
    commit-conflict verdict, and claim pruning. Fail-open by design: an internal
    error never blocks a commit; a clean conflict verdict still does. A repo's
    root commit now prunes claims too (the bash era silently skipped it).

  - **Hook files carry only a hash-versioned managed region**
    (`# harnery:begin git-hook-<event>` markers, the `#`-comment sibling of the
    Markdown region syntax) that locates `agent-coord` in either consumer layout
    (git submodule or node_modules) and invokes `git-hook <event>`.

  - **Adoption is explicit and upgrade-safe.** A project that upgrades harnery
    but never runs `init` sees no change: `init --check` treats never-installed
    git hooks as "not adopted" (green), so a CI or pre-commit wiring of
    `--check` cannot go red on upgrade. `harn doctor` carries the nudge instead
    (warn: "git hooks not installed; run init"). Once any region exists, a
    missing or stale one is drift again.

  - **`init` installs or refreshes the regions** (honoring `core.hooksPath` and
    worktrees via `git rev-parse --git-path hooks`): a missing hook file is
    created whole and executable; a host-authored hook gets the region inserted
    after its shebang, everything else untouched. **`init --check`** reports a
    missing or stale region as drift (exit 2). **`deinit`** removes the region,
    deleting only files harnery created whole.

  `spliceRegion`/`removeRegion`/`checkRegion` accept an optional comment style
  ("html" default, "hash" for shell files); existing callers are unchanged.

  Removed: the stdin-based `agent-coord verdict --rule=commit`, `post-commit`,
  and `post-checkout` entry points (the pre-region host-hook contract). No
  shipped harnery surface ever called them; a host that still does lands in the
  fail-open unknown-rule branch, which is the same outcome those hooks already
  had for a malformed request. The in-session wiring hint now names `init`
  instead of the retired invocation.

- 7f0cf1a: Add `harn docs links`: an internal Markdown link checker that resolves relative targets and validates the heading fragments they point at. Reports `missing-target`, `missing-fragment`, `case-mismatch` (with the on-disk path as a suggestion), and opt-in `escapes-repo`. Fragments are matched against GitHub's anchor rules, including duplicate-heading `-1`/`-2` suffixes, `{#custom-id}` suffixes, and HTML `id`/`name` attributes.

  Built for a low enough noise floor to be worth reading: code fences and inline spans are masked before parsing, external/`mailto:`/protocol-relative/root-absolute targets are skipped, template placeholders (`{{x}}`, `${x}`, `<placeholder>`) are treated as unresolvable by design, `#L42` line refs and `#/spa/route` hash routes are never treated as headings, and findings in `archive/`, `audits/`, `changelogs/`, `handoffs/`, and `decisions/` documents are downgraded to warnings, as are lifecycle docs whose YAML frontmatter carries a terminal `status:` (resolved/wontfix/shipped/abandoned) — open ones stay errors (`--strict` opts out of both downgrades). Per-link `<!-- links-allow: reason -->` and per-file `<!-- links-allow-file: reason -->` escape hatches cover the rest. Advisory by default — `--fail` is the opt-in exit-code gate, so making link health blocking stays a host decision.

- e1da455: Add authenticated environment-proxy routing, fixed-egress browser gating, WebRTC leak protection, graceful headed-session signaling, and owner-only Netscape cookie export to `harn browse`.
- 62c7eab: Add authenticated owner-only live control for opted-in headed `browse` sessions, including sanitized inspection, strict locator actions, shared-context tab management, screenshots, and clean multi-process lifecycle handling.
- 1c9bc09: Recorded fork lineage. A branched conversation is now a first-class recorded
  relationship instead of an inference: Claude Code forks are detected from
  preserved message uuids at the tool.pre_use heal (the fork never fires its own
  SessionStart), `forked_from` lands on the branch's name-history row and rides
  the heal event for replay convergence, session-start context names the parent
  ("branched from agent-X's session…") with a generic inherited-name clause as
  the fallback, and `agents identity assume` refuses a fork ancestor
  (`identity_is_ancestor`) unless `--force-ancestor` marks deliberate
  succession. Also fixes the pre-existing hole where a forked Claude Code
  session ran as a permanently nameless heartbeat: healHeartbeat now mints a
  pool name for a main session with no history. `assign-name` and
  `heal-heartbeat` accept `--forked-from` for adapters that can supply a parent
  id directly.
- 41bdaff: Make the session-name ritual reliable. The suggested session name is now built on the session's first NON-EMPTY `set-task` (a bare clear no longer consumes the naming window), on the `--session-id` path too, and never for subagents or workflow children; the result carries a right-time `note` telling the agent to fence the name. The UserPromptSubmit reminder re-emits on every prompt until a name is produced instead of hash-deduping away after one ignored prompt. `turn.stop` now detects the name in assistant reply text (assistant text blocks only — tool_result rows carrying the set-task JSON must not count) as `session_name_present`, stamping `session_name_seen_at` on the heartbeat, and on Claude Code the Stop hook enforces the naming turn via the new `stop-hook.session_name` rule. Cursor stays soft (its Stop payload carries no transcript); Codex stays observe-only. `state.task_set` events carry `first_of_session` + `suggested_session_name`, and the heartbeat projector rebuilds both naming fields from events. `buildSuggestedName` moved from `commands/agents.ts` to `core/agents/state/heartbeat-writer.ts`.
- f87bf4e: Commit verdict resolves committer identity itself; `resolveOwner()` gains a validated Codex-thread tier

  A host's pre-commit hook used to resolve its own `instance_id` (typically with
  a hand-rolled pid-map ancestor walk) and pass it into `agent-coord verdict`.
  Any copy of that logic decays independently of `resolveOwner()`, and the walk
  itself has a structural blind spot: a commit spawned across a process boundary
  (e.g. a Windows→WSL bridge) descends from no registered process, resolves as
  unattributed, and the agent's own claims then read as a peer's. The
  self-attribution rescue can never cover that case — its pid gate refuses
  whenever the holder has a live pid anchor, and a live session always does. In
  practice this produced runs of false-positive self-blocks that taught agents
  to reach for the bypass env var as a reflex.

  Two changes:

  - `CommitVerdictRequest.instance_id` / `session_id` are now optional. When
    absent (or the legacy `__unattributed__` sentinel), `evaluateCommit()`
    resolves the committer via `resolveOwner()` from its own process context,
    and `CommitVerdictResult` / the verdict envelope carry the resolved
    `instance_id` back so callers can use it for logging. Hooks should send
    staged paths + bypass only and stop resolving identity themselves.

  - `resolveOwner()` gains a final tier: `CODEX_THREAD_ID`, accepted only when
    it is format-safe and a heartbeat by that id exists under
    `.harnery/active/`. Codex sessions use their thread id as the heartbeat
    instance_id, and bridges forward the variable into process trees the
    pid-map walk can never reach; the heartbeat requirement keeps a stale or
    garbage value from fabricating an identity.

  The `post-commit` and `post-checkout` unclaim handlers get the same
  treatment: when the request omits `owner`, they resolve it in-process rather
  than silently no-oping. The silent no-op was the quiet half of the bridge
  failure — a bridged commit that did land never pruned its claims, so they
  lingered as stale conflicts for every commit after it.

  Explicitly passed identity still wins, so existing callers are unaffected.

### Patch Changes

- 776cb37: Expose per-tab document navigation receipts from headed browser sessions so callers can verify direct operator refreshes independently of control-channel actions.
- 4fe5afe: Recognize Codex Desktop's `CODEX_THREAD_ID` as a session identity source so
  coordination commands resolve the correct heartbeat when tool processes cross
  the Windows-to-WSL boundary.
- 08f13ed: Resolve Windows WSL UNC write claims during end-of-turn Git finalization.
- 48d9c67: `browse --check-clip`: stop reporting scrolled-out content as clipped

  The clip rule treated `overflow: auto` and `overflow: scroll` exactly like
  `hidden`, so anything a reader could reach by scrolling counted as a layout
  defect. A table with a `max-height`, a code block wider than its column, any
  capped scroll region — each reported one issue per row or line, and the fix the
  report implied (remove the cap) was the opposite of the intent.

  An axis now stops being checked at the first ancestor that scrolls it, including
  the queried container itself. Constraints from ancestors _inside_ that scroller
  still apply, so an `overflow: hidden` box nested in a scroller is still reported:
  scrolling the outer container cannot reveal what the inner box cut off.

  Text handling follows the same rule instead of its previous special case, which
  skipped a text node entirely when its nearest block owner scrolled horizontally.
  Such text is now still checked vertically, where a real clip can hide it.

  Content inside a collapsed `<details>` no longer counts either. Chromium hides it
  through the `::details-content` pseudo, which is not in the ancestor chain, so no
  computed style on a real ancestor reported it and every closed accordion panel
  read as text clipped out of its container.

  Both classes were previously masked on busy pages: the check caps at 100 issues,
  and a single capped table could fill it, so a real finding further down the
  document never got recorded.

- 01e4d78: Make every browse fail flag execute its check or reject a missing target, fail closed on inconclusive results, and filter normal font/subpixel paint from clip failures.
- bbee1d0: Guard cross-root writes with explicit finalization roots. Projects that require
  `agents status --end-turn` can authorize sibling Git repositories or deliberate
  non-Git output roots in project config. The pre-use hook now rejects unsupported
  targets before mutation, while the end-turn checker preserves durable released
  claims and applies the normal dirty and remote checks to authorized sibling
  repositories.
- 3bc9176: Add an ownership-aware `agents status --end-turn` check that withholds the status
  box until the current session's held paths, submodule pointers, and touched
  repositories are committed and pushed. Released claims remain in scope through
  the session's durable write-claim history, so a local commit cannot hide by
  reducing the active file count to zero.

  Submodule completion compares gitlink commit IDs directly, so unrelated dirty
  files inside a peer's submodule working tree do not create a false block.

- f2ea0c6: Infer governor proposal roots from the dependency graph's single final outcome instead of requiring planners to nominate the root separately.
- 59d25f9: Keep common governor planning, independent review, and revision focused on frozen mission contracts and candidate-specific findings without universal program-shape or delivery-strategy advice.
- 79dbc2d: Make automatic Git finalization a default-off host policy while keeping `agents status --end-turn` available as an explicit check.
- 5ff8604: Detect an incomplete Windows-native Codex to WSL identity bridge in `doctor`
  and at SessionStart, without changing Git or hook trust.
- 8d973c7: Serialize Chromium process launches by default. Harnery still allows browsers
  to run concurrently after startup, while avoiding transient Playwright
  `connect ENOENT` failures when Bun's full test suite or a browse fan-out opens
  several persistent contexts at once. Environments with extra process headroom
  can raise `HARNERY_MAX_BROWSER_LAUNCHES` explicitly.
- b8b2479: fix: stop the session-naming rule from deadlocking after a name is sighted

  The Stop verdict's naming rule passes only on an in-window `turn.stop` carrying
  `session_name_present: true`. Once the heartbeat recorded a sighting, the hook
  omitted that field on every later stop, so nothing could re-emit it and every
  reply blocked, including the replies that reproduced the exact name the rule
  asked for. A satisfied name now reports `true` on each stop.

  `turn.stop` also carries the new `session_name_present_for`, naming which
  suggested name the sighting covered. A projector rebuild used to attribute an
  older sighting to whatever name was current during the replay, so a re-minted
  name looked satisfied without ever having been shown; the attribution now
  follows the event, and a sighting that predates the field leaves it unset so the
  next stop re-scans.

- efeebac: Emit `status_box_present_strict` on `turn.stop`: the assistant-text-only variant of the rule-2/3 status-box detection, shadow telemetry alongside the existing loose scan (which also matches the box inside the status command's own tool_result row). The Stop verdict does not read it yet; the field exists to measure the divergence rate before deciding whether the gate flips to the strict scan.
- f64706e: Make `browse` layout fail gates exit 2 for unknown results when enabled, and
  treat rounded containers as rectangular geometry instead of inconclusive
  clipping.
- 6d730eb: Make `harn browse --check-clip` inspect every matching scope and catch rendered text that paints outside its nearest block parent.
- fda3a91: Derive Windows-visible file-link roots for Codex tasks opened on WSL UNC
  workspaces, inject the mapping into session and prompt context, and record
  Linux-root Markdown destinations as non-blocking `turn.stop` telemetry.

## 0.31.6

### Patch Changes

- 9ce807e: Normalize Cursor Glass conversation ids before emitting coordination events and
  resolve legacy dual heartbeats deterministically in favor of the canonical id.

## 0.31.5

### Patch Changes

- a051191: fix(stop-hook): end the Cursor end-of-turn remediation loop

  A Stop block on Cursor re-prompts by auto-submitting the message as a new user
  turn. Because repairing the ritual runs a command, that new turn needed both
  ritual signals again while the signal from the previous turn fell outside the
  window, so satisfying one rule failed the other and the two alternated until
  Cursor's followup cap.

  The Stop verdict now recognizes a turn Harnery itself opened, via a machine
  marker at the head of the followup message, and anchors the window at the last
  prompt a human wrote. Ritual signals accumulate across a remediation chain, so
  each repair makes progress and the chain terminates. The Cursor followup also
  names both commands now, which reduces the common case to one followup.

  Claude Code (exit-2, same turn) and Codex (observe-only) are unchanged. See ADR 0053.

## 0.31.4

### Patch Changes

- 7344fd9: Truncate an over-long workflow evidence label instead of failing the run.

  `evidence()` is called at the END of a stage, so throwing on an over-long label discards everything the run produced. A completed three-agent review was lost this way because its label ran 31 characters past the 200-char bound.

  The label is a display string; the substance lives in `summary` and `ref`. It is now shortened with a visible `…[truncated]` marker, matching the posture the transcript writer already takes when it shrinks an oversized record. A missing or blank label still throws, since that is a caller bug rather than an overflow.

- 7cf0e2f: Normalize punctuation in the shipped `harn-decide` and `harn-council` skill templates (and the owned-skill header marker). Instruction prose only; decision and council engine behavior is unchanged.
- 7344fd9: Register workflow children from the engine instead of relying on the child's own hooks.

  A spawned child previously became visible in `agents list` and on the workflow run page only if its adapter fired Harnery's hooks. Headless `codex exec` fires none, so codex children were invisible for the entire duration of a stage while actively working, and the run page rendered "no live session" beside a live agent.

  The engine now writes the child heartbeat itself at spawn and removes it in the `finally`, so visibility is a property of the engine rather than of whichever vendor CLI a stage happens to use. Registration is idempotent and preserves `started_at` plus any claims a hook already recorded, so hook-firing adapters keep enriching the same heartbeat. Both calls are best-effort and can never fail a spawn.

## 0.31.3

### Patch Changes

- 3fb97a0: Stop killed and swept heartbeats from coming back on the next event drain. `claim.release` and `health.heartbeat_swept` no longer seed a heartbeat when no live file exists, sweep telemetry sets `ended_at` without refreshing liveness, and `kill-heartbeat` emits a `health.heartbeat_swept` (`reason: killed`) terminal marker before its claim releases.

## 0.31.2

### Patch Changes

- 3a09039: Keep hooks written by pre-rename releases working after a package upgrade by accepting `--harness` and `HARNERY_AGENT_COORD_HARNESS` as aliases for their `adapter` replacements. `harn init` still migrates consumer settings to the current names.

## 0.31.1

### Patch Changes

- a866bc7: Fix `grep -c` and tunnel port detection on hosts without GNU tooling

  `grep -c` returned no rows on any host whose only search engine is BSD grep
  (notably macOS without ripgrep). BSD grep honours `--null` for content and `-l`
  records but ignores it under `-c`, emitting `<path>:<count>` where GNU grep emits
  `<path>NUL<count>`, so every count row was discarded as unframed output. The
  count decoder now also reads the unframed shape, splitting on the last colon so a
  path containing colons still parses.

  `tunnel`'s listening-port probe shelled out to `ss` (iproute2, Linux-only) and
  silently returned an empty set elsewhere, reporting every port as free. That let
  `allocateGatePort` hand out an occupied port and made the reload port-release
  check inert. It now falls back to `lsof` when `ss` is unavailable.

- 2c23ca9: Resolve one coordination root for the hooks and the CLI

  With a shell inside a submodule that carries its own `.harnery/`, the Stop hook
  and the CLI resolved different coordination roots, and the end-of-turn rules
  became impossible to satisfy. The hook walked up from `CLAUDE_PROJECT_DIR`/cwd
  and read the submodule's `events.ndjson`; the CLI asked git for the superproject
  first, so `agents status` emitted `state.status_checked` into a stream the hook
  never opened. Rule 1/3 filters events by `instance_id` within one stream, so a
  correctly-scoped event in the wrong file is invisible: every turn blocked, and no
  sequence of CLI commands could clear it.

  Resolution now follows the session's own heartbeat. `resolveCoordRoot()` is the
  single implementation — the hooks' `findCoordRoot()`, the CLI's `monorepoRoot()`,
  and `resolveEmitRoot()` all delegate to it — and among the candidate roots
  (every enclosing `.harnery/`, nearest first, plus the git-derived roots) it picks
  the one whose `active/` already knows this session, falling back to the nearest.
  Picking a root by shape was wrong in one direction each: preferring the
  superproject stranded a session whose adapter opened the submodule itself, and
  walking up from cwd alone stranded the mirror-image case of a superproject
  session whose shell had cd'd into a submodule. The session's heartbeat settles
  both, and the adapter-exported session id needed to recognize it reaches a plain
  tool-call subprocess even though `CLAUDE_PROJECT_DIR` does not. The single-live-
  agent fallback is deliberately not a discriminator: a lone stranger in the wrong
  root is how `whoami` came to report another agent's name, task, and file list as
  its own.

  What forced the old behavior was a layout assumption: roughly twenty call sites
  built their helper path as `<coordRoot>/harnery/bin/agent-coord`, which exists
  only when the root is a superproject carrying harnery as a submodule. Bending
  root resolution toward the superproject kept those spawns working. They now
  resolve through `coordBinPath()`, which finds the binaries from harnery's own
  package location and so works from `src/` under Bun, from `dist/` on Node, and
  from `node_modules/harnery`.

  Two failures that followed from the same assumption:

  - `agents set-task` (and `release-claim`) crashed with "null is not an object
    (evaluating 'result.stderr.trim')" instead of reporting a missing helper.
    `spawnSync` reports `status: null` AND `stderr: null` when the binary cannot be
    executed, so the `status !== 0` branch dereferenced null. Failures are now
    described by `spawnFailureMessage()`, and a helper that cannot be found is a
    named error rather than a crash.
  - `agents heal --kind heartbeat --owner <truncated>` minted
    `.harnery/active/<prefix>.json`, a heartbeat no reader resolves, while
    reporting success. Heal now refuses when the owner is a strict prefix of
    `--session-id` or of a live heartbeat's `instance_id`, and names the id to
    retry with. The diagnostics that produced those truncated ids
    (`agents context`, `whoami`, `status`, `council contribute`) quote the owner in
    full, since an abbreviated id in a message whose purpose is to hand back an id
    reads as complete and gets pasted straight into `--owner`.

## 0.31.0

### Minor Changes

- d81e92b: Give a consumer's own coordination policy the same lifecycle as harnery's block.

  The instructions block harnery splices into `AGENTS.md` is generic on purpose, because it ships to every consumer. A project with real policy of its own therefore had nowhere machine-managed to put it, and hand-maintained it next to the block, where nothing kept the two in step and nothing reported when the hand-written half went stale.

  Name a file instead:

  ```jsonc
  // .harnery/config.jsonc
  { "instructions": { "hostAddendumFile": ".agents/host-instructions.md" } }
  ```

  `init` splices that file's contents into a second managed region right after its own block, `init --check` reports drift against the source, and `deinit` removes it. Deleting the config key and re-running `init` takes the region back out, so turning the addendum off needs no new command.

  Harnery never parses or renders what the file says. That is what keeps one generic mechanism useful to consumers whose policies have nothing in common, and it is why the config key won over exporting the splicer as a primitive: `init` and `deinit` are registered inside harnery, so a host wiring its own region would have had to wrap both commands and reimplement apply, refresh, check, and remove.

  A path that is absolute, escapes the project, is missing, or is empty fails the run before the first write, so a mistake leaves `AGENTS.md` exactly as it found it rather than silently dropping a section the host believes is still there.

- d81e92b: Add `browse --assert`: assert page values without a human reading the page.

  The layout and content checks answer "does the page look right"; `--assert` answers "does it SAY the right thing" — the heading text, a price, how many cards rendered, whether an error banner is absent. It lets an agent confirm the values it expects and gate on them, instead of a person reading the page back.

  One repeatable flag with a small grammar, `<op> <selector> => <expected>`:

  - `text` — first match's trimmed text equals the expected string
  - `contains` — first match's text includes the expected substring
  - `matches` — first match's text matches the expected regex
  - `count` — number of matches vs a number or a `>=` / `<=` / `>` / `<` comparator
  - `exists` / `absent` — at least one / zero matches (no `=> expected`)

  For example `--assert 'text h1 => Welcome'`, `--assert 'count .card => >=3'`, `--assert 'absent .error'`. Results land under `asserts` in the JSON envelope (each carries the observed `actual`); `--assert-fail` exits 2 on any failure. A malformed spec (bad regex, bad count expression, invalid selector) reports an `error` and fails rather than throwing.

  This is the portable half of a value-assertion capability — an embedding host can layer domain assertions (funnel cart totals, warehouse reconciliation) on top of the same primitive. New exports: `parseAssertSpec`, `buildAssertCheck`, the `AssertOp` / `AssertSpec` / `AssertResult` types, and `Browser.checkAsserts()`.

- d81e92b: Add `browse --check-critique`: a vision-model page critic with tiling.

  Heuristic checks only catch what we can enumerate. The reason a human still eyeballs a page is the long tail — the thing that looks off without tripping a named rule. `--check-critique` hands the rendered page to a vision model and asks for that judgement, structured.

  Two design choices keep it useful and portable:

  - **Tiling.** A tall page screenshotted whole and downscaled to a model's input budget loses the detail the critique depends on. The page is cut into overlapping vertical bands (`--check-critique-band` / `--check-critique-overlap`), or one tile per element when a selector is given (`--check-critique <selector>`), each captured at full resolution and judged on its own. Findings carry their tile and document scroll offset for locality, and `--check-critique-max-tiles` bounds cost.
  - **Injection.** harnery ships no model client and no API key. The host wires a `critiqueProvider` into `HarneryProgramContext` (the same pattern as `extraHeaders`); given one tile plus the rubric it returns that tile's findings. Without a provider the check reports `skipped`, never a false pass, so the portable tiling/prompt/orchestration stays here and the model call stays in the host.

  Findings land under `critique` in the JSON envelope; `--check-critique-fail` exits 2 on any high-severity finding. A provider throw becomes a high-severity error finding for that tile rather than aborting the run. `--check-critique-rubric` overrides the default rubric.

  New exports: `bandRects`, `normalizeFindings`, `runCritique`, `DEFAULT_CRITIQUE_RUBRIC`, and the `CritiqueTile` / `CritiqueFinding` / `CritiqueResult` / `CritiqueProvider` types, plus `Browser.pageMetrics()`, `Browser.screenshotClipBase64()`, and `Browser.elementTiles()`.

- d81e92b: Add `browse --check-crowd`: flag adjacent card panels that touch.

  A page full of callouts stacked flush against each other had no gate to catch it. `--check-overlap` needs a real 2D intersection, and `--check-gap` flags _uneven_ spacing, so a uniformly-flush stack of cards passes both. Nothing measured "these two distinct panels have no breathing room between them," the single most common standalone-page layout bug.

  `--check-crowd <selector>` fills that hole. It walks the whole subtree under the selector, finds card-like panels (a full border box, a modest corner radius, or a box-shadow), and flags any adjacent same-parent pair separated by less than `--check-crowd-min` CSS px (default 6; negative separation always flags). One `--check-crowd .wrap` catches nested cases like callouts inside an accordion body.

  The panel test is deliberately narrow so it does not fire on things that are flush by design. Table cells, list and definition rows, and divided segments (a background-only cell in a `gap:1px` strip) carry no card boundary of their own and are skipped. Pills, chips, and badges (corner radius at least half their shorter side) are inline controls, not layout cards, and are skipped too.

  Results land in the JSON envelope under `crowd` (per pair: the two panels, the edge `separationPx`, the `axis`, and the shared `parentLabel`), annotate the screenshot with a teal seam along the touching edge, and gate the exit code with `--check-crowd-fail`.

- d81e92b: Add four content checks to `browse`: placeholder, image, truncation, contrast.

  The layout checks cover rendered geometry, but a page can be geometrically perfect and still ship a bug a human catches at a glance: a leaked template token, a broken image, a clipped label, unreadable text. These four checks close that gap so an agent can verify its own output without a person eyeballing a screenshot. Each runs in one page evaluation, lands in the JSON envelope, annotates the screenshot, and gates the exit code with its `-fail` flag.

  - `--check-placeholder [selector]` flags unrendered tells in the visible text: `{{x}}` and JS template tokens, `[object Object]`, `Invalid Date`, `NaN`, or an element whose whole text is literally "undefined" or "null". Bare "undefined"/"null" only flag when they are an element's entire text, so the word in ordinary prose does not trip it.
  - `--check-images [selector]` audits `<img>` for a failed load (naturalWidth 0), a still-loading image, or a stretched one (rendered aspect ratio far from the intrinsic ratio, with an object-fit that does not correct it). `--check-images-tolerance` sets the aspect deviation (default 0.1).
  - `--check-truncation [selector]` flags text actively cut off by an ellipsis or a `-webkit-line-clamp` — the author asked to truncate and the content overflows. It stays quiet on plain `overflow: hidden` clips, which are usually intentional. `--check-truncation-tolerance` sets the overflow slack in px (default 2).
  - `--check-contrast [selector]` flags rendered text below the WCAG AA ratio (4.5:1 normal, 3:1 large) against its effective background, resolved by walking ancestors to the first opaque color. Text over an image or gradient is reported as `unknown`, not failed. It runs at whatever theme the page is in, so toggle the theme with `--batch` to cover light and dark.

  Each check takes an optional selector (default: the whole body), adds `--check-<name>-fail` and `--no-check-<name>-annotate`, and reports per-hit rects, labels, and snippets.

- d81e92b: Delete the command wrapper.

  `harn session "<intent>" -- <cmd>` ran one shell command, forwarded its output, and emitted `command.start` / `command.output` / `command.end`. It is gone.

  Two things made it removable. Bare commands have been captured canonically for months: the PostToolUse tap emits `tool.pre_use` / `tool.post_use` carrying the same declared intent, so wrapping was already documented as optional for its main use case. And nothing reads `command.output` programmatically — the four references in the tree are the schema union member, two display-side name mappings, and the emitter itself. No logic branches on it.

  What made it worth removing rather than leaving alone is that the slot could not be named. Blind naming panels rejected two different candidates for two different reasons: one collided with the command that runs a bounded execution, the other was unreadable to two thirds of first-time readers and drew the strongest confusable pair in the whole command set against the checkpoint command. A name that fails twice against two different neighbours is usually reporting a scope problem rather than a vocabulary problem.

  The residual loss is real but narrow: long-running commands no longer stream per-line into the live viewer. Everything a run did is still on the ledger, one event at each end instead of one per line.

  The retired no-op subcommands (`tail`, `clear`, `path`, `trim`) go with it. `trim` existed so an older SessionStart hook would not error; no shipped hook calls it now.

- d81e92b: Distinguish planner no-proposal replan exhaustion from reviewer rejection.

  A durable goal can spend its replan budget two ways that used to look identical
  once the budget ran out: a planner run that produced no proposal at all, and a
  proposal that independent review then rejected across its bounded rounds. Both
  left the goal quiescent with an undifferentiated exhaustion reason, so an
  operator could not tell a planner that never proposed anything apart from
  review-round exhaustion.

  Governor projection now attributes each consumed replan through the existing
  plan seams — a review receipt is present exactly when a proposal was produced
  and reviewed, so its presence separates the two causes with no new record field
  or planner mechanism. When any replan was a planner no-proposal outcome, the
  projection carries a `replan_consumption` breakdown, the exhaustion reason names
  the planner explicitly instead of reading as review-round exhaustion, and
  `harn governor list` / `harn governor show` surface the distinction.

  Budget accounting, cumulative counters, and append-only record authority are
  unchanged. Records written before this change stay meaningful — a goal with no
  planner no-proposal history projects and displays exactly as before, and the
  new field is simply absent.

- d81e92b: Rename the `./core/supervisor` export subpaths to `./core/governor`.

  Renaming the supervisor to the governor moved `src/core/supervisor/` to
  `src/core/governor/` and renamed every symbol in it, but three export subpaths kept
  the old name and the old path: `./core/supervisor`, `./core/supervisor/state`, and
  `./core/supervisor/plans`. All three resolved to files that no longer exist, so on a
  fresh build any import of `harnery/core/supervisor` failed outright, and the
  `Supervisor*` symbols those subpaths advertised were already gone.

  They are now `./core/governor`, `./core/governor/state`, and
  `./core/governor/plans`, pointing at the governor module and exporting `Governor*`.
  A consumer importing the old subpath updates the specifier and the symbol names
  together; nothing that worked before stops working, because the old subpath could
  not resolve.

  A `tsc` rebuild does not delete output for a source file that moved, so the stale
  `dist/core/supervisor/` left behind by the rename kept satisfying the built path on
  the machine that made it. Two guards close that gap: a unit test asserts every
  export subpath's source target exists, and the published-package smoke test builds
  from clean and imports the renamed subpath on Node.

- d81e92b: Isolated workspace checkouts now allocate under `<writable-root>/.harnery-workspaces/`
  instead of the visible `harnery-workspaces/`, and the provider writes a
  `.gitignore` containing `*` into that parent on first allocation. The rule covers
  the ignore file itself, so the directory no longer appears in `git status` and
  consumers do not have to add an ignore rule by hand.

  The parent stays a sibling of `.harnery/` rather than moving inside it, because
  `harn deinit --purge-state` deletes `.harnery/` recursively and that directory can
  hold a preserved worktree with unintegrated work.

  Existing bindings keep the path they froze at allocation time. Reconciliation and
  retries follow the recorded parent, so a workspace created under the old name
  still reattaches, integrates, and cleans up.

- d81e92b: Add manifest-backed working artifact workspaces with agent-aware retention,
  safe cleanup previews, and a public embedding API.
- d81e92b: Rename the rest of the command surface so one word means one thing.

  Four changes land together because they are one vocabulary, and there are no aliases or deprecation windows: pre-1.0 is when a hard rename is free.

  **`harn harness` becomes `harn adapter`.** Blind naming panels could not read `harness` at all — every run called it guesswork, and more than one noted the word has to be defended against its own connotation before it can be understood. The panel's own favourite replacement was `provider`, and that was the plan of record until the collision was counted: `provider` already carries five unrelated meanings in this tree, two of which reach user-visible output. `adapter` carries exactly one. Every occurrence of it in the source was already this concept, so the command name now matches the word the implementation had picked for itself.

  **`harn workflow run <script>` becomes `harn run <script>`.** One bounded execution should not need two verbs to start. The run-scoped subcommands stay where they were, under `run`.

  **`harn context` splits.** Its continuity half becomes a top-level `harn checkpoint` with `status`, `create`, and `show`. Its orientation snapshot moves to `harn agents context`, unchanged and with every flag intact — it belongs under the noun for live sessions, which is what it reports on.

  **`harn agents council` becomes `harn council`, and `harn workflow approvals` becomes `harn approval`.** Both were buried where nobody found them. Deliberation and authorization are things a reader looks for by name at the top level, not features they stumble into three levels down.

  One implementation note worth recording, because it will look like a mistake to anyone reading the source. Executing a script is a hidden default subcommand of `run` rather than an action on `run` itself. Commander binds an option to the nearest command that declares it, and `run` shares several option names with its own subcommands, so a parent-level action silently swallowed the child's copy of `--policy` and `--json`.

- d81e92b: Refuse to freeze a specialist team that would run entirely on one subscription seat.

  Harnery does not auto-spread, and it never claimed to: a specialist with no `adapter` inherits the run's default. What was missing is that omitting the pin is silent. A team where nobody pins one reads as a multi-adapter team and behaves as a single-adapter team, and under `subscriptionOnly` that difference is a cliff rather than a curve — the concentration lands on one seat's session meter, so the seat hits its limit and every specialist stops at once instead of the team degrading.

  `governor create` now refuses that shape and says which adapters are sitting idle. The check is deliberately narrow, because a false refusal is worse than the miss it prevents: it needs more than one specialist, all of them resolving to a single adapter, subscription auth in force, and another adapter that is **attested reachable**.

  That last condition is the one that matters. Counting registered adapters would recommend spreading onto a seat that cannot start, which trades a loud failure for a quiet one — every child handed to it fails closed. Only `harn adapter attest` records that an adapter completed a real turn on this machine, so only an attestation is grounds for the advice.

  It fires at `create` because the intent freezes there with no amend path; discovering it at run time means recreating the goal. `--allow-single-adapter` says one seat is what you want.

- d81e92b: Reject an unusable evidence kind before a workflow spends anything

  `evidence()` is near the end of a workflow by construction, so a kind outside the accepted
  vocabulary threw at the finish line. A measured run lost roughly fifty minutes and three
  completed agents to `kind: "design"`: the work item went to blocked, the attempt was
  charged, and nothing in the proof could recover the result.

  The engine now reads the script before either import path and refuses any literal `kind` it
  will not accept, naming the offending value and its line. Comments, quoted code, and a
  `kind` property that is not an `evidence()` argument are all ignored, and a kind computed at
  runtime is left to the existing validation rather than guessed at.

- d81e92b: Let an operator finding reach work beneath a completed mission

  `harn work reopen --finding` on an item whose goal had already succeeded moved the item to
  `ready` and then went nowhere. The goal projection short-circuited to `succeeded` /
  `next_action: none` the moment a mission had an accepted completion, so the governor
  never dispatched the reopened item and no CLI output said why.

  A reopen under a succeeded mission now reopens the mission. A superseding `plan.reopened`
  event is appended beside the accepted `plan.completed`, which stays in the log unchanged,
  and the goal returns to ordinary dispatch with the reopened work ahead of any milestone
  reassessment. Reopening twice is idempotent, and a mission that never completed refuses.

- d81e92b: Separate what is waiting on a human from what merely wants their opinion.

  The docket mixes two things that read alike and behave nothing alike. Tier 0 and 1 already proceeded on a default, so a human looking at them is sampling for calibration and can skip any of it. Tier 2 stopped: work is parked until someone rules. Both sat in one undifferentiated queue, under a page that opens by saying review here is calibration and not approval — so the entries that genuinely need a person were filed behind a banner telling the reader nothing needs them.

  `decision list --waiting` returns only tier 2, unresolved, highest stakes first with longest-open breaking ties. The web docket leads with the same set as its own section, above the review feed, and it is what the page's attention alert now fires on, since review is a batch a human can defer and a blocked decision is not.

  Waiting cards also show how long they have been open. A filing date does not read as neglect; `open 19d 17h` does.

- d81e92b: Let a workflow stop because a human must rule, and tell that apart from failing.

  A script that concluded correctly — "this needs a person" — had no way to say so. Its only exit was `throw`, which means the opposite: the work failed, and a retry might do better. So a correct refusal and a botched attempt reached the engine as the same outcome, and everything downstream treated them the same way. A goal running with `retry_blocked` re-issued the item, the next agent reached the same correct conclusion, and the loop repeated until the attempt budget was gone. Nobody was told, because the thing it was waiting on was a person nobody had asked.

  `ctx.blocked()` names that outcome:

  ```js
  ctx.blocked({
    reason: "which subsystem owns the cart is unsettled",
    decision: "who-owns-the-cart-2026-08-01-beaf",
  });
  ```

  The run fails with class `decision`, a third member of the `environment` / `upstream` family from ADR 0046. Like those, it means the attempt was uninformative about the work, so it is uncharged and the item retries with a full budget once the ruling lands. Unlike a work failure, it is terminal: the work item goes to `blocked` with `next_action: "none"`, which is what puts it out of `retry_blocked`'s reach. That automation exists to clear failures without a human, and a correct refusal is not a failure.

  A planner can block the same way, and the goal stops rather than replanning a question the planner already answered.

  The point of the class is that a human finds out. A goal holding blocked work says what it is waiting on and names the decision, instead of reporting a count of items "needing intervention" — a phrasing that reads like a queue an agent will get to. `GovernorProjection.decision_blocked_work` carries the work/decision pairs, and `WorkProjection.blocked_on_decision` marks the item, so a dashboard or digest never has to parse reason prose to find what is parked on a person.

  Passing the docket id is what turns "something needs a human" into a question someone can answer. Blocking without one still stops the item; the operator just has to go find the question themselves.

- d81e92b: Tell agents that the orchestration commands exist.

  The block harnery splices into `AGENTS.md` is the only thing every agent in a consuming project is guaranteed to read. It described identity, peers, intent, the journal journal, artifacts, the decision docket, and councils. It never mentioned `workflow`, `work`, or `governor`.

  The effect was not subtle. Ask an agent in a harnery project to put a team together and build something, and it reaches for whatever multi-agent primitive its own adapter happens to hand it, because as far as its onboarding is concerned harnery does not have one. The three commands that exist for exactly that job stayed invisible, and no amount of README or docs-site coverage reaches an agent that never reads them.

  The block now carries a short section naming all three and, more usefully, saying when each applies: `workflow run` for one bounded pass, `work` when the objective has to outlive the attempt, `governor` when a human would otherwise babysit the loop. It also points at `workflow approvals list`, because a run that parks for authorization looks identical to a stuck one until you know to check.

  Placement is deliberate. The section sits second, directly after identity and peers, rather than at the end of the list. Being last is close enough to absent for something a reader is skimming, and absence is the defect being fixed.

  The opening line changes with it: the block previously framed itself entirely as staying out of other agents' way, which is an accurate description of a coordination layer and an incomplete description of this one.

- d81e92b: The scratchpad is now the journal, and the run record is now the transcript.

  `harn scratch` becomes `harn journal`. The command's own help had been calling it a journal for as long as it has existed, because that is what it is: dated entries an agent writes about its own work, in categories like note, plan, decision, and blocker. `scratch` promised something disposable and the feature is the opposite — it is the one thing that survives context compaction, and peers read it on purpose. The state directory moves from `.harnery/scratch/` to `.harnery/journal/`, the `./core/scratch` export subpath becomes `./core/journal`, and the dashboard panel follows.

  Taking that word meant giving up another use of it. A workflow run wrote its append-only record to `journal.jsonl`, sha256-hashed into the run proof, and one word covering both a hand-written notebook and a machine-written integrity record is exactly the collision this rename set out to remove. The run record becomes `transcript.jsonl`, which is the better name on its own merits: its parent directory was already called the transcript directory, and a transcript is precisely the record of what an execution said and did.

  Two breaking shapes for anyone reading state directly. Runtime state under `.harnery/` is untracked, so an existing checkout renames `.harnery/scratch/` by hand or starts fresh. And the run proof's integrity block now reports `transcript` where it reported `journal`, with the file at `transcript.jsonl`; a stored proof from an earlier version will not match a re-derivation.

- d81e92b: Rename the supervisor to the governor.

  `harn supervisor` becomes `harn governor`. No alias, no deprecation window — the repo is pre-1.0 and a hard rename is cheaper now than a vocabulary split later.

  The old name asked readers to hold a hierarchy in their heads. A supervisor supervises somebody, so the first question it raises is who reports to whom, and the answer is nobody: the command drives a graph of durable work toward a goal and decides how much it may settle before a human is needed. That is authority over a process, not management of people. Blind naming panels read `supervisor` as a manager of agents in every run; they read `governor` as the thing that bounds how far something runs on its own, which is what it does.

  The code had already reached for the word without anyone deciding to. The subsystem talks about governance events, governed work, and what governs what. The command name now matches the vocabulary the implementation had picked for itself.

  Everything moves with it: `SupervisorRecord` and its family become `Governor*`, the `.harnery/supervisors/` and `.harnery/supervisor-service/` state directories become `.harnery/governors/` and `.harnery/governor-service/`, the dashboard route becomes `/governors`, and the docs page moves. Runtime state under `.harnery/` is untracked, so an existing checkout needs its two directories renamed by hand or simply left behind.

  Decision records 0025 and 0026 keep their titles. They are historical, and "supervision" is still an accurate English description of what a governor does to a goal.

- d81e92b: Add `harn tunnel reload` so an allowlist change no longer costs you the tunnel URL.

  Each gate reads the Cloudflare IP allowlist once, from its environment, when it starts. Editing the config therefore did nothing to a tunnel already running, and the only remedy on offer was a full `down`/`up`. That is a bad trade: a quick tunnel's hostname is minted by `cloudflared` at startup, so restarting to admit one new IP hands back a different `*.trycloudflare.com` address and breaks every link already shared. The fix for "I cannot reach this link" destroyed the link.

  `reload` restarts the gate in place and leaves the provider process running. `cloudflared` only ever forwards to the gate's local port, so the hostname survives and the edge reconnects on its own:

  ```bash
  harn tunnel allow add 1.2.3.4
  harn tunnel reload --all
  ```

  Three details are deliberate. `--all` targets live instances only, counting and skipping stale state files rather than failing on them, because a long-running machine accumulates those and the common path after `allow add` should exit clean. Reloading a single stale instance refuses instead of proceeding, since a dead provider means the URL is already gone and no gate restart can bring it back. And the refusal is checked before anything is killed, so it cannot leave an instance with a broken URL _and_ a stopped proxy, nor reap a live gate that happens to have inherited a stale instance's recorded port.

  `allow add` and `allow rm` now point at `reload` and name only the tunnels that are actually running, instead of listing every state file ever written.

### Patch Changes

- d81e92b: The pid-map now anchors on the adapter process, not on whatever shell happened
  to run the hook.

  Anchor selection recognised a adapter by the name of its binary, and one Claude
  Code build installs its CLI under a version-numbered filename, so the ancestor
  walk matched nothing. Callers then fell back to the hook's own parent shell,
  which exits within seconds of being recorded. Every row for such a session was
  dead almost immediately, the identity walk found nothing, and sessions resolved
  as unattributed. It also meant a steady drip of dead rows, one per hook shell.

  Two ways in. A adapter that exports its own pid is believed outright, which
  Claude Code does. Failing that, the ancestor walk gets a second pass over
  executable paths, matching whole path segments so an install directory
  identifies a binary whose own name does not. The existing name match still runs
  first, so this only ever adds matches.

  Observed on the environment that prompted it: three live, correctly attributed
  rows where there had previously been none, one per agent session.

- d81e92b: Teach `browse --check-crowd` to treat wrappers of panels as peers.

  A card grid or flow of cards wrapped in a borderless container sitting flush
  against the next card used to pass crowd: only leaf panels counted, so the
  wrapper was invisible and the seam went unmeasured. Crowd peers are now leaf
  panels **or** in-flow siblings that contain at least one panel. Separation uses
  the nearest face panels inside each peer (not the wrapper boxes), so a tall
  section with a card near the top and prose below does not false-fail. Issues
  carry `beforeKind` / `afterKind` (`panel` | `composite`) so the JSON says when
  a composite peer was involved.

- d81e92b: Fix flaky Chromium launches under heavy concurrency.

  When many `Browser` instances opened at once — a full test suite, a fan-out of `browse` calls — the simultaneous `child_process.spawn`s exhausted the OS's stdio-pipe resources and Chromium launch died with an unhandled `ENOENT` that a per-call try/catch couldn't catch (it surfaced "between tests", not through the launch promise). `Browser.open()` now bounds concurrent launches with a module-level semaphore (default 3, override via `HARNERY_MAX_BROWSER_LAUNCHES`), gating only the brief spawn phase so N browsers still run concurrently, and retries the whole open sequence up to three times with teardown between attempts for genuinely transient connect failures. A 3×-back-to-back full-suite stress run that previously flaked now passes clean.

- d81e92b: Fix `browse --check-critique` tiling on pages taller than the viewport.

  The tiler captured each tile with Playwright's `clip`, which is viewport-relative — so any band or element below the fold threw "Clipped area is either empty or outside the resulting image", and critique only worked on pages that fit one screen. It now captures one full-page screenshot and crops every tile from that image in pixel space (`tilesFromFullPage`, exported), which is below-fold-safe and keeps each tile at full resolution. The crop uses a manual RGBA row copy rather than pngjs `bitblt`, which isn't available under every runtime. Verified end to end on a ~9000px page (previously errored; now tiles and critiques clean) with regression tests over a synthetic tall buffer.

- d81e92b: Declare each shared type once.

  Three types were declared more than once with byte-identical bodies, which is how two modules quietly drift into disagreeing about a shape they are supposed to share. The closed adapter-id union and the event `Source` union now live only in the hooks event schema, re-exported by the two event modules that kept their own copies. The rule verdict shape moves to `core/agents/rules/verdict.ts`, imported by both the claim-conflict and stop-hook rules. No shape changed, so nothing observable moves.

  The `Heartbeat` interface is deliberately left alone. Its two declarations look like duplicates but are not: the writer's view has optional fields the reader's view requires, so unifying them is a behaviour change rather than a cleanup.

- d81e92b: Make end-of-turn coordination checks observe-only on Codex. Harnery still records
  the turn and projects agent state, but it no longer uses a Stop continuation that
  can replace the completed user-facing answer with a status retry.
- d81e92b: Trim artifact slug edges with fixed-length patterns.

  `normalizeSlug` trimmed leading and trailing dashes with `/^-+|-+$/g`. Collapsing
  every non-alphanumeric run to a single `-` already runs first, so no input reaching
  that pattern can hold two adjacent dashes and the quantifier never had more than one
  character to match. The pattern was still polynomial when read on its own, which is
  how static analysis reports it and how it would behave if the collapse above it ever
  moved or changed. The edges are now trimmed with `/^-/` and `/-$/`, which cannot
  backtrack. Output is unchanged on every input.

- d81e92b: Pid-map rows now record which _run_ of a pid they were written for.

  A pid is a number the operating system hands back out. Measured on one
  development machine: `pid_max` of 99999 against roughly 100 new processes a
  second, so the whole space turns over about every quarter hour. Past that point
  a row can name a pid an unrelated process now holds, and everything that trusts
  the row inherits the mistake. `agents whoami` reports another agent's name and
  file list. A departed agent still reads as live, so a commit guard treats its
  claims as a live peer's and `identity assume` refuses to reclaim its name.

  Sweeping dead rows does not reach this. The sweep removes rows whose pid has
  exited; a recycled pid is alive, so the rows it removes are the harmless ones
  and the row it keeps is the wrong one.

  Each row now carries a start token alongside the instance and platform, and
  every place that believes a row checks it: the sweep, the liveness query, and
  both identity walks. The token is opaque and compared only for equality. Linux
  reads start ticks from `/proc` with no subprocess, BSD pays one `ps -o lstart=`,
  and a platform that will not say writes no token at all. Rows without one, which
  is every row on disk today, keep behaving exactly as they did.

  Also fixes platform parsing, which took everything after the first tab and so
  would have swallowed the new field.

- d81e92b: Harden the pid start token against three ways it could name the wrong process.

  The token that tells a pid-map row apart from a recycled pid had gaps on the paths that are hardest to notice, because each one produces a _false_ mismatch: a live row gets pruned, and the identity walk lands on the same wrong answer the token was added to prevent.

  The `ps` probe read a date formatted through the caller's timezone and locale, so a hook running under `LC_ALL=C` and a shell running under the user's settings described one live process two different ways. Both are now pinned, and a regression test checks it through subprocesses launched under different timezones, since assigning `process.env.TZ` never reaches a child and a test written that way passes either way.

  The Linux token counted ticks from boot, and pid-map rows live in the working tree and outlive reboots, so a stale row could match a fresh process that landed on the same pid at the same moment of a later boot. The count is now scoped to the boot it came from. Rows written before this recorded ticks alone and are still compared on what they recorded, so upgrading does not prune a working machine's live rows.

  The two probes could also mix: a procfs read that failed fell through to `ps` and answered in the other dialect. The probe is now chosen once per machine and never fallen back from.

  The `ps` path is the same code wherever `ps` exists, so `HARNERY_PID_PROBE` forces it and the tests exercise the whole pid-map lifecycle through it rather than leaving that branch to be discovered on somebody's laptop. A parity test holds `coord-client`'s inlined copy of the probe against the canonical one, so the two cannot drift apart in silence.

  One upgrade note for machines without procfs: rows already holding a `ps` token written in the local timezone read as mismatches once, since a shifted date cannot be told from a different one without parsing it. Those rows are pruned and rewritten on the next hook, costing one invocation that resolves identity through the session environment instead of the pid walk. Every failure path in the probe still ends in "unverifiable", which trusts a live pid exactly as it did before tokens existed, so no platform ends up worse off than it started.

- d81e92b: Point the injected instructions block at a council command that exists

  When a consumer excludes the `harn-council` skill, the generated AGENTS.md block
  fell back to telling agents to run `<bin> council --help`. There is no top-level
  `council` command; the surface is `<bin> agents council`, so that pointer sent
  every agent on such a project to a command that does not resolve. The fallback
  now names `<bin> agents council --help`. Consumers that ship the skill were
  unaffected, since they get the skill pointer instead of the fallback.

- d81e92b: Point the injected instructions block at the renamed commands.

  The block spliced into a consuming project's `AGENTS.md` still told agents to run `workflow run <script>` and `workflow approvals list`. Both moved in the same release that added those lines. They are now `run <script>` and `approval list`.

- d81e92b: Remind human-facing Codex sessions on every prompt to append the live agent
  status after the substantive answer. Stop enforcement remains observe-only, so a
  missed footer cannot trigger a status-only replacement response.
- d81e92b: Stop the pre-commit guard blocking a session against its own commit, which had
  made `HARNERY_AGENT_COORD_BYPASS=1` routine even though that flag also disables
  the genuine conflict check.

  The read-only git probes behind the self-attribution gates now run with git's
  repository-discovery environment scrubbed. A git hook exports `GIT_DIR` and
  `GIT_WORK_TREE`, children inherit them, and they outrank `cwd`, so every probe
  questioned the repository being committed rather than the one owning the path it
  asked about. Those probes also now run from the path's own directory, so a claim
  recorded monorepo-relative resolves against the repository that actually tracks
  it at any nesting depth, and a git-ignored path no longer counts against the
  holder, since an ignored path cannot enter anyone's commit.

  Also bounds the pid-map. Rows are written per hook shell, those shells exit
  immediately, and nothing pruned them, so the map only grew. Stale rows are not
  only clutter: pids get recycled, and an identity walk that lands on a reused pid
  resolves to a long-gone agent. Writes now sweep dead rows once the directory
  passes 200, liveness treats `EPERM` as alive instead of counting another user's
  process as gone, and the hook path calls the shared writer rather than its own
  copy, so the sweep reaches the only hot write path in the system.

- d81e92b: Tell every interactive adapter how to surface Harnery's suggested session name
  on its first prompt.

  The shared prompt hook now detects that no `set-task` call has occurred, asks
  the agent to declare its focus first, and tells it to reproduce the returned
  `suggested_session_name` in a fenced code block. The reminder uses the host
  CLI's configured binary name, fires once per session, and skips subagents and
  workflow children.

- d81e92b: Identity resolution now asks the adapter before it guesses from the process tree.

  Every supported adapter exports its session id into the environment of the
  subprocess it spawns for a tool call, and every heartbeat records the session id
  it was minted under. Matching the two names an agent outright. That check used to
  run only for Cursor, and only after the ppid walk had already failed, so on every
  other adapter a pid-map row outranked it.

  Rows name pids, and pids get recycled. Measured on one development machine:
  `pid_max` of 99999 against roughly 100 new processes a second, so the whole pid
  space turns over about every quarter hour. A row older than that can name a pid
  some unrelated process now holds, and the walk resolves to whoever wrote it. That
  is how `agents whoami` came to report another agent's name and file list.
  Sweeping dead rows does not address this: it removes rows whose pid has exited,
  and a recycled pid is alive.

  Only the order changed. Session-env resolution still requires a live heartbeat
  carrying that session id, so when it does not match, the walk runs exactly as
  before.

- d81e92b: Stamp `HARNERY_WORKFLOW_AGENT_ID` into workflow children, so a dashboard can tell
  which agent row a live child session belongs to rather than only which run.

  A child cannot be identified by its session id while it is working: the adapter
  mints that id and reports it back only in the result envelope, which is to say
  only once the work is over. Passing in the id the orchestrator already owns is
  what makes live per-agent attribution possible. The engine supplies it at
  dispatch, every spawn adapter forwards it, `session.start` carries it as
  `workflow_agent_id`, and the heartbeat projector puts it on the child's heartbeat
  beside `workflow_run_id`.

- d81e92b: `harn web up` and `harn web start` now pin a V8 old-space ceiling (2048 MB by default) instead of letting Next size it to roughly half of system RAM.

  On a large machine Next's own ceiling is one the dashboard never approaches, so V8 never feels enough pressure to run a major GC and a long-lived server settles at a multi-gigabyte working set of mostly collectable garbage. Tune with `--max-old-space <mb>` or `HARNERY_WEB_MAX_OLD_SPACE`; pass `0` to restore Next's sizing. A ceiling already present in `NODE_OPTIONS` is left untouched.

## 0.30.0

### Minor Changes

- 8de2116: Charge a durable-work attempt only when it produced information about the work
  (ADR 0046). A failure that never touched the work no longer spends the fixed
  `max_attempts` budget, and the two ways a run can be uninformative get opposite
  handling.

  An **environment** failure — the vendor binary was absent, so the run never
  started — stops the item immediately and names the missing precondition, instead
  of retrying an unchanged `PATH` until the budget runs out. It is detected
  structurally: `exec()` now surfaces the spawn errno (`ENOENT`), carried through
  `HarnessRawResult` to each adapter, so a genuine missing binary is distinguished
  from a shell that merely exits 127.

  An **upstream** failure — the vendor was reached and refused (5xx, 429, circuit
  open) — goes uncharged but stays retryable, bounded by a new, separate
  `max_uncharged_attempts` (default 3) so an outage that never ends cannot retry
  forever; at the bound the item reports it is blocked waiting on an outside
  service, distinct from blocked on the work.

  Anything not positively identified as environment or upstream is charged exactly
  as before, so a proof or attempt written before this change behaves unchanged.
  The projection gains `charged_attempts` alongside `attempts_used`: `max_attempts`
  now budgets charged attempts, while `attempts_used` still counts every attempt
  for history ordering and the next attempt number.

  The same rule governs the supervisor's replan budget, where most of the measured
  bleed occurred: a planner run that never touched the plan is classified from its
  proof and stamped on the `plan.failed` event, so an environment failure stops the
  goal and names the precondition instead of replanning an unchanged environment,
  and consecutive upstream failures go uncharged against `max_replans`, bounded by a
  small consecutive limit. The in-agent spawn-retry loop also stops immediately on
  an environment failure rather than re-spawning an absent binary.

## 0.29.0

### Minor Changes

- a76aedf: Let a durable-work attempt run in an isolated workspace. `harn work run` and
  `harn work retry` accept `--workspace-root`, matching `harn workflow run`, and
  build the local Git worktree provider from it.

  Before this, `--isolation worktree` was accepted and validated on `work run` but
  could never be honoured: the command never constructed a workspace provider, so
  every attempt fell back to shared. The fallback was recorded in the proof as
  requested versus effective isolation, but the human output said nothing, so an
  operator who asked for isolation on the durable-work surface got a shared run and
  no indication of it. That surface is the one a project is handed to, which is
  exactly where isolation matters.

  Both attempt entry points take the flag, so a retry after a blocked isolated run
  does not quietly drop back to shared. On resume the root is checked against the
  frozen binding rather than replacing it. `--workspace-root` without
  `--isolation worktree` is now refused instead of ignored, and a run that requested
  isolation but allocated none reports that on the success path rather than leaving
  it in the proof for nobody to read.

- 9d69ee4: Allocate isolated workspaces from linked worktrees and submodule checkouts, not
  just plain repositories. `inspectSourceRepository` refused any checkout whose
  `.git` was not a real directory, which rejected the four shapes whose `.git` is a
  `gitdir:` pointer file — a linked worktree, a submodule checkout, a worktree of a
  submodule, and the submodule this package is embedded as — even though `git
worktree add` supports all of them. The directory check was a shortcut for a
  property: that the provider can name every path git will write to, each inside the
  declared writable root, each covered by `allowed_paths`, and each provably the
  authority git itself uses. That property is now proven directly — resolve `.git`
  (directory or pointer file, symlink still refused), require it to equal `rev-parse
--git-dir`, and assert the git dir sits inside the common dir — so the containment
  and `allowed_paths` checks that were trivial in the plain layout become
  load-bearing in the others.

  Three coupled fixes follow: the repository lease keys on the Git common directory
  alone, so several checkouts sharing one admin area (a superproject and its
  worktrees; a submodule and a worktree of it) serialize their `worktree
add`/`prune`/shared-`config` writes instead of racing under different lease keys;
  `probe` now refuses a layout whose authority no declared writable root covers,
  naming the common directory rather than reporting supported and failing later at
  `allocate`; and integration apply re-authorizes the common directory against
  `allowed_paths`, since a submodule fast-forward moves a ref outside the checkout
  tree. See ADR 0045.

## 0.28.0

### Minor Changes

- f0ca84d: Add `browse --capture-evaluate <js>` for trio mode: evaluate JavaScript inside the
  exact viewport used for the screenshot, immediately before capture, and write the
  result alongside it as `captureEval`. Full-page capture now converges its
  evaluation viewport under explicit pass, dimension, and pixel limits, records the
  final document and PNG dimensions, reports nonconvergence rather than emitting
  mismatched evidence, and restores the original viewport on every exit path.
- 6331dcf: Stop an oversized workflow journal record from breaking work listing or the run
  that writes it.

  The writer and the reader disagreed on size, and nothing kept them in agreement:
  records were written up to 32 KiB while the reader refused anything over 16 KiB,
  so a single large agent result made `work list` fail for every work item at once.
  The engine also bypassed the bounded writer entirely with a raw append.

  Both sides now hold. `appendWorkflowJournalEvent` is the only writer, and instead
  of refusing an oversized record it drops the largest fields for a digest and byte
  count, names them under `omitted_fields`, and always writes. Refusing was not an
  option: `run.start` carries workflow metadata and frozen work context that
  Harnery's own validators permit to exceed the limit, so a valid run could fail on
  its opening line. On the read side, a journal that still cannot be parsed marks
  that attempt `journal_unreadable` and blocks it with the reason, leaving every
  other work item listable.

- b5308b4: Add operator findings at the durable-work review gate. `work reopen` now accepts
  `--finding <text>` (repeatable); each finding is recorded on the reopen event and
  carried into the next attempt's frozen context as `attempt.findings`, so the team
  can act on a correction the reviewer missed. Acceptance fails closed while a
  finding is open: `work accept` requires `--dispose <id>=fixed` or
  `--dispose <id>=deferred:<reason>` for each one, and the dispositions are recorded
  on the acceptance event. Existing attempt contexts without findings stay canonical.

### Patch Changes

- 71b4cca: Tell an operator _why_ an attempt's journal could not be read. `work show` now
  renders the recorded reason next to a `journal_unreadable` attempt instead of the
  bare status. The reason is whitespace-normalised and truncated for the human
  render so a long or multi-line error cannot break the one-line-per-attempt shape
  of the `attempts:` block; `--json` still carries the full value.
- bf5f313: Classify a workflow child killed for exceeding its timeout as failed, whatever it
  exits with. `exec()` now reports `timedOut` when it fired the kill, and every
  harness adapter checks that before any exit-code branch. Previously a vendor CLI
  that handled the signal cleanly exited 0 and wrote no result, which was
  indistinguishable from a successful empty reply: the run recorded `agent.end` with
  no error, passed an empty string downstream, and surfaced the failure as a schema
  error on whichever agent consumed it next.

## 0.27.0

### Minor Changes

- 771e87b: Add `harn workflow reclaim <run-id>`, which resolves a workspace stuck at `preserved_dirty`.

  Preserving a dirty worktree was already correct, and it was also permanent: cleanup re-attempted, found the tree still dirty, preserved again, and incremented a counter. The only exit was to leave Harnery and remove the directory by hand.

  Reclaim salvages the uncommitted work to a durable `harnery/salvage/<run-id>` branch, then hands off to the ordinary cleanup path to release the now-clean workspace. `--discard` throws the work away instead, and is never the default. Neither mode deletes anything itself, so cleanup remains the only path that removes a worktree.

  Salvage commits and then rewinds the checked-out branch, because cleanup deletes the workspace branch and pins its OID in a frozen intent. A workspace whose directory is already gone reports `already_gone` rather than incrementing attempts forever.

  `harn workflow workspace <run-id>` now lists the dirty paths alongside the count it already printed.

- 620fc0f: Add `filesystemPolicyProjection` as its own harness capability dimension, with a live probe that proves enforcement rather than flag acceptance.

  Sandbox projection was previously conflated with `policyMapping`, which is about ALLOW/DENY/ASK translation and is a different fact. Folding both into one claim would have made `supported` ambiguous, so projection now has its own dimension and `policyMapping` keeps its meaning.

  `harn harness attest --projection` attests the new dimension. A declared-but-unenforced sandbox is indistinguishable from an enforced one at the CLI boundary, so the probe gives a child a file to write and checks the filesystem. It runs a control turn under a permissive mode first: without it, a child that ignored the instruction would read as a working sandbox. An inconclusive control records nothing. The flag is opt-in because it costs two extra turns per capable harness.

  Offline, `harn harness bench` checks only whether the adapter renders the projection, and labels that with an `adapter` basis rather than an `attested` one.

- a3809e2: Add `EngineOpts.gitWrite`, a named grant for write access to a repository's Git administrative directory.

  A workflow run that needs its children to commit can now set `gitWrite: "shared-repository"`. The engine resolves the concrete paths from the workspace binding the provider verified, appends them to the projected filesystem policy, and records the grant in run proof. The default is `"none"`.

  The caller asks by name and never supplies the path. Caller-supplied `writableRoots` must still lie inside the workspace, so this grant is the only sanctioned way for a run to write outside it.

  Two measurements shaped the design and are recorded in ADR 0040: in a linked worktree both halves of the administrative directory live outside the workspace root, and a commit needs the shared half, so no scoped version of the grant exists.

- 7064efe: Project the host's filesystem policy into a harness's own vendor sandbox.

  `SpawnRequest` gains an optional `filesystemPolicy` carrying a mode
  (`read-only` or `workspace-write`) and an explicit set of writable roots. Each
  harness profile declares what it can represent, and an adapter that cannot
  represent a requested projection refuses before launch rather than silently
  falling back to the vendor default.

  This closes a gap where a child in a provider-owned Git worktree could edit
  files but not commit. The vendor excludes a repository's administrative
  directory from its writable set by policy rather than by path, so no repository
  topology avoids it; naming the directory as a writable root does. Verified end
  to end against the real CLI.

  The engine validates every requested writable root against the root the
  workspace provider validated, before the first child launches, and records the
  applied projection in run proof as `sandbox_projection`.

  Of the three built-in adapters, only `codex` can carry a projection today.
  `claude-code` and `cursor` declare it unrepresentable and refuse. Requests
  without a `filesystemPolicy` are unchanged, so shared-checkout runs behave
  exactly as before.

### Patch Changes

- 51f1607: Add copyable diagnostic pages for tunnel access and upstream failures.

## 0.26.0

### Minor Changes

- 830ae2a: Record the billing mode an attestation ran under, and stop truncating vendor
  failures from the wrong end.

  `harn harness attest` gains `--subscription-only`, matching
  `workflow run --subscription-only` and the repo default in `config.jsonc`. The
  mode is stored on the record and invalidates it when it differs, because a child
  that may fall back to an API key can succeed where one restricted to its stored
  login fails. Attestation records move to schema version 2; existing records are
  rejected and should be re-recorded.

  All three spawn adapters previously reported the FIRST 500 characters of a
  failed child's output. A vendor CLI prints its banner and resolved config first
  and the reason it failed last, so that reliably preserved the banner and
  discarded the cause: a child that died with "your workspace is out of credits"
  reported a cosmetic startup warning instead. Failure text is now tail-preserving
  and includes both streams, since which one carries the reason varies by vendor.

### Patch Changes

- 03929da: Correct the recorded vendor contracts for the `claude-code` and `cursor`
  profiles from live attestations.

  `claude-code` recorded the placeholder string `"current CLI contract"`, which is
  not a version, so its `contract` bench row could only ever report `unknown`. It
  now records the version its declaration was actually validated against.
  `cursor` recorded a version several releases behind the one it was validated on.

  `codex` recorded a prerelease it was not running either, and is corrected to
  `codex-cli 0.144.5`.

  All three are now written from an attestation rather than by hand, and all three
  `contract` rows reconcile.

## 0.25.0

### Minor Changes

- 23d2f77: Bench results now state the basis they were established on, and the bench
  checks the installed vendor contract.

  Every `BenchResult` carries a `basis` of `adapter` (checked against Harnery's
  own planner, normalizer, or fixture), `attested` (checked against the installed
  vendor CLI), or `declared` (not checked). The report gains a `basisSummary`
  rollup. Previously a clean bench read as "no disagreement found" when the
  accurate reading was usually "no vendor behavior was observed".

  A new `contract` dimension compares the vendor CLI version a profile's
  declaration was validated against with the version the installed binary
  reports, and raises `drift` when they differ. The `verified` field on
  `HarnessProfile` was inert before this change.

  `harn harness bench` keeps its surface, its exit-on-drift contract, and its
  behavior on hosts with no vendor CLI installed. The text report gains a BASIS
  column; the JSON report is extended, not reshaped.

- fa6f7ca: Add live harness attestation: record what an installed vendor CLI actually does.

  `harn harness attest --yes` runs one bounded turn per harness through the
  adapter's production spawner and records the result under
  `.harnery/harnesses/attestations/`. `harn harness attestations` lists the
  records without making a model call. `--yes` is required because the probe
  spends real vendor tokens.

  `harn harness bench` now reads those records. A current attestation supplies the
  observed value for the dimensions it covers and marks them `attested`, so a live
  observation that disagrees with the declaration becomes drift. Records are
  invalidated automatically by a vendor version change, a declaration edit, or a
  failed integrity digest, and stale records fall back to `adapter` basis.

  Workflow proof gains an optional `attestation` citation on each
  `HarnessEvidenceCoverage` entry. A missing attestation is not a new proof
  unknown, so an unattested host keeps its existing gate behavior.

  New exports from `harnery/core/harnesses`: `runHarnessAttestation`,
  `harnessProofInputs`, `probeBinaryVersion`, and the attestation store surface.

## 0.24.0

### Minor Changes

- 1cb5506: Add phased CLI commands for proof-gated workspace integration and conservative
  cleanup, with explicit policy, review, and mutation confirmation. When
  integration prepare parks on a host-policy ASK, expose the exact run, plan, and
  approval IDs as a handled park instead of a generic failure. After approval,
  point the operator back to the same integration prepare operation using the
  host's configured binary name.

### Patch Changes

- f8151a7: Allow non-interactive Cursor workflow children to run their checks and create
  commits after the host authorizes dispatch.
- 1b49db9: Clean up an unmodified recovery claim when another workspace lease contender replaces the observed owner first.

## 0.23.0

### Minor Changes

- 3f3db3d: Add the optional durable workspace-provider lifecycle and local Git worktree
  provider through `core/workflow`, including explicit CLI allocation, validated
  status readers, dashboard visibility, proof-gated integration, recovery, and
  cleanup.

### Patch Changes

- 3f3db3d: Preserve an explicitly configured Codex home when scrubbing parent-session variables from workflow children.

## 0.22.1

### Patch Changes

- d1d9add: Accept one unambiguous schema-gated JSON object or array after a harness-added leading sentence while continuing to reject trailing prose, multiple candidates, malformed values, and schema mismatches.

## 0.22.0

### Minor Changes

- 23dae82: Expose frozen attempt identity to work-linked workflows and give each explicit or supervisor-authorized retry a bounded synopsis of the preceding terminal evidence. Persist the same context in the private run manifest, journal, and proof while preserving all existing work and goal-wide attempt ceilings.

## 0.21.0

### Minor Changes

- f4e973f: Expose each durable work assignment to reusable workflow scripts as frozen typed context, with the exact value preserved in run manifests and proof packets.

## 0.20.0

### Minor Changes

- 88f44a8: Add durable operator-guided recovery for the latest supervisor plan in attention. Preserve the original request, proposal, review receipt, and attention event while an addressed, idempotent retry event authorizes one new planner attempt under the frozen graph and cumulative budgets.

## 0.19.1

### Patch Changes

- 93b1247: Retry malformed supervisor completion, attention, milestone, and reviewer receipt shapes inside the bounded schema-correction loop instead of consuming a full replan or moving a plan directly to attention. Keep the proposed-root key namespace explicit throughout review and revision so reviewers do not confuse it with the existing active work ID.

## 0.19.0

### Minor Changes

- 6087db7: Add rendered alignment, gap, clipping, target-size, and sibling-overlap checks to `browse`, with structured outcomes, screenshot annotations, and fail gates that run together in one browser state.
- 2964e43: Add independent, bounded milestone-plan review with deterministic revision, durable receipts, CLI and dashboard rendering, public read APIs, and supervisor recovery.

## 0.18.0

### Minor Changes

- e94966b: Add objective-first supervisor missions with reviewed initial plans, immutable milestone generations, boundary reassessment, and explicit mission-completion decisions.

## 0.17.0

### Minor Changes

- ad7a561: Add bounded dynamic replanning with frozen workflow templates, schema-gated planner proposals, explicit review by default, append-only graph generations, restartable plan approval, and goal-wide budgets that include superseded work.

## 0.16.0

### Minor Changes

- 65ec4ef: Add an optional background supervisor service with explicit goal enrollment, durable wake state, live heartbeat and status, graceful stop/restart, quiescence while goals await external change, and persisted exponential backoff for service-level errors.

## 0.15.0

### Minor Changes

- 0ca6445: Add a durable goal supervisor that freezes specialist profiles and bounded automation policy around a root durable-work dependency graph. The new `harn supervisor` CLI and `harnery/core/supervisor` export can run one scheduling tick or continue foreground cycles until accepted success, attention, no progress, or budget exhaustion, while workflow specialist instructions and defaults remain frozen across approval resume.

## 0.14.0

### Minor Changes

- ea47a1d: Add a durable work ledger and one-shot reconciler above workflow attempts. Work items preserve immutable objectives, dependencies, bounded attempt history, approval parking, proof-derived review, and explicit acceptance across process restarts. The new `harn work` CLI, `harnery/core/work` export, workflow backlinks, and dashboard views expose the same reconstructable local state without silently starting, retrying, or completing work.

## 0.13.0

### Minor Changes

- 54c3a95: Add a durable workflow approval inbox with idempotent decisions, honest parked runs, script-drift protection, same-run cached resume, CLI controls, journal receipts, and dashboard visibility.

## 0.12.2

### Patch Changes

- 939a90b: Prove that coordination and scratch filenames resolve directly beneath their trusted roots before any filesystem access.

## 0.12.1

### Patch Changes

- 6b4ca9c: Harden coordination file boundaries, email HTML conversion, browser selector evaluation, and scratch parsing; refresh vulnerable documentation and runtime dependencies.

## 0.12.0

### Minor Changes

- c02f54d: Add a host-enforced workflow policy seam with fail-closed dispatch and external-mutation decisions, cost and capability constraints, approval callbacks, CLI inspection, and proof-packet receipts.

## 0.11.0

### Minor Changes

- 03922e9: Add proof-bearing workflow runs with objectives, acceptance criteria, typed
  evidence receipts, terminal proof packets, a proof inspection command, and the
  public `harnery/core/workflow` API.

### Patch Changes

- 8edc237: Align the declared Node runtime with production dependencies, retain Node 20
  support, refresh patched email parsing dependencies, and smoke-test the public
  workflow export from the packed package.

## 0.10.0

### Minor Changes

- 33fbeb6: Session-name suggestion for the operator's harness tab title, folded into the focus declaration.

  `harn agents set-task`, on the **first** focus declaration of a session (detected by the absence of a prior `task_updated_at` stamp), now returns `first_of_session: true` and a `suggested_session_name` (`Agent <you> - <task>`) alongside its usual payload — one declaration feeds both the peer-visible task and the tab name. The agent reproduces the name in a fenced code block so the chat UI's Copy button hands the operator the exact string. Every later `set-task` returns `first_of_session: false` and a null name.

  `harn agents suggest-name` becomes the read-only secondary path: reprint the current session's name or re-suggest after a topic pivot. Its description arg is now optional — with no arg it derives the name from the current task. Prints the bare name (no box); `--json` for the structured form; `--session-id <id>` bypasses the ppid walk like `status`/`set-task`.

- ffad863: Browser diagnostics now record HTTP-level request failures: `FailedRequest` gains `status`, `kind` ("http" | "network"), and `document` fields, and the browser client captures responses with status >= 400 alongside the existing network-failure events. Previously a script or stylesheet answered with a 4xx/5xx was invisible to `failedRequests`-based gates (only never-completed requests were recorded). Consumers that count `failedRequests` may see new entries on pages with failing subresources — that is the defect being surfaced.
- 8a60121: New `harn claude-desktop` command: make Claude desktop-app sessions survive account switches.

  The Claude desktop app scopes its Claude Code session sidebar per signed-in account (plain JSON entry files under `<dataDir>/claude-code-sessions/<account-uuid>/<env-id>/`), so switching accounts — the usual move when one account hits its usage limit — hides every prior session even though the transcripts remain on disk. `harn claude-desktop accounts` / `sessions` enumerate the per-account indexes (auto-locating the data dir on macOS/Windows/Linux, including Windows-side discovery from inside WSL; labels the CLI's own account via `~/.claude.json`), and `harn claude-desktop mirror` copies entry files across account directories so each account's sidebar lists the union. Mirror is dry-run by default (`--yes` applies), idempotent (dedup by `cliSessionId`), skips archived entries unless `--include-archived`, selects with repeatable `--session <id-or-title>` / `--all`, and scopes direction with `--to` / `--from` uuid prefixes. Restart the desktop app to pick up mirrored entries.

- 80aa34c: Honor the `coord`, `backup`, and `sync` config sections from `config.jsonc`, and add a user-global config layer.

  Previously these sections were declared in the published JSON schema but the config reader never read them — freshness was env-only, `harn backup`/`harn sync` were env-and-separate-file only. Now:

  - **User-global layer**: `~/.config/harnery/config.jsonc` (honors `XDG_CONFIG_HOME`) is read as a base and merged **project-over-user**, field by field. The `binName` pin that `harn init` guards stays project-file-only.
  - **`coord.freshness_seconds`** drives the heartbeat sweep window and the `agents` freshness cutoff (env `HARNERY_AGENT_COORD_FRESHNESS`, alias `HARNERY_AGENT_FRESHNESS`, still override). This also unifies three previously-divergent reads (a hardcoded `600`, `AGENT_FRESHNESS`, and `AGENT_COORD_FRESHNESS`) onto one accessor.
  - **`backup.{repo,password_file,keep_daily,keep_weekly,keep_monthly}`** set the restic defaults (env + `--keep-*` flags still override).
  - **`sync.{remote,prefix}`** set the rclone defaults (env still wins; `~/.config/harnery/sync.json` remains a lower-precedence fallback).

  Schema alignment: removed keys that described non-features (`coord.name_pool`, `backup.schedule`, `sync.enabled`, `sync.drive_folder`) and added the ones the code actually honors. A config that set one of the removed keys (all previously no-ops) now fails `$schema` validation.

- 01b6bc9: Add context telemetry, durable pre-compaction capsules, post-compaction recovery injection, canonical continuity events, and `harn context status|checkpoint|show`.
- 15c6b34: Cross-machine session presence (ADR 0016), phase 1: the git-refs transport. Each machine publishes its live sessions (names, tasks, files held) as a parentless commit force-pushed to `refs/harnery/presence/<machine>` on origin, and fetches peers' refs on a throttled hook cadence — zero configuration, repo access is the only credential. Remote sessions render in `agents list` (relation=remote rows with a `machine` field), the `agents status` peers line (`Name @machine`), and the SessionStart/prompt peer tables, advisory-only. New subcommands: `presence publish|fetch|peers`. Opt out via `.harnery/config.jsonc` `{"presence":{"enabled":false}}` or `HARNERY_PRESENCE=0`; everything is fail-silent (no origin / no network / refused refs → no remote peers, never a broken hook).
- db22895: Add `harn agents identity assume <name-or-id>` for durable role continuity across harness sessions. The command reuses or mints a persona UUID, refuses a live local or known remote namesake, appends an auditable latest-wins binding to `.name-history`, emits `identity.assumed`, and synchronously reprojects the heartbeat. Heartbeat healing, event replay, `agents trace`, and the web identity cache now preserve the assumed role; `.identity-index.json` remains derived and is never edited by the command.

  The injected coordination instructions now teach replacement sessions to use this command instead of editing state files. Re-run `harn init` in an existing project to refresh that managed block.

- 2aca874: Presence relay client transport (ADR 0016 phase 2c) + `harn relay serve` self-host. With `.harnery/config.jsonc` `{"presence":{"relay":"wss://…"}}` set, hooks lazy-start a per-machine daemon (`harn presence relay-daemon`) that holds the relay WebSocket: publishes the encrypted presence blob on every heartbeat change (fs.watch, 60s keepalive), caches received peer blobs at `.harnery/presence/remote/`, auto-reconnects with jittered backoff, and exits when the machine goes idle. `readRemoteMachines` (and every render surface on it) now merges both transports — git refs and relay cache — freshest per machine. `harn relay serve` runs the same wire protocol as the Cloudflare worker for self-hosters (Bun-only). Relay unreachable → silent degradation to the git-refs floor.
- 028d3df: Presence relay, phase 2 groundwork (ADR 0016): the shared relay wire protocol (`src/core/presence/relay-protocol.ts` — HKDF capability-room derivation from repo identity, AES-GCM E2E payload encryption, opaque HMAC sender ids, frame parsing/caps) and the Cloudflare Durable Objects relay host (`relay/worker/` — one DO per room, WebSocket Hibernation API, warm-join cache in DO storage, per-socket rate limits; deployable to any Cloudflare account with `wrangler deploy`, free-plan compatible). The reference public deployment runs at relay.harnery.com. Client transport (hooks → relay) ships next.
- 2b73aeb: Add a registered Claude/Codex/Cursor capability catalog, an offline drift-detecting conformance bench, and workflow effort mapping for Claude and Codex.

### Patch Changes

- 0507da7: Fix: `agents set-task` / `release-claim` / `stamp-status-call` / `heal` failed with "no heartbeat at .harnery/active/<id>.json" when the shell's cwd sat inside a nested directory carrying its own `.harnery/` (e.g. an embedded harnery checkout). The parent command resolves the coord root git-superproject-aware, but the spawned `agent-coord` helper re-resolved by walking up from the drifted cwd and hit the nested root. Every agent-coord spawn now pins the caller-resolved root via `HARNERY_COORD_ROOT_OVERRIDE` (the same contract the hooks side already used), and the no-heartbeat error names the fully-resolved path so a wrong root is instantly visible.
- f2cb5c1: Configurable Chromium launch flags for `browse`, plus a WSLg headed default. New `--browser-arg <flag>` (repeatable) and `HARNERY_BROWSER_ARGS` (whitespace-separated) pass arbitrary Chromium launch flags for environment-specific workarounds; `BrowserOptions` gains a `launchArgs?: string[]` passthrough, and `harnery/lib/browser` exports `isWSL()` + `wslHeadedLaunchArgs()` for embedding hosts that launch their own headed browsers. Under WSL, headed launches auto-add `--disable-gpu` (opt out with `HARNERY_BROWSER_NO_WSL_DEFAULTS=1`) to mitigate the common WSLg GPU-compositing blank-window mode — note that a blank headed window can ALSO mean WSLg's shared-memory pixel channel is dead (`rdp_allocate_shared_memory … Input/output error` in `/mnt/wslg/weston.log`), which no flag fixes; that needs `wsl --shutdown`. The browse docs cover distinguishing the two.
- 666af42: Fix: canonical emits silently vanished when the shell's cwd sat inside a nested directory carrying its own `.harnery/` (e.g. an embedded harnery checkout). `emitCanonical` resolved its root by walking up from cwd, hit the nested root, and built a `<root>/harnery/bin/agent-coord` path that doesn't exist — so `agents status` / `set-task` / scratch / presence / decision events were dropped without a trace, and the Stop-hook's rule 1/3 (`state.status_checked` in-turn) blocked turns that had performed the ritual. Root resolution is now git-superproject-aware (`monorepoRoot()`, with the cwd walk kept as a non-git fallback), the spawn pins `cwd` + `HARNERY_COORD_ROOT_OVERRIDE` to the resolved root (same contract as the coordHelperOpts root-pin fix), and a failed emit now warns on stderr instead of dying silently. `sessionEventsPath()` and `readLastIntent()` ride the same resolver, so middleware command events and intent stamps stop mis-anchoring to nested roots too.
- 5eee932: `eml --headers` now renders the source message's full headers. The flag was registered and documented but its value was never read (a silent no-op); it now emits a "Source headers" block from the parsed `.eml`. (A Gmail thread export is a single `.eml`, so there is one real header set — the prior "per message" wording was corrected.)
- 9095f15: Make `agents identity assume` reclaim abandoned local namesakes whose harness process is dead (or missing from pid-map), instead of refusing for the full freshness window. Still refuses when another live process or cached remote presence holds the name.

  Also skip Cursor sessionStart bootstrap in `ensureCursorSession` when `HARNERY_AGENT_COORD_OWNER` is already set, so whoami/assume fixtures under Cursor cannot wipe an assumed persona `agent_id`.

- 32bdbeb: docs-lint: allow LICENSE.md filenames (GitHub-recognized OSS file; also appears in vendored upstream trees where renaming damages provenance)
- 9cc3617: Documentation completeness for presence/relay: README feature bullet, coord-layer concepts section, config-schema reference (`presence` key), and the shipped `schemas/config.schema.json` now declares `tools`, `workflow`, `skills`, and `presence` (it uses `additionalProperties: false`, so editors were flagging valid configs carrying those keys).
- 4e77a68: The injected AGENTS.md coordination block now renders the scratch-journal category list from the canonical `SCRATCH_CATEGORIES` enum instead of a hardcoded prose list, which had silently drifted (it listed 5 of the 7 categories, omitting `question` and `done`). A test now locks the block to the full enum so it can't regress. Re-run `harn init` to pick up the corrected block (its version hash changes).
- 32b42e0: Fix the published JSON config schema (`schemas/config.schema.json`): `web.port` declared its default as `7777`, but `harn web up` actually defaults to `9000`. Editors reading the `$schema` were suggesting the wrong port.

## 0.9.0

### Minor Changes

- 8a13894: grep: NUL filename framing, materialized context, exact truncation, and file-level composition.

  New flags: `--and <pattern>` / `--without <pattern>` (file-level boolean composition, repeatable), `-A`/`-B` (per-side context overriding `-C`), `-q/--quiet` (exit 0/1 status, no output), and multi-value `--lang` (`--lang ts,tsx` or repeated). JSON envelope additions (additive): rows carry `kind: "match" | "context"`; the top level gains always-present `and_patterns`/`without_patterns` arrays.

  Corrections: `-C` context rows previously parsed as fake matches (garbled output, inflated `total_matches`/`total_files`, context consuming `--limit`) — context is now materialized from file reads after selection, with correct kinds, merged windows, and free context rows. Filenames are NUL-framed (`--null` on both engines), so colon/dash/space-bearing paths parse correctly. `truncated` is now exact: a search with exactly N results under `--limit N` no longer reports true. Invalid numeric flag values and meaningless flag combinations (context with `-l`/`-c`/`--files`/`-q`, composition with `--files`, quiet with `--json`/`-l`/`-c`/`--limit`) fail loudly before an engine spawns.

- 8967d2f: Hooks now survive the session shell `cd`-ing away from the project root.

  Harnesses spawn hook processes with the session shell's current working
  directory, which follows `cd` into subdirectories, submodules, or off-repo
  scratch dirs. Two failure modes stemmed from that:

  1. **Silent spawn failure.** `harn init` wired hook commands with a
     project-root-relative agent-hook path (`bash harnery/bin/agent-hook …`),
     so once the shell left the root the hook binary wasn't found and every
     hook died silently — no events, no image capture, no claim guards, until
     the shell happened to `cd` back. Claude Code commands are now anchored on
     the harness-provided project dir
     (`bash "${CLAUDE_PROJECT_DIR:-.}"/…/agent-hook …`); re-running `harn init`
     upgrades previously-wired stale commands in place (new `upgraded` counter).
  2. **Wrong coord root.** When the hook did spawn, `findCoordRoot` walked up
     from the drifted cwd and could land on a nested `.harnery/` (a submodule
     initialized with `harn init`) or none at all. The hooks-side resolver now
     prefers the harness project dir (`CLAUDE_PROJECT_DIR`) over the cwd walk;
     `HARNERY_COORD_ROOT_OVERRIDE` still wins over both. Child `agent-coord`
     spawns from the hook layer are pinned to the resolved root via
     `HARNERY_COORD_ROOT_OVERRIDE` so they can't re-resolve differently.

- 566ca6e: New `harn workflow run <script>`: bounded, schema-gated, conditionally-routed multi-subagent workflows. Scripts are plain JS (`export default async ({agent, parallel, stage, log}) => …`); subagents spawn as headless harness-CLI subprocesses and are coordination-registered — hooks stay on, with a new `stop-hook.workflow_child` exemption (`HARNERY_WORKFLOW_CHILD=1`) so headless children skip the human-facing end-of-turn ritual without losing heartbeat/event capture. Three spawn adapters, all live-verified end-to-end (codex against codex-cli 0.144.5; cursor against cursor-agent 2026.07.16, which requires the `--trust` flag headless), selectable via `--harness` or per-agent `opts.harness`. `--resume-from <run-id>` replays completed agent results from a prior run's journal (same call identity → cached, $0). The engine surfaces per-child context overhead up front (`contextTokensPerChildEstimate` + a run-start log line), and the web dashboard gains a journal-driven `/workflows` list + per-run stages→agents detail view. Runs journal to `.harnery/workflows/<run-id>/journal.jsonl`. Billing safeguards: children ride the logged-in (subscription) harness auth by default; a per-harness billing probe on first spawn refuses the silent-override state (an exported API key shadowing a stored login) unless `--allow-api-billing`, and `--subscription-only` (or the `workflow.subscriptionOnly` config pin / `HARNERY_WORKFLOW_SUBSCRIPTION_ONLY` env) scrubs every API-key var from child envs and fails loud on a provably-absent login. Fix: `CURSOR_API_KEY` is carved out of the `CURSOR*` session scrub (it's a credential; key-only cursor hosts previously lost it). `harn init` now pins `workflow.subscriptionOnly: true` into `.harnery/config.jsonc` for any project without a committed `workflow` key, so new setups are subscription-only out of the box (comment-preserving, idempotent, never touches a deliberate `workflow` config). `harn doctor` gains `workflow:claude-code|codex|cursor` checks (installed? authenticated? billing mode?), and a missing harness CLI now fails with the vendor's install one-liner + login command instead of a bare not-found. Design record: decision 0015.

### Patch Changes

- 5b05083: Claims actually release on commit now. The post-commit prune chain was broken
  in three compounding ways, so agents appeared to hold files long after
  shipping them:

  1. `groupUnclaim` (the post-commit / post-checkout prune) compared paths with
     an exact-string filter, but `files_touched` holds a mix of canonical
     repo-relative entries (written by the claim guard) and absolute paths
     (projected from raw Edit/Write tool_input) — the mixed-form case silently
     no-op'd. It now normalizes both sides, releases every form of the path in
     one pass, and reports which heartbeats actually dropped it.
  2. The prune was file-only: no `claim.release` event was emitted, so even a
     successful prune resurrected on the next projector replay.
     `agent-coord post-commit` / `post-checkout` now emit the durable event per
     actual removal (reasons `commit` / `checkout`), and the conflict-time
     stale-claim self-heal (`pruneClaimFromPeer`) got the same normalization +
     event treatment.
  3. The heartbeat projector stored the raw absolute tool_input path, so every
     guarded edit double-counted as two claims (relative + absolute). It now
     canonicalizes to repo-relative before storing.

## 0.8.0

### Minor Changes

- 229f497: `harn grep` is now ripgrep-backed and searches repos in parallel. When `rg` is
  on PATH it is used automatically (GNU `grep` remains the transparent fallback;
  `HARNERY_GREP_ENGINE=rg|grep` forces one), driven with equivalent flags so
  results are identical across engines — pinned by a new engine-parity test
  suite, with `scripts/bench-grep.ts` to reproduce the numbers. On a real
  24-repo monorepo the search phase of an `--all-repos` sweep dropped 863ms →
  147ms (warm cache; the gap widens cold), and the sweep's end-to-end wall time
  dropped ~6.8s → ~1.1s.

  Correctness and output changes that ride along:

  - `--all-repos` no longer double-scans and double-reports submodule matches:
    the parent scan prunes submodule directories, so each match is attributed to
    exactly one repo (a previous sweep returning 90 rows now returns the 56
    unique ones).
  - Matches are sorted (file, then line) for stable cross-run, cross-engine
    output; engine order is kept in `-C` context mode so groups stay adjacent.
  - `-c` no longer emits `path:0` rows for match-less files (GNU grep prints
    them; ripgrep doesn't — the envelope now filters them on both engines).
  - Leading `./` is stripped from file paths.
  - Partial failures (an unreadable file mid-walk) return collected matches
    instead of throwing everything away.
  - New `HarneryProgramContext.grepExcludeDirs` lets a host CLI add its
    generated-mirror directories to the default skip list.
  - The JSON envelope gains an `engine` field.
  - New `--files` mode: treat `<pattern>` as a filename glob and list matching
    files (`rg --files` when available, POSIX `find` fallback; same excludes,
    scoping, `-i`, `--exclude`, and `--limit`; content-search flags are
    rejected).
  - Fixed rg glob ordering: positive globs (`--include`, `--lang`, the `--files`
    pattern) are now emitted before negative excludes, so an exclude always wins
    (rg globs are last-match-wins; previously `--include '*.md'` could
    re-include files inside an excluded directory).
  - harnery can now provision ripgrep itself: a version-pinned, sha256-verified
    download into `~/.local/share/harnery/tools`, probed by `grep` directly (no
    PATH edit). `doctor --fix` installs on demand; committing
    `{ "tools": { "ripgrep": { "autoInstall": true } } }` in
    `.harnery/config.jsonc` makes the first `grep` on an rg-less machine
    self-provision. Without consent, a once-per-day stderr hint names the fix;
    every failure path (offline, checksum mismatch, unsupported OS/arch) falls
    back to GNU grep. `doctor` gains a `ripgrep` check row; `HARNERY_RG_PATH`
    overrides the binary, `HARNERY_TOOLS_AUTOINSTALL=1|0` overrides consent.

### Patch Changes

- b1d2fb2: `harn callers` now shares the ripgrep engine + provisioning path with
  `harn grep` (ripgrep when available, GNU grep fallback, `HARNERY_GREP_ENGINE`
  override, managed-install consent) and searches repos in parallel. Fixes the
  same double-scan bug grep had: in `--all-repos` mode the parent scan now
  prunes submodule directories, so each match is attributed to exactly one repo
  instead of being reported under both parent and submodule. Engine parity is
  pinned by a new test suite.

## 0.7.1

### Patch Changes

- 83de3ed: Claim releases are now stream-durable. `agent-coord release-claim` and
  `kill-heartbeat` mutated only the live heartbeat file and emitted no event, so
  the heartbeat projector — which rebuilds `files_touched` by replaying the
  permanent `Edit`/`Write` events — silently reverted every release on the next
  full replay (a lagging-cursor `replayAll` drain): released claims returned
  within seconds, and a killed heartbeat resurrected with all its claims. Both
  handlers now append a canonical `claim.release` event (reason `explicit` for a
  release, `heal` per held path on a kill) so every future replay subtracts the
  path too; the projector's `claim.release` case additionally normalizes
  absolute-under-coordRoot vs repo-relative path forms before comparing (the
  exact-string filter no-op'd on the mismatch). Idempotent re-releases of a path
  not held stay quiet. Every release surface inherits the fix — `agents
release-claim`, the web UI release button, the hooks' auto-release-on-failure,
  and `agents heal --kind kill`.

## 0.7.0

### Minor Changes

- 0bc7b77: `harn init` now ships the agent-facing layer, not just hooks. It splices a machine-owned, hash-versioned instructions block into `AGENTS.md` and writes the generic `harn-decide` + `harn-council` skills (claude-code), so a fresh consumer's agent knows the decision docket and councils exist. `harn deinit` removes both (a hand-edited skill is left with a warning, never clobbered), and `harn init --check` reports drift without writing (exit 0 fresh / 2 drift / 1 error) for pre-commit / CI. A `CLAUDE.md` `@AGENTS.md` import shim is created when `CLAUDE.md` is absent; one that already reaches `AGENTS.md` is left alone. Suppress a shipped skill you replace with your own via `skills.exclude` in `.harnery/config.jsonc`; the injected block is exclusion-aware, so it points at `<bin> decision --help` / `<bin> council --help` instead of a skill it didn't write (also true for cursor/codex, which get the block but no skill files). Design: ADR 0008.
- 81afb5b: Add `harn devtools`: a status reader for the three AI coding agents Harnery supports — Claude Code, Codex, and Cursor. Reports logged-in status, plan / seat tier, auth expiry, session counts, and rate-limit / quota windows with reset timestamps, in one uniform `ToolStatus` shape. The default report reads files on disk only — no network; auth tokens are inspected for their non-secret claims (email, plan, expiry) and never read into the output. `--usage` adds an opt-in, mtime-windowed scan of local transcripts for approximate token totals.

  Opt-in network enrichments (all skipped by `--no-api`, cached two minutes under `~/.cache/harnery/devtools/`) fill the live signals each tool keeps server-side, authenticating with the credential already on disk:

  - **Claude Code** reads the OAuth token from `~/.claude/.credentials.json` and calls `api.anthropic.com/api/oauth/usage` (the endpoint `/usage` uses) for the 5h + weekly rate-limit windows and extra-usage spend. That endpoint is sharply rate-limited and shared with Claude Code's own usage panel, so the result is cached and a rate-limited fetch degrades to a note without being cached.
  - **Cursor** reads the IDE session token from `state.vscdb` and calls cursor.com's dashboard API (the Spending-page request) for the billing cycle + total/API/first-party percent-used + on-demand spend. No API key needed.
  - **Cursor Cloud Agents** — when a Cursor API key is stored, adds Cloud Agent activity from the public `/v0` API (individual Cursor plans expose no usage/spend there).

  `ToolStatus` gains `usage` (Cursor billing) and a shared `spend` (Claude extra-usage / Cursor on-demand overage); `quota[]` is now populated live for Claude Code as well as Codex.

  The network enrichment is disciplined to protect these shared endpoints: results are cached per account (keyed by a token fingerprint) for five minutes, so the dashboard touches the network at most once per tool per five minutes no matter how often it re-renders, and switching accounts shows the new account's numbers immediately; a 429 arms a `Retry-After` cooldown that suppresses further calls (serving last-known-good) so a rate limit can't cascade; and every request carries the tool's own client identity with a live version — `claude-cli/<version> (external, cli)` + `x-app: cli` for Claude (version read from the newest session transcript), Cursor's Electron UA embedding the `state.vscdb` version — so it reads as first-party traffic. `harn devtools doctor` makes one cache-bypassing call per endpoint to detect header/schema drift (`auth_rejected` / `shape_changed`), reported distinctly from a rate limit.

  Codex is read from local files only and is multi-install aware: when a machine has more than one Codex install (e.g. a WSL CLI and the Windows desktop app, each its own account), the reader locks onto the active install (whichever owns the freshest rollout) and reads auth + rate limits from it, so accounts never mix. Auth expiry is reported from the access token (which outlives the id token), so a healthy login is no longer shown as expired. There is deliberately no network enrichment for Codex: OpenAI returns its rate-limit state inside the stream of an actual model turn rather than from a standalone usage endpoint, so the rollout on disk already holds the authoritative server snapshot and refreshing it would cost a model turn — the local read is strictly better, and its freshness equals the last-active time. A `rate_limit_reached_type` in the snapshot surfaces as a throttle note. Codex's token total is shown on the card unconditionally over the `--window-days` window (default 7): each session's cumulative `total_token_usage` is the last `token_count` event in its rollout, so the total is one bounded tail-read per in-window rollout rather than a full parse, cheap enough for every render.

  Claude Code's token total is likewise always on the card, over the same window. A Claude transcript has no per-session cumulative field, so the total is the sum of every message (hundreds of MB of transcripts in a busy week); to keep that off the hot render path it is memoized per transcript at `~/.cache/harnery/devtools/claude-tokens.json`, keyed by path + mtime + size, so after the first scan only changed transcripts (usually just the live session) are re-read. `--usage` forces a fresh, cache-bypassing recount. Large token counts render compactly on the card (`4.9M`, `13.8B`) with the exact value on hover; the figure includes cache-read tokens, so it runs far above the billed-token count.

- 6f2fda7: Add a shared YAML-frontmatter parser for lifecycle docs (`src/lib/docs-frontmatter.ts`). `parseFrontmatter` splits a leading `---` block (tolerating BOM/CRLF, never throwing on bad YAML, using `JSON_SCHEMA` so dates stay strings). `readDocStatus`/`readDocStatusFromText` dual-read status — preferring YAML `status:` and falling back to the legacy `**Status:**` bold line — with `normalizeStatus` collapsing token variants (`in_progress`/`WIP` → `in-progress`, done-family → `shipped` for plans or `resolved` for issues/handoffs, `wont-fix` → `wontfix`) and trailing-note stripping. The docs lint, sweep, and index commands now use the shared reader, so hosts can migrate files incrementally without losing lifecycle checks. New `docs meta <path> [key]` and dry-run-first `docs frontmatter-migrate` subcommands expose the metadata contract and convert lifecycle corpora without guessing at unsupported values.
- 7020ac5: `harn env` sections are now host-extensible, and harnery core no longer ships provider-specific checks. Core previously carried built-in `gcp` and `bq` (Google Cloud / BigQuery) connectivity sections, which is opinionated cloud coupling for a generic tool. Core now ships only the generic sections (`runtimes`, `docker`, `git`); an embedding host registers its own via the new `context.envSections` (a `Record<string, EnvSection>` on `HarneryProgramContext`, with exported `EnvSection` / `EnvCheck` types). Host sections merge in after the generic ones, so `harn env <name>` and the full report pick them up automatically. Standalone `harn env` no longer has `gcp`/`bq`; a host that wants them registers them.
- 2ef36a0: The canonical event ledger `.harnery/events.ndjson` now rotates by size instead of growing without bound. Both append paths (agent-hooks and agent-coord) roll the active file to a dated `events-YYYY-MM-DD.ndjson` archive once it crosses a byte cap (`HARNERY_EVENTS_ROLL_BYTES`, default 256 MiB), under an `O_EXCL` roll-lock so concurrent appenders never double-rename. Archives are kept, so the immutable audit trail is preserved. Readers span the boundary transparently: `scanEventsTail` continues from the active file into archives newest-first, and the web identity index folds each archive exactly once so agent names survive a roll. This removes the failure class where a reader that whole-file-read the ledger crashed on V8's ~512MB max string length once it grew large enough. Design: ADR 0009.
- b5368c8: `harnery/lib/http` gains `requestWithRetries()` + `backoffDelayMs()` — the retrying JSON-API primitive (per-attempt timeout, retry on 429/5xx with exponential backoff + jitter, Retry-After honored when sane, injectable retry policy / observability hook / network-error factory). Terminal non-2xx responses return `ok: false` so callers keep their own error taxonomies. Extracted from ten near-identical vendor-client copies in the first embedding host (toolkit-tier promotion per ADR 0010's demonstrated-reuse rule; a tokenCache abstraction was deliberately NOT added — no second consumer yet).
- 5af2319: Declare the two-tier public surface (ADR 0010): product tier (`.`, `./commander`, `./core/*` — the coordination layer) vs toolkit tier (`./lib/*` — supporting utilities for embedding hosts). BREAKING (pre-1.0): the `./lib/scratch` export is now `./core/scratch` — scratchpads are a coordination feature, and the source moved to `src/core/scratch/` accordingly. A new CI layering guard (`scripts/check-layering.ts`) enforces that no `./lib/*` export imports the coordination core, directly or transitively. README, package description, and docs now lead with coordination; the toolkit is documented as batteries for embedders (see the new "Embedding + surface tiers" concepts page).

  Also fixed: `init` now honors a `binName` already pinned in `.harnery/config.jsonc` instead of re-stamping the invoking CLI's name over it (`pinnedBinName()`), and the portability scanner covers the agent-facing surfaces (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.harnery/config.jsonc`) so a host bin name can't silently land in committed files.

- d23ce62: Require lifecycle status in leading YAML frontmatter across `docs lint`, `docs sweep`, and `docs index`. Legacy `**Status:**` lines are no longer read by those consumers; `docs frontmatter-migrate` remains available as the explicit one-shot conversion path. Lint now checks plans, issues, handoffs, and archived plans, and reports missing YAML status as an error.

### Patch Changes

- 63b575b: `harn agents show`: correct the command help. It advertised "claude-sessions history (latest title, recent prompts, recent tools, tool-usage tallies)", but standalone harnery never returns that data (the per-peer enrichment is a documented future `context.peerReport` seam that stays null). The help now describes what the command actually reports: registry state (files held, last tool, task, turn summary).
- a3fffc5: Fix Cursor Glass agent identity resolution. `harn agents whoami/status/set-task` now recognizes `CURSOR_CONVERSATION_ID`, prefers per-chat session-env identity over Cursor's shared node pid-map row, and lazily bootstraps a missing Cursor heartbeat from the first agents CLI call.
- 9c6054d: `harn docs sweep` no longer spawns one `git log` per markdown file. Ages come from a single `git log --name-only` per repo, which drops a large-monorepo sweep from about a minute to under a couple of seconds and stops the command looking hung when piped.
- ad026ff: Update Codex hook wiring for its strict native schema, migrate obsolete lifecycle entries, and report invalid Codex hook configuration through `harn doctor`.
- d386204: fix(agents): arm the claim-ordering rule only on genuine cross-agent contention

  The ordering rule (acquire file claims in sorted-path order to prevent a
  circular wait) previously armed whenever ANY fresh peer held ANY claim, so a
  peer editing completely unrelated files across the repo walled off every
  backward-order edit an agent tried to make. That was the dominant real-world
  cost of the rule: it fired almost never on a genuine deadlock but forced agents
  into awkward subprocess/heredoc write workarounds all session long — workarounds
  that are themselves uncoordinated, defeating the guard's purpose.

  A wait-for cycle is a strongly-connected set of agents linked by shared files.
  If no fresh peer shares any file with our footprint (held claims ∪ the path
  being requested), we sit in a disjoint component of the resource graph and
  cannot be part of any cycle, so sorted-order acquisition buys nothing. The rule
  now arms only when a fresh peer's held set intersects that footprint. Sharing a
  file is the necessary condition for a cycle through this agent, so the
  deadlock-prevention invariant is unchanged for genuine contention; only the
  false positives (an unrelated peer arming the rule) are removed.

  This is the fourth narrowing of the same rule, following committed-clean
  exemption (0b4ed15), out-of-repo skip (1b130a9), and the re-edit exemption
  (e41fb65).

- b6c8654: Core hooks no longer hardcode a host-specific `claude-sessions sync` command. The Claude Code turn-stop / session-end effect that synced session telemetry named a command that only the embedding host provides, so a plain public install spawned a doomed (best-effort, ignored) process every turn. Core now fires an optional host extension script at `scripts/hooks/harness/claude_code/extensions/session-sync.sh` under the coord root instead (the same pattern `runTurnSummary` already uses), passing a force flag as argv. A host that wants session telemetry drops that script in; a plain install spawns nothing. Keeps `src/core/` free of host command names.
- 966c7f4: Add Tailscale as a selectable tunnel provider. `harn tunnel up --provider tailscale` now exposes the existing Host-rewriting gate through Tailscale Serve by default, with `--visibility public` switching to Tailscale Funnel, while the existing Cloudflare quick tunnel remains the default provider.

  Resolve the MagicDNS URL before starting the Tailscale share so an unresolvable name fails cleanly instead of leaving a live, stateless exposure, and warn on `tunnel down` when the `serve`/`funnel off` teardown fails so a surviving mapping can't silently keep the machine exposed.

## 0.6.0

### Minor Changes

- f4fc810: `harn browse --check-runts [selector]`: detect runts (a single word alone on a text block's last visual line) by counting words per line via per-word Range rects. Reports hits in the JSON envelope under `runts`, annotates them on the screenshot, and `--check-runts-fail` exits non-zero on any hit. Also fixes the `--no-check-visible-annotate` / `--no-check-width-annotate` / `--no-check-overflow-annotate` opt-outs, which read the wrong Commander attribute and never disabled annotation.
- f4fc810: Add `harn decision`: a decision docket — a persistent queue for decisions an agent would otherwise escalate to a human. State lives at `.harnery/decisions/` (one manifest per decision + a bodies dir + an archive), mirroring councils. Lifecycle `filed → triaged → deliberating → resolved → enacted → reviewed → archived` (plus `superseded`/`wontfix`), validated through a single transition chokepoint. The engine is generic: it stores a `tier` (0/1/2) + `stakes` but never interprets them — the triage rubric is host policy applied by the filing agent. `resolve` requires ≥1 evidence citation (evidence-free resolutions are bounced). `file`/`resolve`/`review`/`archive` emit canonical `decision.*` events. Surface: `file|list|show|search|claim|resolve|review|triage|archive|reopen|supersede|wontfix` — `archive --graduated-to <ref>` is the graduation exit that closes a reviewed decision into the searchable archive, and `reopen` (alias `unarchive`) is its inverse for a mis-archive. Automated deliberation dispatch (a scheduled sweeper, council escalation) is intentionally left to a follow-up.
- f4fc810: docs lint: add opt-in `docs-root-file` rule. Hosts can pass `context.docsRootAllowlist` (a list of filenames permitted loose at the parent repo's `docs/` root); any other `.md`/`.json` there is flagged so topic docs stay in `docs/<topic>/` subdirs. No-op when the allowlist is unset, so standalone `harn` and non-opting consumers are unaffected. Parent-repo only — submodule `docs/` roots keep their own entry tiers.

### Patch Changes

- f4fc810: `consumeSince` no longer reads the whole event stream on its fall-through path. When the cursor missed the 2MB tail window it did a `readFileSync` of the entire `.harnery/events.ndjson`, which throws V8's max-string-length error ("Cannot create a string longer than 0x1fffffe8 characters") once the append-only ledger passes ~512MB, silently aborting Stop-hook heartbeat projection (caught + logged as `stop-projection`). The fall-through now reads at most a capped tail (`fallbackCapBytes`, default 64 MiB, env `HARNERY_AGENT_COORD_FALLBACK_CAP_BYTES`), dropping the partial leading line, so projection stays correct on an arbitrarily large ledger. Events older than the cap are stale for coord-state purposes and the projector is idempotent, so the bounded replay is safe.

  The same overflow was fixed in the `agents trace` and `agents health` CLI scans, which also read the whole stream (`trace` unguarded, so it hard-crashed past 512MB). Both now use the shared `readStreamTailBounded` helper (128 MiB cap); `trace` prints a stderr note when the ledger exceeds the window so the truncation is not silent.

- f4fc810: The harness-probe helper (`harn agents probe` machinery) set and read stale host-prefixed coordination env vars that core no longer honors, so its `TEST_ANCHOR_PID` / root-override / off-switch overrides silently never applied. Aligned them to the `HARNERY_`-prefixed names core reads via `coordEnv()` — the probe now exercises the same env contract as the live hot path.
- f4fc810: Internal runtime identifiers that embedded the host abbreviation are retagged to harnery's own `harn-` prefix: cookie-jar `source`/`exportedFrom` tags (`harn-cookies`, `harn-browse`, `harn-fetch`, `harn-browse-ai`), temp-file name prefixes (`harn-agent-browser-state-`, `harn-harness-probe-`), and the tunnel-gate log label. Provenance-only tags — no behavior keys on their values.
- f4fc810: `syncClaudeSessions` now resolves the host CLI bin via `resolveBinName()` instead of a hardcoded literal, so the Claude-Code session-telemetry sync fires for any consumer regardless of its bin name (previously it silently no-op'd unless the bin matched the previously-hardcoded name). The scratchpad UI-edit audit marker is now host-agnostic ("edited via UI by the operator") rather than naming a specific operator.

## 0.5.0

### Minor Changes

- 50b86b6: completion: add dynamic (install-once) shell completion via `--dynamic`. The new shim is tree-independent — it asks the live binary for candidates on every `<Tab>` through a hidden `__complete-line` entry point, so it never goes stale when commands or flags change (no regeneration/reinstall needed). `completion bash|zsh|fish --dynamic` emit the shim; `completion install --dynamic` installs it. Static generation and the legacy `__complete <provider>` callback are unchanged, so existing installed scripts keep working. A shared `resolveCompletions()` resolver (one place, all three shells) computes subcommand / option / enum / dynamic-provider candidates plus a Cobra-style directive for file fallback.

### Patch Changes

- de002fc: docs-lint: exempt leading-underscore filenames (e.g. `_template.md`) from the kebab-case naming check. The underscore prefix is a deliberate "this is a template, not a real doc" convention, so these files no longer emit a `non-kebab-filename` warning.
- 1b130a9: Claim guard: skip out-of-repo paths (fixes spurious ordering blocks from scratchpad/temp writes)

  The PreToolUse claim guard canonicalized write-tool targets but passed
  absolute out-of-repo paths (e.g. a `/tmp` scratchpad) through verbatim, so
  they entered the claim system. Because the ordering rule compares raw path
  strings, an absolute `/tmp/…` sorts before every repo-relative path
  (`/` = 0x2F < any letter), so a scratchpad write spuriously "blocked" a
  legitimately-held repo file with an ordering_violation.

  `canonicalize` now returns `null` for any absolute path not under `coordRoot`,
  and the guard filters those out. Session-private temp files are never shared
  coordinated resources and must not be claimed. The logic moved to
  `guard-path.ts` with unit coverage. The ordering_violation message was also
  corrected: it advised "release the higher claim first", but releasing does not
  stick (the heartbeat is re-projected), so it now points to the working escapes
  (edit in sorted order, or commit the blocker so it auto-prunes).

- e41fb65: Claim guard: re-editing a file you already hold no longer trips the ordering rule

  The ordering check blocked acquiring path B while holding a higher-sorting
  uncommitted path A — even when B was already in your own `files_touched`.
  Re-editing a claim you already hold acquires no new lock edge, so it cannot
  create a circular wait; the ordering rule must not block it. This was the
  dominant source of spurious `claim.ordering_violation` friction under
  concurrency: an agent doing multiple edit passes over a set of files it had
  already claimed got blocked on the second pass the moment it also touched a
  higher-sorting file (e.g. hold `README.md`, then edit `docs/x.md`, then
  re-edit the already-held `README.md` → blocked). The ordering guard now
  exempts already-held targets; genuinely-new lower acquisitions still block
  (the deadlock-prevention invariant is unchanged).

## 0.4.0

### Minor Changes

- 59406bf: feat(deinit): ask before deleting .harnery/ and point at engine removal

  Standalone `harn deinit`, run on a terminal, now asks before deleting the
  .harnery/ coord root when --purge-state wasn't passed and a coord root exists
  (defaulting to no). After a real run it also prints how to remove the harnery
  CLI itself (`npm rm -g harnery`, or the clone), which a running command can't do
  to its own package. This mirrors the shell `scripts/teardown.sh` prompts so the
  npm and git-clone paths feel the same.

  Both are gated to standalone harn: an embedding host routes output through its
  own emit and owns its install lifecycle, so `<host> deinit` stays strictly
  flag-driven and silent about removing the package. The prompt also never fires
  off a TTY, so scripted / CI runs are unchanged. The gating (shouldPromptForState)
  and the hint text (engineRemovalHint) are pure and unit-tested.

- c6bd828: feat(doctor): detect harness-hook wiring drift after an upgrade + nudge to re-init

  When a release adds or renames a hook event, an existing project's harness
  settings file keeps the old wiring until `harn init` is re-run — and nothing
  told you. Updating the package alone never surfaced it, because wired hooks call
  the `agent-hook` binary (so code fixes land for free), but newly-added events
  aren't wired until init runs again.

  Two non-intrusive surfaces now catch this, sharing one read-only comparison
  against `HARNESS_SPECS`:

  - `harn doctor` gains a `harness hooks` check: `wired + current`, or a warning
    naming the missing (and orphaned) `agent-hook` subcommands with the exact
    remedy.
  - SessionStart emits a one-line nudge when wiring is out of date, naming the
    missing hook(s) and the harnery version.

  Both fire only for a harness the project has already opted into (≥1 Harnery hook
  wired), so a bare `.claude/settings.json` never false-warns. The fix is always
  the same idempotent, additive `harn init`; removed/renamed events show up as
  `orphaned` and are reconciled with `harn deinit` then `harn init`.

  The shared types + "is this wired?" matcher moved into a new
  `core/hooks/harness/wiring.ts` so the writer (`init`), the doctor check, and the
  session-start renderer can't drift from one another.

- 59406bf: feat(deinit): rename `harn uninstall` to `harn deinit`

  The project-unwire command is now `harn deinit`, the inverse of `harn init` (the
  same pairing `git submodule deinit` uses). Behavior is unchanged: it removes
  harnery's hook entries from the harness settings file and, with `--purge-state`,
  the `.harnery/` coord root.

  The rename resolves a scope collision introduced when the hosted `uninstall.sh`
  shipped. "uninstall" now means exactly one thing, removing the CLI from the
  machine (`curl -fsSL https://harnery.com/uninstall.sh | bash`, or
  `npm rm -g harnery`), while project wiring is `init` / `deinit`. Pre-1.0, so this
  is a clean break with no alias; `harn uninstall` no longer exists. `scripts/teardown.sh`,
  the `harn doctor` drift nudge, and the docs are updated to match.

### Patch Changes

- 0b4ed15: fix(coord): stop committed claims from blocking edits + make release-claim form-robust

  Two coord-layer rough edges surfaced in long multi-agent sessions:

  - The claim ordering rule (which enforces sorted-order acquisition to prevent
    deadlock when a fresh peer is active) computed the "highest held claim" over
    ALL of an agent's `files_touched` — including files it had already committed.
    A committed file is a finished edit, not a held lock, so over a long session
    the accumulated committed claims walled off every earlier-sorted path with
    spurious `claim.ordering_violation` blocks (no real deadlock risk, since the
    files weren't being touched). The check now prunes committed-clean claims
    lazily on the would-block path — mirroring the existing peer stale-claim
    self-heal — and only blocks when a genuinely active (uncommitted) higher claim
    remains.

  - `release-claim` did an exact-string filter, but `files_touched` can hold a mix
    of absolute-under-coordRoot and canonical monorepo-relative entries, so a
    release by the "wrong" form silently no-op'd. Both sides are now normalized
    before comparison. `isFileCommittedClean` was likewise hardened to tolerate
    either path form.

- b940b3c: fix(coord): make the commit-guard wiring check portable (drop host-specific paths)

  The SessionStart "coordination hooks are NOT wired" check baked two
  host-specific assumptions into the published package — a leak from when the
  coord layer was extracted from its origin monorepo and the bash UX was ported
  to TS verbatim:

  - It hardcoded the git-hooks location as `<root>/scripts/hooks` and compared
    `core.hooksPath` against it, so any host using a different convention (or the
    default `.git/hooks`) got a false "NOT wired" warning even when the guard was
    correctly installed.
  - The remediation told every host to run `scripts/setup-hooks.sh`, a script
    that only exists in the origin repo.

  The check now asserts the _functional_ property instead of a path convention:
  it resolves each repo's effective hooks dir via `git rev-parse --git-path hooks`
  (which already honors `core.hooksPath`, worktrees, and submodule gitdirs) and
  verifies the `pre-commit` there actually invokes `agent-coord` / `agent-hook`.
  The remedy command is host-supplied via a new optional `hooksSetupHint` field in
  `.harnery/config.jsonc` (read through `resolveHooksSetupHint`); unset → a
  generic, host-agnostic message. harnery doesn't install git hooks itself, so the
  "how to fix it here" string belongs to the host, the same way `binName` does.

## 0.3.2

### Patch Changes

- 7cd5263: fix(agents): portable process-tree walks so owner + anchor resolution work on macOS

  Every process-tree walk read `/proc/<pid>/{status,comm}`, which doesn't exist
  on macOS/BSD, so the walks died after one hop:

  - The two `readPpid` helpers (hook-side `resolve/owner.ts`, CLI-side
    `coord-client.ts`) — owner resolution fell back to session-env / singleton
    heuristics instead of the pid-map ppid walk.
  - The anchor-selection comm-walk (`findHarnessAnchorPid` in `hooks/cli.ts` and
    the `agents` diagnostic probe) — returned no anchor, so pid-map self-heal
    relied on `process.ppid` being the harness binary by coincidence.

  Added a `ps -o ppid= -p <pid>` / `ps -o ppid=,comm= -p <pid>` fallback after the
  `/proc` fast path. `ps` reports `comm` as a full executable path on macOS, so a
  new pure, unit-tested `parsePsChainLine` reduces it to the basename to match the
  harness comm tokens. The Linux/WSL path is unchanged (still reads `/proc`).

## 0.3.1

### Patch Changes

- 7031edb: fix(agents): resolve owner by harness session-id env when the ppid walk misses

  The single-active-agent fallback closed the common case, but `agents status` /
  `set-task` / `whoami` still failed with `no_pidmap_entry` from a Bash-tool
  subshell whenever 2+ agents were live in the coord root, since the singleton
  fallback stays null when it can't tell which agent is self.

  Owner resolution now adds a `session_env` fallback ahead of the singleton one:
  when env + ppid-walk both miss, it reads the harness-provided session id from
  the environment (`CLAUDE_CODE_SESSION_ID`, `CURSOR_SESSION_ID`,
  `CODEX_SESSION_ID`, or the `HARNERY_AGENT_COORD_SESSION_ID` override) and
  matches it against the `session_id` recorded on each live heartbeat (same 600s
  freshness window). The match is unambiguous even with many agents live, so the
  stop hook's end-of-turn nudge to run `<bin> agents status` now works without
  `--session-id` in the multi-agent case. `whoami` reports the new resolution
  source as `session_env`.

- 1c6e63d: fix(agents): resolve the sole live agent when the ppid walk finds nothing

  `agents status` / `set-task` (and `whoami`) previously failed with
  `no_pidmap_entry` whenever the ppid walk couldn't climb back to a pid-map
  anchor — notably from a Bash-tool subshell, where the stop hook's own
  end-of-turn nudge to run `<bin> agents status` would itself error unless the
  caller passed `--session-id`.

  Owner resolution now adds a final fallback: when env + ppid-walk both miss and
  exactly one agent is live in the coord root (within the 600s heartbeat
  freshness window), that agent is unambiguously self, so it resolves to it.
  With zero or 2+ live agents it stays null and the explicit `--session-id`
  escape hatch is still required. `whoami` reports the new resolution source as
  `active_singleton`.

## 0.3.0

### Minor Changes

- 49ad9aa: feat(web): lazy-fetch the dashboard for npm consumers

  `harn web up` / `build` / `start` now auto-fetch the dashboard the first time they run from an npm install that has no bundled `web/`. They clone the harnery repo at the matching version tag into `~/.cache/harnery/web/<ref>` and install the web app's deps (web/ only, no root install, no browser download), then run it; later runs reuse the cache.

  - `--no-fetch` skips the fetch and prints manual steps instead.
  - `HARNERY_WEB_REF` overrides the git ref (default: the installed version's `v<version>` tag).

  Resolves ADR 0003. Previously `harn web up` could only tell npm consumers to clone the repo themselves.

## 0.2.2

### Patch Changes

- db26f12: Make `harn read` work on Node and fix `harn --version`.

  `harn read` previously crashed on a plain Node install: jsdom's dependency tree
  (`html-encoding-sniffer`, `whatwg-url`) does a CommonJS `require()` of the
  ESM-only `@exodus/bytes`, throwing `ERR_REQUIRE_ESM`. No version pin fixed it
  (every `@exodus/bytes` release is ESM-only). jsdom is replaced with
  [linkedom](https://github.com/WebReflection/linkedom), a lighter CJS-friendly
  DOM that `@mozilla/readability` supports and that drops the broken chain
  entirely. The `--url` option's relative-link resolution is preserved by
  injecting a `<base>` tag (linkedom's `parseHTML` has no base-URL option). See
  ADR 0002.

  `harn --version` reported a hardcoded scaffold value (`0.1.0`) regardless of the
  installed version; it now reads the real version from the package's
  `package.json`, resolving correctly under both Bun (src) and Node (dist).

## 0.2.1

### Patch Changes

- 05bc6c8: Fix the published CLI failing to boot on Node. `outline` statically imported
  `typescript` and the readability lib statically imported `jsdom` at module top
  level; since every command is registered eagerly at startup, an end user who
  installed harnery without dev deps hit `ERR_MODULE_NOT_FOUND` (typescript) or
  `ERR_REQUIRE_ESM` (jsdom's dependency tree) on any command, including
  `harn --version`. Both heavy deps now load lazily inside the command that needs
  them: `outline` resolves `typescript` only when outlining a TS/JS file (PHP and
  Python keep working without it, and a missing `typescript` degrades to a clear
  install hint instead of a crash), and `htmlToMarkdown` resolves jsdom,
  readability, and turndown on first use. `htmlToMarkdown` is now async as a
  result. `harn read` itself still depends on jsdom and remains affected by an
  upstream jsdom ESM-resolution bug on Node; that is tracked separately.

## 0.2.0

### Minor Changes

- e1e1fe6: Add `harn uninstall`, the inverse of `harn init`. Removes only harnery's own hook entries from the harness settings file (`.claude/settings.json` / `.cursor/hooks.json` / `.codex/hooks.json`), preserving any other hooks and non-hook settings, and deletes the settings file when it's left harnery-only. Keeps the `.harnery/` coord root by default; `--purge-state` deletes it (and the `binName` stamp) too. Idempotent, harness-agnostic in what it strips, and supports `--dry-run` / `--project-root`. Exposes a pure `unwireHooks()` (inverse of `wireHooks()`) for testing.

### Patch Changes

- e1e1fe6: Upgrade `commander` from 13 to 15. No change to harnery's public API or command surface; the full test and integration suite passes unchanged. Hosts that compose `createHarneryProgram` and rely on `instanceof CommanderError` should be on commander 15 too, so the thrown error matches across the package boundary.
- e1e1fe6: Reword user-facing CLI copy to drop em-dash overuse. Command and option
  descriptions, error and warning messages, agent-facing nudges, and the web
  dashboard's labels now use commas, colons, or parentheses in place of
  em-dashes. Two structural follow-ups: the scratchpad file-header delimiter
  changed from an em-dash to a colon (`# Scratchpad: agent-<name>`), unifying the
  writer, the parser, and the regexes that recover agent names from archived
  scratchpads (existing files regenerate on the next write); and the missing-value
  display glyph now routes through a single `NO_DATA` constant per module tree (the
  rendered mark is unchanged).

All notable changes to Harnery are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

`CHANGELOG.md` is regenerated by [@changesets/cli](https://github.com/changesets/changesets) on release. Manual edits are limited to this preamble.

## [Unreleased]

### Added

- Initial package scaffold: Commander-based CLI entry, MIT license, Biome lint+format, Bun test runner, Astro Starlight docs site skeleton, GitHub Actions CI + release workflow stubs.
- `createHarneryProgram()` composition entry point for downstream CLIs that want to add their own commands on top of Harnery's tree.
