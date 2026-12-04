import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { deleteEnvironmentVariable, setEnvironmentVariable } from "../testHelpers/env.ts";
import type { RunCommandOptions } from "./commandRunner.ts";
import { rexAdapter } from "./rexAdapter.ts";
import type * as utilModule from "./util.ts";

type RunCommandMock = (
  command: string,
  arguments_: readonly string[],
  options?: RunCommandOptions,
) => string;

const runMock = vi.hoisted(() => vi.fn<RunCommandMock>());

vi.mock(import("./commandRunner.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runCommand: runMock,
    runCommandAsync: runMock as unknown as typeof actual.runCommandAsync,
  };
});

vi.mock(import("./util.ts"), async (importOriginal) => {
  const actual = await importOriginal<typeof utilModule>();
  return {
    ...actual,
    log: vi.fn<typeof actual.log>(),
    debug: vi.fn<typeof actual.debug>(),
  };
});

const SESSION_ID = "session:01a2417a-39bc-79c4-a1a4-fe3f1a4eb1a9";
const BLOCK_ID = "block:01a2417a-39bc-7c0d-96ce-947b930c103d";
const OTHER_SESSION_ID = "session:01a2417a-8770-7802-a707-2f7968833f87";
const OTHER_BLOCK_ID = "block:01a2417a-8770-790c-bb17-ea6e4b141a19";
const USER_SESSION_ID = "session:01a24151-3665-7343-b80a-f2876eea9245";

const NO_SERVER_ERROR = new Error(
  "Command failed: rex\nStderr:\nError: no Rex server is running at /tmp/rex.sock, and autostart is disabled",
);

const spec = {
  name: "team-1",
  cwd: "/work/repo-a-team-1",
  command: "exec claude",
};

const NEW_SESSION_OUTPUT = JSON.stringify({
  session_id: SESSION_ID,
  initial_windows: [{ window_id: "window:1", block_ids: [BLOCK_ID], revision: 1 }],
});

function sessionsJson(sessions: ReadonlyArray<{ id: string; label: string }>): string {
  return JSON.stringify({
    sessions: sessions.map((session) => ({
      session_id: session.id,
      label: session.label,
    })),
  });
}

function blocksJson(blockIds: readonly string[]): string {
  return JSON.stringify({
    blocks: blockIds.map((blockId) => ({ block_id: blockId })),
  });
}

function subcommand(arguments_: readonly string[]): string {
  return arguments_.filter((argument) => !argument.startsWith("--autostart")).join(" ");
}

// Module-scope router so per-call branching stays out of test bodies. Keys are
// subcommand prefixes ("ls", "new", "session kill", "block ls"); a value that
// is an Error is thrown.
function route(responses: Record<string, string | Error>): RunCommandMock {
  return (_command, arguments_) => {
    const invoked = subcommand(arguments_);
    for (const [prefix, response] of Object.entries(responses)) {
      if (invoked.startsWith(prefix)) {
        if (response instanceof Error) {
          throw response;
        }
        return response;
      }
    }
    return "";
  };
}

function aborted(): AbortSignal {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

function callsTo(prefix: string): Array<readonly string[]> {
  return runMock.mock.calls
    .map((call) => call[1])
    .filter((arguments_) => subcommand(arguments_).startsWith(prefix));
}

describe("rex workspace adapter", () => {
  let work: string;
  let sessionDir: string;
  let originalXdgStateHome: string | undefined;

  beforeEach(() => {
    originalXdgStateHome = process.env["XDG_STATE_HOME"];
    runMock.mockReset().mockReturnValue("");
    work = mkdtempSync(path.join(tmpdir(), "rex-adapter-test-"));
    sessionDir = path.join(work, "sessions");
    setEnvironmentVariable("GROUNDCREW_REX_SESSION_DIR", sessionDir);
    deleteEnvironmentVariable("GROUNDCREW_KEEP_DEAD_WINDOWS");
  });

  afterEach(() => {
    deleteEnvironmentVariable("GROUNDCREW_REX_SESSION_DIR");
    deleteEnvironmentVariable("GROUNDCREW_KEEP_DEAD_WINDOWS");
    if (originalXdgStateHome === undefined) {
      deleteEnvironmentVariable("XDG_STATE_HOME");
    } else {
      setEnvironmentVariable("XDG_STATE_HOME", originalXdgStateHome);
    }
    rmSync(work, { recursive: true, force: true });
    vi.resetAllMocks();
  });

  function recordPath(name: string): string {
    return path.join(sessionDir, name);
  }

  function writeRecord(name: string, sessionId = SESSION_ID, blockId = BLOCK_ID): void {
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(recordPath(name), JSON.stringify({ taskId: name, sessionId, blockId }));
  }

  function readRecord(name: string): unknown {
    return JSON.parse(readFileSync(recordPath(name), "utf8"));
  }

  describe("accessHint", () => {
    it("returns undefined because Rex has no shell attach command", () => {
      const actual = rexAdapter.accessHint("team-1");

      expect(actual).toBeUndefined();
    });
  });

  describe("open", () => {
    it("creates a session labelled with the task id and records its ids", async () => {
      runMock.mockImplementation(route({ new: NEW_SESSION_OUTPUT }));

      await rexAdapter.open(spec);

      expect(callsTo("new")).toStrictEqual([
        [
          "new",
          "team-1",
          "--cwd",
          "/work/repo-a-team-1",
          "--json",
          "--",
          "sh",
          "-c",
          `sh -c 'exec claude'; [ -n "$REX_BLOCK" ] && rex session kill "$REX_BLOCK"`,
        ],
      ]);
      expect(readRecord("team-1")).toStrictEqual({
        taskId: "team-1",
        sessionId: SESSION_ID,
        blockId: BLOCK_ID,
      });
    });

    it("leaves the session open after the agent exits when GROUNDCREW_KEEP_DEAD_WINDOWS is 1", async () => {
      setEnvironmentVariable("GROUNDCREW_KEEP_DEAD_WINDOWS", "1");
      runMock.mockImplementation(route({ new: NEW_SESSION_OUTPUT }));

      await rexAdapter.open(spec);

      expect(callsTo("new")[0]?.at(-1)).toBe("sh -c 'exec claude'");
    });

    it("quotes single quotes in the agent command", async () => {
      setEnvironmentVariable("GROUNDCREW_KEEP_DEAD_WINDOWS", "1");
      runMock.mockImplementation(route({ new: NEW_SESSION_OUTPUT }));

      await rexAdapter.open({ ...spec, command: "echo 'hi'" });

      expect(callsTo("new")[0]?.at(-1)).toBe(String.raw`sh -c 'echo '\''hi'\'''`);
    });

    it("lets Rex auto-start the server", async () => {
      runMock.mockImplementation(route({ new: NEW_SESSION_OUTPUT }));

      await rexAdapter.open(spec);

      expect(callsTo("new")[0]).not.toContain("--autostart=false");
    });

    it("kills a still-live stale session from an earlier open before creating a new one", async () => {
      writeRecord("team-1", OTHER_SESSION_ID, OTHER_BLOCK_ID);
      runMock.mockImplementation(
        route({
          ls: sessionsJson([{ id: OTHER_SESSION_ID, label: "team-1" }]),
          new: NEW_SESSION_OUTPUT,
        }),
      );

      await rexAdapter.open(spec);

      expect(callsTo("session kill")).toStrictEqual([["session", "kill", OTHER_SESSION_ID]]);
      expect(readRecord("team-1")).toStrictEqual({
        taskId: "team-1",
        sessionId: SESSION_ID,
        blockId: BLOCK_ID,
      });
    });

    it("never kills by label when the stored session is already gone", async () => {
      writeRecord("team-1", OTHER_SESSION_ID, OTHER_BLOCK_ID);
      runMock.mockImplementation(
        route({
          ls: sessionsJson([{ id: USER_SESSION_ID, label: "team-1" }]),
          new: NEW_SESSION_OUTPUT,
        }),
      );

      await rexAdapter.open(spec);

      expect(callsTo("session kill")).toStrictEqual([]);
      expect(readRecord("team-1")).toMatchObject({ sessionId: SESSION_ID });
    });

    it("fails without creating a session when Rex cannot list sessions for a stored record", async () => {
      writeRecord("team-1", OTHER_SESSION_ID, OTHER_BLOCK_ID);
      runMock.mockImplementation(route({ ls: "not json", new: NEW_SESSION_OUTPUT }));

      await expect(rexAdapter.open(spec)).rejects.toThrow(/could not list Rex sessions/);
      expect(callsTo("new")).toStrictEqual([]);
      expect(readRecord("team-1")).toMatchObject({
        sessionId: OTHER_SESSION_ID,
      });
    });

    it("reports an untracked session when rex new output cannot be parsed", async () => {
      runMock.mockImplementation(route({ new: "{}" }));

      await expect(rexAdapter.open(spec)).rejects.toThrow(
        /Rex created a session for team-1 but groundcrew could not read its id/,
      );
      expect(existsSync(recordPath("team-1"))).toBe(false);
    });

    it("kills the new session and fails when its record cannot be saved", async () => {
      mkdirSync(work, { recursive: true });
      writeFileSync(sessionDir, "a file where the directory should be");
      runMock.mockImplementation(route({ new: NEW_SESSION_OUTPUT }));

      await expect(rexAdapter.open(spec)).rejects.toThrow(
        /could not record Rex session .* for team-1/,
      );
      expect(callsTo("session kill")).toStrictEqual([["session", "kill", SESSION_ID]]);
    });

    it("reports an untracked session when rex new returns no block", async () => {
      runMock.mockImplementation(
        route({
          new: JSON.stringify({
            session_id: SESSION_ID,
            initial_windows: [{ block_ids: [] }],
          }),
        }),
      );

      await expect(rexAdapter.open(spec)).rejects.toThrow(/could not read its id/);
    });

    it("stores records under the XDG state dir by default", async () => {
      deleteEnvironmentVariable("GROUNDCREW_REX_SESSION_DIR");
      setEnvironmentVariable("XDG_STATE_HOME", work);
      runMock.mockImplementation(route({ new: NEW_SESSION_OUTPUT }));

      await rexAdapter.open(spec);

      expect(existsSync(path.join(work, "groundcrew", "rex-sessions", "team-1"))).toBe(true);
    });

    it("sanitises the task id into a record file name", async () => {
      runMock.mockImplementation(route({ new: NEW_SESSION_OUTPUT }));

      await rexAdapter.open({ ...spec, name: "team/1" });

      expect(readRecord("team_1")).toMatchObject({ taskId: "team/1" });
    });
  });

  describe("list", () => {
    it("returns tracked sessions named by task id, ignoring sessions groundcrew did not create", async () => {
      writeRecord("team-1");
      runMock.mockImplementation(
        route({
          ls: sessionsJson([
            { id: SESSION_ID, label: "renamed-by-user" },
            { id: USER_SESSION_ID, label: "team-2" },
          ]),
        }),
      );

      const actual = await rexAdapter.list();

      expect(actual).toStrictEqual([{ name: "team-1" }]);
      expect(callsTo("ls")).toStrictEqual([["--autostart=false", "ls", "--json"]]);
    });

    it("returns an empty list when nothing is tracked", async () => {
      runMock.mockImplementation(
        route({ ls: sessionsJson([{ id: USER_SESSION_ID, label: "x" }]) }),
      );

      const actual = await rexAdapter.list();

      expect(actual).toStrictEqual([]);
    });

    it("forgets records whose session is gone", async () => {
      writeRecord("team-1");
      runMock.mockImplementation(route({ ls: sessionsJson([]) }));

      const actual = await rexAdapter.list();

      expect(actual).toStrictEqual([]);
      expect(existsSync(recordPath("team-1"))).toBe(false);
    });

    it("keeps a record written by a concurrent open after the listing", async () => {
      runMock.mockImplementation((_command, arguments_) => {
        if (subcommand(arguments_).startsWith("ls")) {
          writeRecord("team-1");
          return sessionsJson([]);
        }
        return "";
      });

      const actual = await rexAdapter.list();

      expect(actual).toStrictEqual([]);
      expect(existsSync(recordPath("team-1"))).toBe(true);
    });

    it("skips unreadable record files without deleting them", async () => {
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(recordPath("team-1"), "garbage");
      runMock.mockImplementation(route({ ls: sessionsJson([]) }));

      const actual = await rexAdapter.list();

      expect(actual).toStrictEqual([]);
      expect(existsSync(recordPath("team-1"))).toBe(true);
    });

    it("returns undefined when the server is not running and keeps records", async () => {
      writeRecord("team-1");
      runMock.mockImplementation(route({ ls: NO_SERVER_ERROR }));

      const actual = await rexAdapter.list();

      expect(actual).toBeUndefined();
      expect(existsSync(recordPath("team-1"))).toBe(true);
    });

    it("returns undefined when rex ls output is malformed", async () => {
      writeRecord("team-1");
      runMock.mockImplementation(route({ ls: JSON.stringify({ sessions: [{ label: "x" }] }) }));

      const actual = await rexAdapter.list();

      expect(actual).toBeUndefined();
      expect(existsSync(recordPath("team-1"))).toBe(true);
    });

    it("rethrows when aborted", async () => {
      runMock.mockImplementation(route({ ls: new Error("aborted") }));

      await expect(rexAdapter.list(aborted())).rejects.toThrow("aborted");
    });

    it("skips the exit check without the keep-dead opt-in", async () => {
      writeRecord("team-1");
      runMock.mockImplementation(
        route({ ls: sessionsJson([{ id: SESSION_ID, label: "team-1" }]) }),
      );

      await rexAdapter.list();

      expect(callsTo("block ls")).toStrictEqual([]);
    });

    describe("with GROUNDCREW_KEEP_DEAD_WINDOWS=1", () => {
      beforeEach(() => {
        setEnvironmentVariable("GROUNDCREW_KEEP_DEAD_WINDOWS", "1");
      });

      it("reports a session whose agent block is gone as exited", async () => {
        writeRecord("team-1");
        writeRecord("team-2", OTHER_SESSION_ID, OTHER_BLOCK_ID);
        runMock.mockImplementation((_command, arguments_) => {
          const invoked = subcommand(arguments_);
          if (invoked.startsWith("ls")) {
            return sessionsJson([
              { id: SESSION_ID, label: "team-1" },
              { id: OTHER_SESSION_ID, label: "team-2" },
            ]);
          }
          return invoked.includes(SESSION_ID) ? blocksJson([]) : blocksJson([OTHER_BLOCK_ID]);
        });

        const actual = await rexAdapter.list();

        expect(actual).toStrictEqual([{ name: "team-1", state: "exited" }, { name: "team-2" }]);
        expect(callsTo("block ls")).toContainEqual([
          "--autostart=false",
          "block",
          "ls",
          "--session",
          SESSION_ID,
          "--json",
        ]);
      });

      it("reports the workspace as live when the block check fails", async () => {
        writeRecord("team-1");
        runMock.mockImplementation(
          route({
            ls: sessionsJson([{ id: SESSION_ID, label: "team-1" }]),
            "block ls": new Error("boom"),
          }),
        );

        const actual = await rexAdapter.list();

        expect(actual).toStrictEqual([{ name: "team-1" }]);
      });

      it("reports the workspace as live when block output is malformed", async () => {
        writeRecord("team-1");
        runMock.mockImplementation(
          route({
            ls: sessionsJson([{ id: SESSION_ID, label: "team-1" }]),
            "block ls": "nope",
          }),
        );

        const actual = await rexAdapter.list();

        expect(actual).toStrictEqual([{ name: "team-1" }]);
      });

      it("rethrows when the block check is aborted", async () => {
        writeRecord("team-1");
        const signal = new AbortController();
        runMock.mockImplementation((_command, arguments_) => {
          if (subcommand(arguments_).startsWith("ls")) {
            return sessionsJson([{ id: SESSION_ID, label: "team-1" }]);
          }
          signal.abort();
          throw new Error("aborted");
        });

        await expect(rexAdapter.list(signal.signal)).rejects.toThrow("aborted");
      });
    });
  });

  describe("close", () => {
    it("returns missing without calling rex when nothing is tracked", async () => {
      const actual = await rexAdapter.close("team-1");

      expect(actual).toStrictEqual({ kind: "missing" });
      expect(runMock).not.toHaveBeenCalled();
    });

    it("kills the stored session by full id and forgets it", async () => {
      writeRecord("team-1");
      runMock.mockImplementation(
        route({ ls: sessionsJson([{ id: SESSION_ID, label: "team-1" }]) }),
      );

      const actual = await rexAdapter.close("team-1");

      expect(actual).toStrictEqual({ kind: "closed" });
      expect(callsTo("session kill")).toStrictEqual([
        ["--autostart=false", "session", "kill", SESSION_ID],
      ]);
      expect(existsSync(recordPath("team-1"))).toBe(false);
    });

    it("returns missing and forgets the record when the session is gone", async () => {
      writeRecord("team-1");
      runMock.mockImplementation(
        route({ ls: sessionsJson([{ id: USER_SESSION_ID, label: "team-1" }]) }),
      );

      const actual = await rexAdapter.close("team-1");

      expect(actual).toStrictEqual({ kind: "missing" });
      expect(callsTo("session kill")).toStrictEqual([]);
      expect(existsSync(recordPath("team-1"))).toBe(false);
    });

    it("returns unavailable and keeps the record when the server is not running", async () => {
      writeRecord("team-1");
      runMock.mockImplementation(route({ ls: NO_SERVER_ERROR }));

      const actual = await rexAdapter.close("team-1");

      expect(actual).toStrictEqual({
        kind: "unavailable",
        error: NO_SERVER_ERROR,
      });
      expect(existsSync(recordPath("team-1"))).toBe(true);
    });

    it("returns unavailable when rex ls output is malformed", async () => {
      writeRecord("team-1");
      runMock.mockImplementation(route({ ls: "not json" }));

      const actual = await rexAdapter.close("team-1");

      expect(actual).toStrictEqual({ kind: "unavailable" });
      expect(existsSync(recordPath("team-1"))).toBe(true);
    });

    it("returns missing when the session ends between listing and killing", async () => {
      writeRecord("team-1");
      runMock.mockImplementation(
        route({
          ls: sessionsJson([{ id: SESSION_ID, label: "team-1" }]),
          "session kill": new Error(`Error: session target "${SESSION_ID}" not found`),
        }),
      );

      const actual = await rexAdapter.close("team-1");

      expect(actual).toStrictEqual({ kind: "missing" });
      expect(existsSync(recordPath("team-1"))).toBe(false);
    });

    it("returns unavailable when the server stops between listing and killing", async () => {
      writeRecord("team-1");
      runMock.mockImplementation(
        route({
          ls: sessionsJson([{ id: SESSION_ID, label: "team-1" }]),
          "session kill": NO_SERVER_ERROR,
        }),
      );

      const actual = await rexAdapter.close("team-1");

      expect(actual).toStrictEqual({
        kind: "unavailable",
        error: NO_SERVER_ERROR,
      });
      expect(existsSync(recordPath("team-1"))).toBe(true);
    });

    it("rethrows unexpected kill errors", async () => {
      writeRecord("team-1");
      runMock.mockImplementation(
        route({
          ls: sessionsJson([{ id: SESSION_ID, label: "team-1" }]),
          "session kill": new Error("boom"),
        }),
      );

      await expect(rexAdapter.close("team-1")).rejects.toThrow("boom");
      expect(existsSync(recordPath("team-1"))).toBe(true);
    });

    it("rethrows when aborted during listing", async () => {
      writeRecord("team-1");
      runMock.mockImplementation(route({ ls: new Error("aborted") }));

      await expect(rexAdapter.close("team-1", aborted())).rejects.toThrow("aborted");
    });

    it("rethrows when aborted during the kill", async () => {
      writeRecord("team-1");
      const signal = new AbortController();
      runMock.mockImplementation((_command, arguments_) => {
        if (subcommand(arguments_).startsWith("ls")) {
          return sessionsJson([{ id: SESSION_ID, label: "team-1" }]);
        }
        signal.abort();
        throw new Error(`session target "${SESSION_ID}" not found`);
      });

      await expect(rexAdapter.close("team-1", signal.signal)).rejects.toThrow("not found");
    });
  });
});
