# Rex workspace backend — design

## Intent

groundcrew hosts each agent in a "workspace" through one of three backends (cmux, tmux, zellij).
The user runs Rex (<https://www.superlogical.com/rex>) as their terminal. With the tmux backend,
agents run in a hidden tmux server and are invisible to Rex: one Rex pane attached to tmux shows
all tasks, switched with tmux keys. The goal is a native Rex backend so that **every task the
orchestrator picks up becomes its own Rex session**, visible and switchable in Rex's own UI.

## Goals

- `workspaceKind: "rex"` launches each task in a new Rex session, labelled with the task id.
- `crew status`, `crew stop`, and the orchestrator's reconcile loop see and close those sessions.
- An agent that exits on its own is reported as `exited` when the user opted into keeping dead
  workspaces (`GROUNDCREW_KEEP_DEAD_WINDOWS=1`), matching tmux and zellij behaviour.

## Non-goals

- cmux-only features (status pills, PR-stage sidebar, panel titles): Rex silently drops
  `spec.status` and `displayName`, as tmux and zellij do.
- Remote Rex hosts (`rex -S HOST`). Local server only.
- Being picked by `workspaceKind: "auto"`. Rex is opt-in only (decided: builder's call recorded
  below).

## Anti-goals

- **Never close or list a session groundcrew did not create.** Rex labels are not unique and
  `rex ls` mixes the user's own sessions with ours; acting on a label match alone would let
  groundcrew kill a user session that happens to share a task id.
- Never treat "couldn't ask Rex" as "no workspaces" (`list` returns `undefined`, per the
  `Adapter` contract).

## Constraints

- Implements the `Adapter` interface in `src/lib/workspaceAdapter.ts` (`open`, `list`, `close`,
  `accessHint`). Lazy-loaded via `ADAPTER_LOADER_BY_KIND` in `src/lib/workspaces.ts`.
- Rex CLI as observed on rex 1.0.1 (API revision 31):
  - `rex new LABEL -c DIR [--keep-open] --json -- COMMAND…` creates a session and returns
    `.session_id` (`session:<uuid>`).
  - `rex ls --json` returns `{ sessions: [{ session_id, label }] }`.
  - `rex session kill SESSION` ends a session by label, ID, or ID suffix — always pass the full ID.
  - `rex block ls --json` does not report whether a terminal's program has exited.
  - Observed: **a session outlives its terminals.** When the only terminal's command exits
    (with or without `--keep-open` on `rex new`), the session stays in `rex ls` with zero blocks.
    The terminal's block disappears from `rex block ls -s SESSION`.
  - Observed: **`rex new` does not move the user's Rex app view** to the new session; the app
    just gains the session in its list. No workaround needed.
  - Every `rex` command auto-starts a missing server (`--autostart` defaults to true).
  - Inside a Rex terminal, `REX_BLOCK` holds that terminal's block ID, and Rex accepts a block ID
    anywhere a session is expected (it resolves to the containing session).
  - The agent launch command (`launchCommand.ts`) ends with `exec <agent>`; the agent is
    interactive and does not exit when its work is done. It exits only when the user quits it,
    it crashes or is killed externally, or a setup step in the `&&` chain fails first.
- Rex 1.0.x is young; the JSON shapes may change. Parse defensively (validate fields, treat
  malformed output as "unavailable", not as an empty list).
- Follow repo rules in `.rules/common/` (TypeScript, testing, error handling, comments) and red-green
  TDD via `docs/development.md`. Coverage exclusions per `AGENTS.md`.

## Approaches considered

**What a task maps to in Rex**

1. Tab per task inside one `groundcrew` Rex session — mirrors tmux/zellij, easy ownership.
2. **Session per task — picked by the user.** Each task shows in Rex's session list and can be
   split freely; cost is that groundcrew shares the session namespace with the user.

**How groundcrew knows which sessions are its own**

1. **Persist the session ID Rex returns — picked by the user.** Exact ownership; can never touch
   a user session. Costs a small per-task file; a lost file orphans a session until closed by hand.
2. Reserved label prefix (e.g. `crew·ABC-123`) — no files, but safe only by convention.
3. Tag each terminal with an env var and inspect it — rejected: Rex listings don't expose env, so
   `list` would need one inspect per session.

## Design (decided)

New file `src/lib/rexAdapter.ts` exporting `rexAdapter: Adapter`, with
`src/lib/rexAdapter.test.ts` modelled on `zellijAdapter.test.ts` (mocked `runWorkspaceCommand`).

**A task owns its whole session (decided by the user).** Stopping a task closes the entire Rex
session, including any panes or tabs the user added to it. The same applies when the agent exits
on its own without the keep-dead opt-in.

**Record store.** One file per task (task id sanitised to `[A-Za-z0-9_-]`; task ids are already
`[a-z0-9-]`, so the mapping is lossless) holding the full session ID and the agent terminal's block
ID (`.initial_windows[0].block_ids[0]` from `rex new --json`). Directory overridable by
`GROUNDCREW_REX_SESSION_DIR` for tests. Same one-file-per-task pattern as zellij's tab-id store, to
avoid read-modify-write races.

**Server not running.** `list` and `close` pass `--autostart=false`. If the server isn't running,
`list` returns `undefined` and `close` returns `{ kind: "unavailable" }`; no stored record is
deleted. `open` lets Rex auto-start the server.

**open(spec)**

1. If a stored record exists for `spec.name` and its session is still in `rex ls`, kill that
   session first (a stale copy of our own), then forget the record. Never kill by label.
2. `rex new <spec.name> -c <spec.cwd> --json -- sh -c <wrapper>`, where the wrapper runs
   `spec.command` in a child shell (not `exec`), then:
   - without `GROUNDCREW_KEEP_DEAD_WINDOWS=1`: `rex session kill "$sid"`, where `$sid` is the
     full session ID read from `REX_BLOCK` before the agent starts, so the session closes itself
     when the agent exits (mirrors tmux `remain-on-exit off`);
   - with it: nothing, so the session lingers as an exited workspace.
3. Parse the session ID and agent block ID; persist them. If parsing fails after the session was
   created, surface an error saying the session exists but is untracked.

**list()**

- `rex ls --json`; on command failure or unparseable output return `undefined`.
- For each stored record whose session is in the listing, emit a `Workspace` named by the stored
  task id (not by the Rex label, which the user may rename).
- Records whose session is absent are stale: delete their files.
- Only when `GROUNDCREW_KEEP_DEAD_WINDOWS=1`: run `rex block ls -s <session> --json` for each
  tracked session; if the agent's block is gone, emit `{ name, state: "exited" }`. If that call
  fails, report the workspace as live. Without the opt-in, skip this check: the wrapper already
  closed the session.

**close(name)**

- No stored record → `{ kind: "missing" }`.
- `rex ls` fails or the server isn't running → `{ kind: "unavailable" }` (can't confirm; don't act).
- Stored session not in the listing → forget the record, `{ kind: "missing" }`.
- Otherwise `rex session kill <full session id>` → forget the record → `{ kind: "closed" }`.
- Abort signals rethrow, as in the other adapters.

**Wiring**

- `WorkspaceKind` and `WorkspaceKindSetting` gain `"rex"`; `WORKSPACE_KIND_SETTINGS` too.
- `HostCapabilities.hasRex` via `which("rex")` in `host.ts`; `HOST_CAPABILITY_BY_KIND.rex`.
- `ADAPTER_LOADER_BY_KIND.rex` lazy-imports `rexAdapter.ts`.
- `resolveAuto` unchanged.
- Docs: `README.md` prerequisites, `docs/configuration.md` `workspaceKind` row and the
  cmux-only notes ("tmux, zellij and rex ignore it"), `docs/troubleshooting.md` Rex section,
  `docs/commands.md` stop wording, `crew.config.example.ts` comment if it lists backends.

## Left to the builder

- Exact `accessHint`: Rex has no CLI "attach"; showing a session in the app is a client action
  (`rex do session.select session_id=…`, needs a client). Pick the most useful concise command
  that works from a plain shell, or return `undefined` if none does. Verify against the real CLI.
- Where the record store lives by default (tmpdir like zellij vs. a durable dir under the user's
  state dir). Rex sessions may outlive a reboot where tmpdir does not; a wiped tmpdir would orphan
  live sessions. Prefer durable unless there's a reason not to.
- Whether the wrapper should use `--shell=none` with `sh -c`, so Rex doesn't run the command
  through the login shell a second time.
- Exact error strings for "session not found" from `rex session kill` and "server not running"
  under `--autostart=false`; verify against the real CLI.
- Exact quoting of `spec.command` inside the wrapper (reuse the repo's shell-quoting helper).

### Builder decisions (verified against rex 1.0.1, API revision 31)

- **`accessHint` returns `undefined`.** `rex do session.select session_id=…` resolves the app
  client on its own, but from a plain shell it fails with `Error: Rex.app is not accepting
  actions. Turn on Remote Control in its Settings under General.` That is a per-user app setting
  (off on the machine this was verified on), so the command is not reliable. The session already shows in Rex's session list under the task
  id, which is the useful pointer.
- **Record store is durable:** `${XDG_STATE_HOME:-~/.local/state}/groundcrew/rex-sessions/`
  (via `xdgStatePath`), overridable by `GROUNDCREW_REX_SESSION_DIR`. Each file is JSON
  `{ taskId, sessionId, blockId }`, validated with zod on read. Files that fail validation are
  skipped by `list` and never deleted there (they are not provably stale); `open` overwrites them.
- **No `--shell=none`.** Probed both. With `--shell=none` the command starts directly, without
  the login shell's environment; with the default it gets the user's login-shell environment. Neither inherits the
  environment of the process that ran `rex new` (a variable set on the `rex new` command line was
  `unset` inside in both modes). The default is closer to a fresh Rex terminal, so agents find
  login-profile PATH entries. Argument vectors pass through unchanged in both modes (a payload
  with `'`, `"` and `$HOME` arrived literally), so the second shell layer costs nothing in
  quoting. The docs tell users that the agent sees Rex's login-shell environment.
- **Error strings.** Server not running under `--autostart=false` (exit 4):
  `Error: no Rex server is running at <socket>, and autostart is disabled` (prefixed with
  `REX_SERVER: ` when the socket comes from that variable); matched case-insensitively on
  `no rex server is running`. Unknown session for `rex session kill` (exit 3):
  `Error: session target "<id>" not found`; matched on that whole string with our full session
  id. A looser `not found` plus id match would catch every kill failure, because the failed
  command line in the error message already contains the id.
- **Quoting.** Without the keep-dead opt-in the wrapper is
  `sid=; [ -n "$REX_BLOCK" ] && sid=$(rex block inspect "$REX_BLOCK" --json | sed -n
  's/^ *"session_id": *"\(session:[^"]*\)".*/\1/p' | head -n 1); sh -c
  <shellSingleQuote(spec.command)>; [ -n "$sid" ] && rex session kill "$sid"`; with it, only the
  `sh -c` part. The kill target is pinned before the agent starts because Rex 1.0.1 lets
  `rex window move --to` move the agent's window into another session: killing by `REX_BLOCK` at
  exit would then close that session, which may be the user's own. The first `session_id` in
  `rex block inspect --json` is the containing session's. Without `REX_BLOCK` nothing is
  inspected (`rex block inspect` with no block picks the focused one) and nothing is killed.
  Verified: inside the new terminal `REX_BLOCK` is that terminal's own block (not the caller's),
  the pinned kill closes the session, and after moving the agent's window into another probe
  session the agent's exit left that session running.
- **Moved windows (known gap).** With the keep-dead opt-in, `list` checks the agent block in our
  session only, so an agent whose window the user moved elsewhere reads as `exited`. Accepted:
  moving the window hands it to the user.
- **`open` with a stored record** lists sessions first (auto-start allowed). If that listing
  fails, `open` throws instead of creating a second session, so the earlier one is never orphaned
  by an overwritten record.
- **`list` reads records before `rex ls`.** Otherwise a record that a concurrent `open` writes
  after the listing snapshot would look stale and be deleted, orphaning a live session.
- **Record write failure after `rex new`** kills the session just created (by its full id) and
  throws, so no session runs untracked.
- **Mid-close races.** If `rex session kill` reports our session not found after `rex ls` showed
  it, the record is forgotten and `close` returns `missing`; if it reports the server stopped,
  `close` returns `unavailable` and keeps the record. Other kill errors are rethrown, as in the
  tmux and zellij adapters.
- **End-to-end check** against the real CLI with throwaway `gc-probe-` sessions: open, list,
  self-close on agent exit, keep-dead `exited` reporting, stale-session replacement on re-open,
  close (`closed`, then `missing`). All probe sessions were killed afterwards.

## Calls made without the user

- Rex is opt-in only; `auto` keeps choosing cmux, else tmux.
- The session label is the task id, so it reads well in Rex's sidebar; identity is the stored ID.
- Exit detection uses the agent's block ID instead of zellij's marker file, because Rex removes an
  exited terminal's block but keeps the session.
- Without the keep-dead opt-in, the wrapper closes the session itself when the agent exits.
- A server that isn't running counts as "couldn't check", never as "no workspaces".
