/**
 * Rex Workspace backend. Each task runs in its own Rex session, labelled with
 * the task id, so it shows in Rex's session list. Rex can't paint status
 * pills or panel titles, so `open` silently drops `spec.status` and
 * `spec.displayName`.
 *
 * Rex quirks shape this adapter:
 *   1. Labels are not unique and `rex ls` mixes the user's own sessions with
 *      groundcrew's. So `open` records the full session id Rex returns, and
 *      `list`/`close` act only on recorded ids, never on a label match.
 *   2. A session outlives its terminals: when the agent exits, its block
 *      disappears but the session stays. So the launch wrapper kills the
 *      session it started in, by full id, when the agent exits, unless the user opted into keeping dead
 *      workspaces, in which case `list` reports a session whose agent block is
 *      gone as exited.
 *   3. Every rex command auto-starts a missing server. `list` and `close` pass
 *      `--autostart=false` so a stopped server reads as "couldn't check"
 *      rather than as an empty server with no workspaces.
 */

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import { shellSingleQuote } from "./shell.ts";
import { debug, errorMessage, readEnvironmentVariable } from "./util.ts";
import {
  type Adapter,
  isSignalAborted,
  runWorkspaceCommand,
  type Workspace,
  type WorkspaceCloseResult,
} from "./workspaceAdapter.ts";
import { xdgStatePath } from "./xdg.ts";

const REX = "rex";
const NO_AUTOSTART = "--autostart=false";

export const rexAdapter: Adapter = {
  async open(spec, signal) {
    await killStaleSession(spec.name, signal);
    const output = await runWorkspaceCommand(
      REX,
      ["new", spec.name, "--cwd", spec.cwd, "--json", "--", "sh", "-c", agentWrapper(spec.command)],
      signal,
    );
    const created = parseNewSession(output);
    if (created === undefined) {
      throw new Error(
        `Rex created a session for ${spec.name} but groundcrew could not read its id, so the session is untracked; close it in Rex by hand. rex new printed: ${output}`,
      );
    }
    const record: SessionRecord = { taskId: spec.name, ...created };
    try {
      rememberSession(record);
    } catch (error) {
      // An unrecorded session would be invisible to list and close; end it.
      await killSession({
        sessionId: record.sessionId,
        isAutostartAllowed: true,
        signal,
      });
      throw new Error(
        `groundcrew could not record Rex session ${record.sessionId} for ${spec.name}, so it closed the session: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    // Rex can't paint status pills; spec.status is silently dropped.
  },
  async list(signal) {
    // Read records before listing: a record written by a concurrent `open`
    // after the listing would otherwise look stale and be deleted.
    const records = readAllRecords();
    const listing = await listSessionIds({ isAutostartAllowed: false, signal });
    if (listing.kind === "unavailable") {
      return undefined;
    }
    const live: SessionRecord[] = [];
    for (const record of records) {
      if (listing.sessionIds.has(record.sessionId)) {
        live.push(record);
      } else {
        forgetSession(record.taskId);
      }
    }
    if (!shouldKeepDeadSessions()) {
      // The launch wrapper closes the session when the agent exits.
      return live.map((record) => ({ name: record.taskId }));
    }
    return await Promise.all(live.map(async (record) => await workspaceState(record, signal)));
  },
  async close(name, signal) {
    const record = lookupSession(name);
    if (record === undefined) {
      return { kind: "missing" };
    }
    const listing = await listSessionIds({ isAutostartAllowed: false, signal });
    if (listing.kind === "unavailable") {
      return unavailable(listing.error);
    }
    if (!listing.sessionIds.has(record.sessionId)) {
      forgetSession(name);
      return { kind: "missing" };
    }
    try {
      await killSession({
        sessionId: record.sessionId,
        isAutostartAllowed: false,
        signal,
      });
    } catch (error) {
      if (isSignalAborted(signal)) {
        throw error;
      }
      if (isServerNotRunningError(error)) {
        return { kind: "unavailable", error };
      }
      if (!isSessionNotFoundError(error, record.sessionId)) {
        throw error;
      }
      forgetSession(name);
      return { kind: "missing" };
    }
    forgetSession(name);
    return { kind: "closed" };
  },
  accessHint(_name) {
    // Rex has no attach command; showing a session is a Rex app action that
    // only works with the app's Remote Control setting on. The session is
    // already in Rex's session list, labelled with the task id.
    return undefined;
  },
};

interface SessionRecord {
  taskId: string;
  sessionId: string;
  /** The agent terminal's block; gone once the agent exits. */
  blockId: string;
}

type SessionListing =
  | { kind: "ok"; sessionIds: Set<string> }
  | { kind: "unavailable"; error?: unknown };

function shouldKeepDeadSessions(): boolean {
  return readEnvironmentVariable("GROUNDCREW_KEEP_DEAD_WINDOWS") === "1";
}

/**
 * The agent command ends in `exec <agent>`, so it runs in a child shell: an
 * inline `exec` would replace the wrapper and skip the cleanup after it.
 *
 * The kill target is the full session id read from `REX_BLOCK` before the
 * agent starts. Killing by `REX_BLOCK` itself would resolve to whichever
 * session holds the block at exit, and the user can move the agent's window
 * into one of their own sessions with `rex window move --to`. The first
 * `session_id` in `rex block inspect --json` is the containing session's.
 * Outside Rex `REX_BLOCK` is unset and nothing is killed: `rex block inspect`
 * without a block would pick the focused one.
 */
const PIN_SESSION = String.raw`sid=; [ -n "$REX_BLOCK" ] && sid=$(rex block inspect "$REX_BLOCK" --json | sed -n 's/^ *"session_id": *"\(session:[^"]*\)".*/\1/p' | head -n 1)`;

function agentWrapper(command: string): string {
  const runAgent = `sh -c ${shellSingleQuote(command)}`;
  if (shouldKeepDeadSessions()) {
    return runAgent;
  }
  return `${PIN_SESSION}; ${runAgent}; [ -n "$sid" ] && rex session kill "$sid"`;
}

async function killStaleSession(name: string, signal?: AbortSignal): Promise<void> {
  const record = lookupSession(name);
  if (record === undefined) {
    return;
  }
  const listing = await listSessionIds({ isAutostartAllowed: true, signal });
  if (listing.kind === "unavailable") {
    throw new Error(
      `groundcrew could not list Rex sessions to check for an earlier session of ${name} (${record.sessionId}); not opening a second one.`,
      { cause: listing.error },
    );
  }
  if (listing.sessionIds.has(record.sessionId)) {
    await killSession({
      sessionId: record.sessionId,
      isAutostartAllowed: true,
      signal,
    });
  }
  forgetSession(name);
}

async function listSessionIds(arguments_: {
  isAutostartAllowed: boolean;
  signal?: AbortSignal | undefined;
}): Promise<SessionListing> {
  const { isAutostartAllowed, signal } = arguments_;
  let output: string;
  try {
    output = await runWorkspaceCommand(
      REX,
      withAutostart(isAutostartAllowed, ["ls", "--json"]),
      signal,
    );
  } catch (error) {
    if (isSignalAborted(signal)) {
      throw error;
    }
    debug(`rex ls failed: ${errorMessage(error)}`);
    return { kind: "unavailable", error };
  }
  const parsed = sessionListSchema.safeParse(parseJson(output));
  if (!parsed.success) {
    debug(`rex ls returned unexpected output: ${output}`);
    return { kind: "unavailable" };
  }
  return {
    kind: "ok",
    sessionIds: new Set(parsed.data.sessions.map((session) => session.session_id)),
  };
}

async function killSession(arguments_: {
  sessionId: string;
  isAutostartAllowed: boolean;
  signal?: AbortSignal | undefined;
}): Promise<void> {
  const { sessionId, isAutostartAllowed, signal } = arguments_;
  // Always the full id: rex also matches labels and id suffixes.
  await runWorkspaceCommand(
    REX,
    withAutostart(isAutostartAllowed, ["session", "kill", sessionId]),
    signal,
  );
}

async function workspaceState(record: SessionRecord, signal?: AbortSignal): Promise<Workspace> {
  const live = { name: record.taskId };
  let output: string;
  try {
    output = await runWorkspaceCommand(
      REX,
      [NO_AUTOSTART, "block", "ls", "--session", record.sessionId, "--json"],
      signal,
    );
  } catch (error) {
    if (isSignalAborted(signal)) {
      throw error;
    }
    debug(`rex block ls for ${record.taskId} failed: ${errorMessage(error)}`);
    return live;
  }
  const parsed = blockListSchema.safeParse(parseJson(output));
  if (!parsed.success) {
    debug(`rex block ls for ${record.taskId} returned unexpected output: ${output}`);
    return live;
  }
  const hasAgentBlock = parsed.data.blocks.some((block) => block.block_id === record.blockId);
  return hasAgentBlock ? live : { name: record.taskId, state: "exited" };
}

function withAutostart(isAutostartAllowed: boolean, arguments_: readonly string[]): string[] {
  return isAutostartAllowed ? [...arguments_] : [NO_AUTOSTART, ...arguments_];
}

function unavailable(error: unknown): WorkspaceCloseResult {
  return error === undefined ? { kind: "unavailable" } : { kind: "unavailable", error };
}

function isServerNotRunningError(error: unknown): boolean {
  // rex 1.0.1: "no Rex server is running at <socket>, and autostart is disabled".
  return errorMessage(error).toLowerCase().includes("no rex server is running");
}

function isSessionNotFoundError(error: unknown, sessionId: string): boolean {
  // rex 1.0.1 stderr, exit status 3. Matched whole: the failed command line
  // in the message already contains our id, so any other "not found" would
  // otherwise read as our session being gone.
  return errorMessage(error).includes(`session target "${sessionId}" not found`);
}

// --- rex JSON output ----------------------------------------------------------

const sessionListSchema = z.object({
  sessions: z.array(z.object({ session_id: z.string().min(1) })),
});

const blockListSchema = z.object({
  blocks: z.array(z.object({ block_id: z.string().min(1) })),
});

// The agent terminal is the first block of the first window `rex new` made.
const newSessionSchema = z.object({
  session_id: z.string().min(1),
  initial_windows: z.tuple(
    [z.object({ block_ids: z.tuple([z.string().min(1)], z.string()) })],
    z.unknown(),
  ),
});

function parseNewSession(output: string): Omit<SessionRecord, "taskId"> | undefined {
  const parsed = newSessionSchema.safeParse(parseJson(output));
  if (!parsed.success) {
    return undefined;
  }
  const [agentWindow] = parsed.data.initial_windows;
  const [blockId] = agentWindow.block_ids;
  return { sessionId: parsed.data.session_id, blockId };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// --- task id -> session record (one file per task) ---------------------------

const sessionRecordSchema = z.object({
  taskId: z.string().min(1),
  sessionId: z.string().min(1),
  blockId: z.string().min(1),
});

// Durable rather than tmpdir: Rex sessions can outlive a reboot, and a wiped
// record would orphan a live session. One file per task (rather than a shared
// map) avoids a read-modify-write that concurrent open/close calls could lose.
// Overridable via env so tests can isolate it.
function sessionRecordDir(): string {
  return (
    readEnvironmentVariable("GROUNDCREW_REX_SESSION_DIR") ??
    xdgStatePath("groundcrew", "rex-sessions")
  );
}

function sessionRecordPath(name: string): string {
  return path.join(sessionRecordDir(), name.replaceAll(/[^a-zA-Z0-9_-]/g, "_"));
}

function rememberSession(record: SessionRecord): void {
  mkdirSync(sessionRecordDir(), { recursive: true });
  writeFileSync(sessionRecordPath(record.taskId), JSON.stringify(record));
}

function lookupSession(name: string): SessionRecord | undefined {
  return readRecordFile(sessionRecordPath(name));
}

function readAllRecords(): SessionRecord[] {
  let fileNames: string[];
  try {
    fileNames = readdirSync(sessionRecordDir());
  } catch {
    return [];
  }
  const records: SessionRecord[] = [];
  for (const fileName of fileNames) {
    const record = readRecordFile(path.join(sessionRecordDir(), fileName));
    if (record === undefined) {
      debug(`rex: ignoring unreadable session record ${fileName}`);
    } else {
      records.push(record);
    }
  }
  return records;
}

function readRecordFile(filePath: string): SessionRecord | undefined {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
  const parsed = sessionRecordSchema.safeParse(parseJson(text));
  return parsed.success ? parsed.data : undefined;
}

function forgetSession(name: string): void {
  rmSync(sessionRecordPath(name), { force: true });
}
