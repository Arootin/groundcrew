import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  deleteEnvironmentVariable,
  setEnvironmentVariable,
  snapshotEnvironmentVariables,
} from "../testHelpers/env.ts";
import type { ResolvedConfig } from "./config.ts";

interface ConfigModule {
  loadConfig: () => Promise<Readonly<ResolvedConfig>>;
}

async function loadFreshConfig(): Promise<ConfigModule> {
  vi.resetModules();
  return await import("./config.ts");
}

// Takes `git` untyped so a test can feed values the `Config` type rejects,
// the way a hand-written JS config file could.
function writeConfigWithGit(dir: string, git: Record<string, unknown>): string {
  const configPath = path.join(dir, `config-${Math.random().toString(36).slice(2)}.ts`);
  const config = {
    workspace: { projectDir: dir, knownRepositories: ["repo-a"] },
    agents: { definitions: { claude: {} } },
    git,
  };
  writeFileSync(configPath, `export default ${JSON.stringify(config, undefined, 2)};\n`);
  return configPath;
}

describe("loadConfig git.useTaskSourceBranchName", () => {
  const originalEnvironment = snapshotEnvironmentVariables();
  const ENV_KEYS = ["GROUNDCREW_CONFIG", "HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME"] as const;
  let temporary: string;

  beforeEach(() => {
    temporary = mkdtempSync(path.join(tmpdir(), "groundcrew-config-git-"));
    for (const key of ENV_KEYS) {
      deleteEnvironmentVariable(key);
    }
    setEnvironmentVariable("XDG_CONFIG_HOME", path.join(temporary, "xdg-config"));
    setEnvironmentVariable("XDG_STATE_HOME", path.join(temporary, "xdg-state"));
    vi.spyOn(process, "cwd").mockReturnValue(temporary);
  });

  afterEach(() => {
    rmSync(temporary, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      const original = originalEnvironment[key];
      if (original === undefined) {
        deleteEnvironmentVariable(key);
      } else {
        setEnvironmentVariable(key, original);
      }
    }
    vi.restoreAllMocks();
  });

  it("is omitted by default", async () => {
    setEnvironmentVariable("GROUNDCREW_CONFIG", writeConfigWithGit(temporary, {}));
    const { loadConfig } = await loadFreshConfig();

    const actual = await loadConfig();

    expect(actual.git).not.toHaveProperty("useTaskSourceBranchName");
  });

  it("resolves an explicit true", async () => {
    setEnvironmentVariable(
      "GROUNDCREW_CONFIG",
      writeConfigWithGit(temporary, { useTaskSourceBranchName: true }),
    );
    const { loadConfig } = await loadFreshConfig();

    const actual = await loadConfig();

    expect(actual.git.useTaskSourceBranchName).toBe(true);
  });

  it("drops any value other than a literal true", async () => {
    setEnvironmentVariable(
      "GROUNDCREW_CONFIG",
      writeConfigWithGit(temporary, { useTaskSourceBranchName: "yes" }),
    );
    const { loadConfig } = await loadFreshConfig();

    const actual = await loadConfig();

    expect(actual.git).not.toHaveProperty("useTaskSourceBranchName");
  });
});
