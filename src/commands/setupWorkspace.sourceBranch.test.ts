import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type * as nodeFs from "node:fs";
import { ensureClearance, type SafehouseCmuxIntegration } from "@clipboard-health/clearance";
import { makeCmuxConfig } from "../testHelpers/cmuxConfig.ts";
import { makeLocalConfig } from "../testHelpers/localConfig.ts";
import { adapterRegistry } from "../lib/adapters/registry.ts";
import { createBoard, type Board } from "../lib/board.ts";
import { buildSources } from "../lib/buildSources.ts";
import type { RunCommandOptions } from "../lib/commandRunner.ts";
import { loadConfig, type ResolvedConfig } from "../lib/config.ts";
import { detectHostCapabilities, type HostCapabilities } from "../lib/host.ts";
import { recordRunState } from "../lib/runState.ts";
import type { BoardState, Issue } from "../lib/taskSource.ts";
import { canonicalLinearIssue } from "../lib/testing/canonicalFixtures.ts";
import type * as utilModule from "../lib/util.ts";
import { type WorktreeEntry, worktrees } from "../lib/worktrees.ts";
import { safehouseCmuxIntegrationFixture } from "../testHelpers/safehouseCmuxIntegration.ts";
import { emptyTeardownResult } from "../testHelpers/teardownResult.ts";
import { setupWorkspace, setupWorkspaceCli } from "./setupWorkspace.ts";

interface NodeFsMock extends Omit<
  typeof nodeFs,
  "existsSync" | "mkdtempSync" | "rmSync" | "writeFileSync"
> {
  existsSync: ReturnType<typeof vi.fn<typeof existsSync>>;
  mkdtempSync: ReturnType<typeof vi.fn<typeof mkdtempSync>>;
  rmSync: ReturnType<typeof vi.fn<typeof rmSync>>;
  writeFileSync: ReturnType<typeof vi.fn<typeof writeFileSync>>;
}

const resolveSafehouseCmuxIntegrationMock = vi.hoisted(() =>
  vi.fn<() => SafehouseCmuxIntegration>(),
);

vi.mock("node:fs", async (importOriginal): Promise<NodeFsMock> => {
  const actual = await importOriginal<typeof nodeFs>();
  return {
    ...actual,
    existsSync: vi.fn<typeof existsSync>().mockReturnValue(true),
    mkdtempSync: vi.fn<typeof mkdtempSync>(),
    rmSync: vi.fn<typeof rmSync>(),
    writeFileSync: vi.fn<typeof writeFileSync>(),
  };
});
vi.mock(import("../lib/config.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, loadConfig: vi.fn<typeof loadConfig>() };
});
vi.mock(import("../lib/host.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, detectHostCapabilities: vi.fn<typeof detectHostCapabilities>() };
});
vi.mock(import("@clipboard-health/clearance"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    ensureClearance: vi.fn<typeof ensureClearance>(),
    resolveSafehouseCmuxIntegration: resolveSafehouseCmuxIntegrationMock,
  };
});
type RunCommandMock = (
  command: string,
  arguments_: readonly string[],
  options?: RunCommandOptions,
) => string;

const runCommandMock = vi.hoisted(() => vi.fn<RunCommandMock>());

vi.mock(import("../lib/commandRunner.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runCommand: runCommandMock,
    runCommandAsync: runCommandMock as unknown as typeof actual.runCommandAsync,
  };
});
vi.mock(import("../lib/runState.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, recordRunState: vi.fn<typeof recordRunState>() };
});
vi.mock(import("../lib/util.ts"), async (importOriginal) => {
  const actual = await importOriginal<typeof utilModule>();
  return {
    ...actual,
    log: vi.fn<typeof actual.log>(),
    debug: vi.fn<typeof actual.debug>(),
    writeError: vi.fn<typeof actual.writeError>(),
  };
});
vi.mock(import("../lib/worktrees.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    worktrees: {
      ...actual.worktrees,
      create: vi.fn<typeof actual.worktrees.create>(),
      teardown: vi.fn<typeof actual.worktrees.teardown>(),
      findByTask: vi.fn<typeof actual.worktrees.findByTask>(),
      predictedEntry: vi.fn<typeof actual.worktrees.predictedEntry>(),
    },
  };
});
vi.mock(import("../lib/board.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, createBoard: vi.fn<typeof actual.createBoard>() };
});
vi.mock(import("../lib/buildSources.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, buildSources: vi.fn<typeof actual.buildSources>() };
});

const mkdtempMock = vi.mocked(mkdtempSync);
const loadConfigMock = vi.mocked(loadConfig);
const detectHostMock = vi.mocked(detectHostCapabilities);
const ensureClearanceMock = vi.mocked(ensureClearance);
const recordRunStateMock = vi.mocked(recordRunState);
const createBoardMock = vi.mocked(createBoard);
const buildSourcesMock = vi.mocked(buildSources);
const createMock = vi.mocked(worktrees.create);
const teardownMock = vi.mocked(worktrees.teardown);
const findByTaskMock = vi.mocked(worktrees.findByTask);
const predictedEntryMock = vi.mocked(worktrees.predictedEntry);

const SOURCE_BRANCH = "alice/team-1-fix-login";

function host(): HostCapabilities {
  return {
    hasSafehouse: true,
    hasSbx: false,
    hasCmux: true,
    hasTmux: false,
    hasZellij: false,
    hasRex: false,
    isMacOS: true,
    isLinux: false,
    isSafehouseSupported: true,
    isSdxSupported: true,
  };
}

function hostEntry(): WorktreeEntry {
  return {
    repository: "repo-a",
    task: "team-1",
    branchName: SOURCE_BRANCH,
    dir: "/work/repo-a-team-1",
    kind: "host",
  };
}

function makeConfig(): ResolvedConfig {
  return {
    sources: [],
    defaults: { hooks: {} },
    git: { remote: "origin", defaultBranch: "main", useTaskSourceBranchName: true },
    workspace: {
      projectDir: "/work",
      knownRepositories: ["repo-a"],
      repositories: [{ name: "repo-a" }],
    },
    orchestrator: {
      maximumInProgress: 4,
      pollIntervalMilliseconds: 1000,
      sessionLimitPercentage: 85,
    },
    agents: {
      default: "claude",
      definitions: { claude: { cmd: "claude --auto", color: "#fff" } },
    },
    prompts: { initial: "Begin {{task}} ({{title}}) in {{worktree}}\n{{description}}" },
    workspaceKind: "auto",
    cmux: makeCmuxConfig(),
    local: makeLocalConfig(),
    logging: { file: "/tmp/groundcrew-test.log" },
  };
}

function fakeBoard(resolvedIssue: Issue): Board {
  return {
    verify: vi.fn<() => Promise<void>>().mockResolvedValue(),
    fetch: vi.fn<() => Promise<BoardState>>(),
    resolveOne: vi
      .fn<(id: string) => Promise<Issue | undefined>>()
      .mockResolvedValue(resolvedIssue),
    markInProgress: vi.fn<(issue: Issue) => Promise<void>>().mockResolvedValue(),
    markInReview: vi.fn<Board["markInReview"]>().mockResolvedValue({ outcome: "applied" }),
    markDone: vi.fn<Board["markDone"]>().mockResolvedValue({ outcome: "applied" }),
  };
}

describe("setupWorkspace task-source branch name", () => {
  afterAll(async () => {
    await adapterRegistry;
  });

  beforeEach(() => {
    detectHostMock.mockResolvedValue(host());
    createMock.mockImplementation(async () => hostEntry());
    findByTaskMock.mockReturnValue([]);
    predictedEntryMock.mockResolvedValue({
      branchName: SOURCE_BRANCH,
      worktreeDir: "/work/repo-a-team-1",
    });
    ensureClearanceMock.mockResolvedValue({
      logPath: "/tmp/clearance/clearance.log",
      pidPath: "/tmp/clearance/clearance.pid",
      port: 19_999,
      status: "already-running",
    });
    resolveSafehouseCmuxIntegrationMock.mockReturnValue(safehouseCmuxIntegrationFixture());
    mkdtempMock.mockReturnValue("/tmp/groundcrew-team-1-x");
    runCommandMock.mockImplementation((cmd, arguments_) =>
      cmd === "cmux" && arguments_.includes("new-workspace")
        ? JSON.stringify({ ref: "workspace:42" })
        : "",
    );
    teardownMock.mockResolvedValue(emptyTeardownResult());
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it("passes the source branch name to worktree prediction and creation", async () => {
    const config = makeConfig();

    await setupWorkspace(config, {
      task: "team-1",
      repository: "repo-a",
      agent: "claude",
      sourceBranchName: SOURCE_BRANCH,
      details: { title: "Test Title", description: "Body" },
    });

    expect(predictedEntryMock).toHaveBeenCalledWith(config, "repo-a", "team-1", {
      sourceBranchName: SOURCE_BRANCH,
    });
    expect(createMock).toHaveBeenCalledWith(
      config,
      expect.objectContaining({ sourceBranchName: SOURCE_BRANCH }),
    );
    expect(recordRunStateMock.mock.calls.map(([input]) => input.state)).toStrictEqual([
      expect.objectContaining({ state: "provisioning", branchName: SOURCE_BRANCH }),
      expect.objectContaining({ state: "running", branchName: SOURCE_BRANCH }),
    ]);
  });

  it("records an adopted source-named branch so teardown keeps it", async () => {
    const config = makeConfig();
    createMock.mockImplementation(async () => ({ ...hostEntry(), adoptedBranch: true }));

    await setupWorkspace(config, {
      task: "team-1",
      repository: "repo-a",
      agent: "claude",
      sourceBranchName: SOURCE_BRANCH,
      details: { title: "Test Title", description: "Body" },
    });

    expect(recordRunStateMock.mock.calls.at(-1)?.[0].state).toMatchObject({
      state: "running",
      branchName: SOURCE_BRANCH,
      adoptedBranch: true,
    });
  });

  it("predicts the failed-launch branch from the source branch name", async () => {
    const config = makeConfig();
    createMock.mockRejectedValue(new Error("worktree add failed"));

    await expect(
      setupWorkspace(config, {
        task: "team-1",
        repository: "repo-a",
        agent: "claude",
        sourceBranchName: SOURCE_BRANCH,
        details: { title: "Test Title", description: "Body" },
      }),
    ).rejects.toThrow("worktree add failed");

    expect(predictedEntryMock).toHaveBeenLastCalledWith(config, "repo-a", "team-1", {
      sourceBranchName: SOURCE_BRANCH,
    });
    expect(recordRunStateMock.mock.calls.at(-1)?.[0].state).toMatchObject({
      state: "failed-to-launch",
      branchName: SOURCE_BRANCH,
    });
  });

  it("forwards the resolved task's branch name from `crew setup`", async () => {
    loadConfigMock.mockResolvedValue(makeConfig());
    buildSourcesMock.mockResolvedValue([]);
    createBoardMock.mockReturnValue(
      fakeBoard(
        canonicalLinearIssue({
          naturalId: "team-1",
          repository: "repo-a",
          agent: "claude",
          branchName: SOURCE_BRANCH,
        }),
      ),
    );

    await setupWorkspaceCli("team-1");

    expect(createMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sourceBranchName: SOURCE_BRANCH }),
    );
  });
});
