// Workspace tests cover the rest of ensureAgentWorkspace: expired
// setup-state clearing, legacy/memory/git-backed completion detection,
// optional-bootstrap-file skipping, and bootstrap-pending reporting;
// loadWorkspaceBootstrapFiles (file discovery/content loading); and
// filterBootstrapFilesForSession (session-scoped filtering). Default-
// workspace-dir resolution and the first half of ensureAgentWorkspace
// (registration/seeding, Doctor gating, re-seed refusal, attestation
// survival) live in workspace.test.ts.
import syncFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { makeTempWorkspace, writeWorkspaceFile } from "../test-helpers/workspace.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { resetLegacyWorkspaceStateCheckForTest } from "./workspace-legacy-state.test-support.js";
import { mergeWorkspaceSetupState, readWorkspaceStateSnapshot } from "./workspace-state-store.js";
import {
  DEFAULT_AGENTS_FILENAME,
  DEFAULT_BOOTSTRAP_FILENAME,
  DEFAULT_IDENTITY_FILENAME,
  DEFAULT_MEMORY_FILENAME,
  DEFAULT_SOUL_FILENAME,
  DEFAULT_USER_FILENAME,
  ensureAgentWorkspace,
  filterBootstrapFilesForSession,
  isWorkspaceBootstrapPending,
  loadWorkspaceBootstrapFiles,
  resolveWorkspaceBootstrapStatus,
  sanitizeIdentityPathSegment,
  type WorkspaceBootstrapFile,
} from "./workspace.js";

const LEGACY_HEARTBEAT_FILENAME = "HEARTBEAT.md";
let testState: OpenClawTestState | undefined;

beforeEach(async () => {
  resetLegacyWorkspaceStateCheckForTest();
  testState = await createOpenClawTestState({
    layout: "state-only",
    prefix: "openclaw-workspace-state-",
  });
});

afterEach(async () => {
  closeOpenClawStateDatabaseForTest();
  resetLegacyWorkspaceStateCheckForTest();
  await testState?.cleanup();
  testState = undefined;
});

async function readWorkspaceState(dir: string): Promise<{
  version: number;
  bootstrapSeededAt?: string;
  setupCompletedAt?: string;
}> {
  return readWorkspaceStateSnapshot(dir).setup;
}

async function expectPathMissing(filePath: string): Promise<void> {
  await expect(fs.access(filePath)).rejects.toHaveProperty("code", "ENOENT");
}

function expectSubagentAllowedBootstrapNames(files: WorkspaceBootstrapFile[]) {
  const names = files.map((file) => file.name);
  expect(names).toStrictEqual(["AGENTS.md"]);
}

function expectCronAllowedBootstrapNames(files: WorkspaceBootstrapFile[]) {
  const names = files.map((file) => file.name);
  expect(names).toStrictEqual(["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"]);
}

describe("ensureAgentWorkspace", () => {
  it("skips configured optional bootstrap files without skipping required files", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");

    await ensureAgentWorkspace({
      dir: tempDir,
      ensureBootstrapFiles: true,
      skipOptionalBootstrapFiles: [
        DEFAULT_SOUL_FILENAME,
        DEFAULT_IDENTITY_FILENAME,
        DEFAULT_USER_FILENAME,
        LEGACY_HEARTBEAT_FILENAME,
      ],
    });

    await expect(fs.access(path.join(tempDir, DEFAULT_AGENTS_FILENAME))).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME)),
    ).resolves.toBeUndefined();
    for (const fileName of [
      DEFAULT_SOUL_FILENAME,
      DEFAULT_IDENTITY_FILENAME,
      DEFAULT_USER_FILENAME,
      LEGACY_HEARTBEAT_FILENAME,
    ]) {
      await expectPathMissing(path.join(tempDir, fileName));
    }
  });

  it("preserves legacy setup detection when skipped profile files already exist", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await writeWorkspaceFile({ dir: tempDir, name: DEFAULT_IDENTITY_FILENAME, content: "custom" });
    await writeWorkspaceFile({ dir: tempDir, name: DEFAULT_USER_FILENAME, content: "custom" });

    await ensureAgentWorkspace({
      dir: tempDir,
      ensureBootstrapFiles: true,
      skipOptionalBootstrapFiles: [DEFAULT_IDENTITY_FILENAME, DEFAULT_USER_FILENAME],
    });

    await expectPathMissing(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME));
    const state = await readWorkspaceState(tempDir);
    expect(state.setupCompletedAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it("reports bootstrap pending while BOOTSTRAP.md exists and setup is incomplete", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });

    await expect(resolveWorkspaceBootstrapStatus(tempDir)).resolves.toBe("pending");
    await expect(isWorkspaceBootstrapPending(tempDir)).resolves.toBe(true);
  });

  it("keeps bootstrap status read-only when stale completion evidence exists", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_IDENTITY_FILENAME,
      content: "# IDENTITY.md\n\n- **Name:** Example\n",
    });

    await expect(resolveWorkspaceBootstrapStatus(tempDir)).resolves.toBe("pending");
    await expect(
      fs.access(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME)),
    ).resolves.toBeUndefined();
    expect((await readWorkspaceState(tempDir)).setupCompletedAt).toBeUndefined();
  });

  it("repairs stale BOOTSTRAP.md when profile files show onboarding completed", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_IDENTITY_FILENAME,
      content: "# IDENTITY.md\n\n- **Name:** Example\n",
    });

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
    await expectPathMissing(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME));
    const state = await readWorkspaceState(tempDir);
    expect(state.bootstrapSeededAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(state.setupCompletedAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
    await expect(resolveWorkspaceBootstrapStatus(tempDir)).resolves.toBe("complete");
    await expect(isWorkspaceBootstrapPending(tempDir)).resolves.toBe(false);
  });

  it("retries transient profile reads before stale bootstrap repair", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_IDENTITY_FILENAME,
      content: "# IDENTITY.md\n\n- **Name:** Example\n",
    });

    const identityPath = path.join(tempDir, DEFAULT_IDENTITY_FILENAME);
    const originalReadFile = fs.readFile.bind(fs);
    let identityReads = 0;
    const readSpy = vi.spyOn(fs, "readFile").mockImplementation((async (filePath, options) => {
      if (filePath === identityPath) {
        identityReads += 1;
        if (identityReads === 1) {
          throw Object.assign(
            new Error("Unknown system error -11: Unknown system error -11, read"),
            { code: "EAGAIN", errno: -11 },
          );
        }
      }
      return await originalReadFile(filePath, options as never);
    }) as typeof fs.readFile);

    try {
      await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
      expect(identityReads).toBeGreaterThanOrEqual(2);
      await expectPathMissing(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME));
    } finally {
      readSpy.mockRestore();
    }
  });

  it("propagates a transient profile read after the retry budget is exhausted", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
    const identityPath = path.join(tempDir, DEFAULT_IDENTITY_FILENAME);
    const originalReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, "readFile").mockImplementation((async (filePath, options) => {
      if (filePath === identityPath) {
        throw Object.assign(new Error("Unknown system error -11, read"), {
          code: "EAGAIN",
          errno: -11,
        });
      }
      return await originalReadFile(filePath, options as never);
    }) as typeof fs.readFile);

    try {
      await expect(
        ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true }),
      ).rejects.toMatchObject({ code: "EAGAIN" });
    } finally {
      readSpy.mockRestore();
    }
  });

  it("records stale bootstrap completion when BOOTSTRAP.md cleanup fails", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_IDENTITY_FILENAME,
      content: "# IDENTITY.md\n\n- **Name:** Example\n",
    });
    const bootstrapPath = path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME);
    const rmSpy = vi
      .spyOn(fs, "rm")
      .mockRejectedValueOnce(Object.assign(new Error("not a directory"), { code: "ENOTDIR" }));

    try {
      const result = await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
      expect(rmSpy).toHaveBeenCalledWith(bootstrapPath, { force: true });
      await expect(fs.access(bootstrapPath)).resolves.toBeUndefined();
      const state = await readWorkspaceState(tempDir);
      expect(state.setupCompletedAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
      expect(result.bootstrapPending).toBe(false);
      await expect(resolveWorkspaceBootstrapStatus(tempDir)).resolves.toBe("complete");
      await expect(isWorkspaceBootstrapPending(tempDir)).resolves.toBe(false);
    } finally {
      rmSpy.mockRestore();
    }
  });

  it("uses SOUL.md customization as stale bootstrap completion evidence", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_SOUL_FILENAME,
      content: "# SOUL.md\n\nUse a concise, practical voice.\n",
    });

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
    await expectPathMissing(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME));
  });

  it("does not treat git alone as stale bootstrap completion evidence", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
    await fs.mkdir(path.join(tempDir, ".git"), { recursive: true });
    await fs.writeFile(path.join(tempDir, ".git", "HEAD"), "ref: refs/heads/main\n");

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
    await expect(resolveWorkspaceBootstrapStatus(tempDir)).resolves.toBe("pending");
    await expect(
      fs.access(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME)),
    ).resolves.toBeUndefined();
    expect((await readWorkspaceState(tempDir)).setupCompletedAt).toBeUndefined();
  });

  it("reports bootstrap complete once BOOTSTRAP.md is deleted and completion is recorded", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
    await fs.unlink(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME));
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });

    await expect(resolveWorkspaceBootstrapStatus(tempDir)).resolves.toBe("complete");
    await expect(isWorkspaceBootstrapPending(tempDir)).resolves.toBe(false);
  });

  it("no longer seeds HEARTBEAT.md into new workspaces", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });

    // Heartbeat monitor context lives in cron scratch now; new workspaces get no file.
    await expectPathMissing(path.join(tempDir, LEGACY_HEARTBEAT_FILENAME));
  });

  it("does not recreate optional bootstrap files when workspace setup is already completed", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");

    // First call: set up the workspace and complete setup by customizing profile files.
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_IDENTITY_FILENAME,
      content: "custom identity",
    });
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_USER_FILENAME,
      content: "custom user",
    });
    // Delete BOOTSTRAP.md to trigger completion on next ensure call.
    await fs.unlink(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME));
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });

    // Verify setup is completed.
    const state = await readWorkspaceState(tempDir);
    expect(state.setupCompletedAt).toMatch(/\d{4}-\d{2}-\d{2}T/);

    // Delete optional bootstrap files and customize AGENTS.md to simulate
    // a repository workspace where optional files only exist under agent
    // subdirectories but the root still has customized required files.
    await fs.unlink(path.join(tempDir, DEFAULT_SOUL_FILENAME));
    await fs.unlink(path.join(tempDir, DEFAULT_IDENTITY_FILENAME));
    await fs.unlink(path.join(tempDir, DEFAULT_USER_FILENAME));
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_AGENTS_FILENAME,
      content: "custom agents instructions\n",
    });

    // Third call: should NOT recreate optional files for an already-configured workspace.
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });

    // Verify optional files are NOT recreated at the root level.
    await expectPathMissing(path.join(tempDir, DEFAULT_SOUL_FILENAME));
    await expectPathMissing(path.join(tempDir, DEFAULT_IDENTITY_FILENAME));
    await expectPathMissing(path.join(tempDir, DEFAULT_USER_FILENAME));
    await expectPathMissing(path.join(tempDir, LEGACY_HEARTBEAT_FILENAME));

    // Verify the required AGENTS.md file still exists.
    await expect(fs.access(path.join(tempDir, DEFAULT_AGENTS_FILENAME))).resolves.toBeUndefined();
  });

  it("observes setup completed concurrently before writing optional bootstrap files", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    const agentsPath = path.join(tempDir, DEFAULT_AGENTS_FILENAME);
    await fs.writeFile(agentsPath, "custom agents instructions\n", "utf8");
    mergeWorkspaceSetupState(tempDir, {
      bootstrapSeededAt: "2026-07-15T10:00:00.000Z",
    });
    const realAccess = fs.access.bind(fs);
    let completed = false;
    const accessSpy = vi.spyOn(fs, "access").mockImplementation(async (filePath, mode) => {
      if (!completed && filePath === agentsPath) {
        completed = true;
        mergeWorkspaceSetupState(tempDir, {
          setupCompletedAt: "2026-07-15T10:01:00.000Z",
        });
      }
      return await realAccess(filePath, mode);
    });

    try {
      await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true });
    } finally {
      accessSpy.mockRestore();
    }

    expect(completed).toBe(true);
    for (const filename of [
      DEFAULT_SOUL_FILENAME,
      DEFAULT_IDENTITY_FILENAME,
      DEFAULT_USER_FILENAME,
      LEGACY_HEARTBEAT_FILENAME,
    ]) {
      await expectPathMissing(path.join(tempDir, filename));
    }
  });
});

describe("loadWorkspaceBootstrapFiles", () => {
  const getMemoryEntries = (files: Awaited<ReturnType<typeof loadWorkspaceBootstrapFiles>>) =>
    files.filter((file) => file.name === DEFAULT_MEMORY_FILENAME);

  const expectSingleMemoryEntry = (
    files: Awaited<ReturnType<typeof loadWorkspaceBootstrapFiles>>,
    content: string,
  ) => {
    const memoryEntries = getMemoryEntries(files);
    expect(memoryEntries).toHaveLength(1);
    expect(memoryEntries[0]?.missing).toBe(false);
    expect(memoryEntries[0]?.content).toBe(content);
  };

  it("includes MEMORY.md when present", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await writeWorkspaceFile({ dir: tempDir, name: "MEMORY.md", content: "memory" });

    const files = await loadWorkspaceBootstrapFiles(tempDir);
    expectSingleMemoryEntry(files, "memory");
  });

  it("ignores lowercase memory.md when MEMORY.md is absent", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await writeWorkspaceFile({ dir: tempDir, name: "memory.md", content: "alt" });

    const files = await loadWorkspaceBootstrapFiles(tempDir);
    expect(getMemoryEntries(files)).toHaveLength(0);
  });

  it("omits memory entries when no memory files exist", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");

    const files = await loadWorkspaceBootstrapFiles(tempDir);
    expect(getMemoryEntries(files)).toHaveLength(0);
  });

  it("resolves MEMORY.md and USER.md under identities/<senderId>/ when senderId is given", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await writeWorkspaceFile({ dir: tempDir, name: "MEMORY.md", content: "root memory" });

    const files = await loadWorkspaceBootstrapFiles(tempDir, { senderId: "1987" });
    const memory = files.find((f) => f.name === DEFAULT_MEMORY_FILENAME);
    const user = files.find((f) => f.name === DEFAULT_USER_FILENAME);

    expect(memory?.path).toBe(path.join(tempDir, "identities", "1987", "MEMORY.md"));
    expect(user?.path).toBe(path.join(tempDir, "identities", "1987", "USER.md"));
    // root MEMORY.md exists but is a different path now, so this read is "missing" for this identity
    expect(memory?.missing).toBe(true);
  });

  it("loads an existing identity-scoped MEMORY.md's own content, not the root file's", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await writeWorkspaceFile({ dir: tempDir, name: "MEMORY.md", content: "root memory" });
    await fs.mkdir(path.join(tempDir, "identities", "1987"), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, "identities", "1987", "MEMORY.md"),
      "identity-scoped memory",
      "utf-8",
    );

    const files = await loadWorkspaceBootstrapFiles(tempDir, { senderId: "1987" });
    const memory = files.find((f) => f.name === DEFAULT_MEMORY_FILENAME);

    expect(memory?.missing).toBe(false);
    expect(memory?.content).toBe("identity-scoped memory");
  });

  it("does not partition AGENTS.md/SOUL.md/IDENTITY.md/BOOTSTRAP.md even when senderId is given", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    const files = await loadWorkspaceBootstrapFiles(tempDir, { senderId: "1987" });
    for (const name of [
      DEFAULT_AGENTS_FILENAME,
      DEFAULT_SOUL_FILENAME,
      DEFAULT_IDENTITY_FILENAME,
      DEFAULT_BOOTSTRAP_FILENAME,
    ]) {
      const file = files.find((f) => f.name === name);
      expect(file?.path).toBe(path.join(tempDir, name));
    }
  });

  it("falls back to workspace-root MEMORY.md/USER.md when senderId is omitted (back-compat)", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    const filesNoOptions = await loadWorkspaceBootstrapFiles(tempDir);
    const filesEmptyOptions = await loadWorkspaceBootstrapFiles(tempDir, {});
    for (const files of [filesNoOptions, filesEmptyOptions]) {
      const user = files.find((f) => f.name === DEFAULT_USER_FILENAME);
      expect(user?.path).toBe(path.join(tempDir, DEFAULT_USER_FILENAME));
    }
  });

  it("falls back to workspace-root only when senderId is truly empty", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    for (const empty of ["", "   "]) {
      const files = await loadWorkspaceBootstrapFiles(tempDir, { senderId: empty });
      const user = files.find((f) => f.name === DEFAULT_USER_FILENAME);
      expect(user?.path).toBe(path.join(tempDir, DEFAULT_USER_FILENAME));
    }
  });

  it("encodes a non-empty senderId with unsafe characters into its own distinct identity, never the shared root", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    const seen = new Set<string>();
    for (const unsafe of ["../escape", "a/b", "a\\b", "..", ".", "a/b/c"]) {
      const files = await loadWorkspaceBootstrapFiles(tempDir, { senderId: unsafe });
      const user = files.find((f) => f.name === DEFAULT_USER_FILENAME);
      expect(user?.path).not.toBe(path.join(tempDir, DEFAULT_USER_FILENAME));
      expect(user?.path).toBe(
        path.join(
          tempDir,
          "identities",
          sanitizeIdentityPathSegment(unsafe)!,
          DEFAULT_USER_FILENAME,
        ),
      );
      // Independent of the sanitizer under test: the identity directory must be
      // exactly one level under identities/, with the raw unsafe characters gone
      // from the path itself — catches a traversal/nesting regression even if
      // sanitizeIdentityPathSegment's own output were wrong in the same way.
      const identityDir = path.dirname(user!.path);
      expect(path.dirname(identityDir)).toBe(path.join(tempDir, "identities"));
      expect(path.basename(identityDir)).not.toMatch(/[/\\]/);
      // Every unsafe raw senderId must land in its OWN identity directory, never
      // collapse into a shared bucket with another unsafe senderId.
      expect(seen.has(user!.path)).toBe(false);
      seen.add(user!.path);
    }
  });

  it("does not throw on a senderId containing an unpaired UTF-16 surrogate", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    const lonelySurrogate = "sender-\uD800-end";
    // encodeURIComponent would throw URIError on this input; the sanitizer must not.
    const files = await loadWorkspaceBootstrapFiles(tempDir, { senderId: lonelySurrogate });
    const user = files.find((f) => f.name === DEFAULT_USER_FILENAME);
    expect(user?.path).not.toBe(path.join(tempDir, DEFAULT_USER_FILENAME));
  });

  it("reports a new identity's MEMORY.md as missing, not an error", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    const files = await loadWorkspaceBootstrapFiles(tempDir, { senderId: "brand-new-user" });
    const memory = files.find((f) => f.name === DEFAULT_MEMORY_FILENAME);
    expect(memory?.missing).toBe(true);
  });

  it("refuses a symlink from one identity's USER.md to another identity's file", async () => {
    if (process.platform === "win32") {
      return;
    }
    const tempDir = await makeTempWorkspace("openclaw-workspace-identity-symlink-");
    const victimDir = path.join(tempDir, "identities", "victim");
    const attackerDir = path.join(tempDir, "identities", "attacker");
    await fs.mkdir(victimDir, { recursive: true });
    await fs.mkdir(attackerDir, { recursive: true });
    await fs.writeFile(path.join(victimDir, DEFAULT_USER_FILENAME), "victim secrets", "utf-8");
    await fs.symlink(
      path.join(victimDir, DEFAULT_USER_FILENAME),
      path.join(attackerDir, DEFAULT_USER_FILENAME),
    );

    const files = await loadWorkspaceBootstrapFiles(tempDir, { senderId: "attacker" });
    const user = files.find((file) => file.name === DEFAULT_USER_FILENAME);

    expect(user?.missing).toBe(true);
    expect(user?.content).toBeUndefined();
  });

  it("refuses a symlinked identity directory that aliases another identity", async () => {
    if (process.platform === "win32") {
      return;
    }
    const tempDir = await makeTempWorkspace("openclaw-workspace-identity-dir-symlink-");
    const victimDir = path.join(tempDir, "identities", "victim");
    await fs.mkdir(victimDir, { recursive: true });
    await fs.writeFile(path.join(victimDir, DEFAULT_MEMORY_FILENAME), "victim memory", "utf-8");
    await fs.symlink(victimDir, path.join(tempDir, "identities", "attacker"));

    const files = await loadWorkspaceBootstrapFiles(tempDir, { senderId: "attacker" });
    const memory = files.find((file) => file.name === DEFAULT_MEMORY_FILENAME);

    expect(memory?.missing).toBe(true);
    expect(memory?.content).toBeUndefined();
  });

  it("treats hardlinked bootstrap aliases as unreadable", async () => {
    if (process.platform === "win32") {
      return;
    }
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-workspace-hardlink-"));
    try {
      const workspaceDir = path.join(rootDir, "workspace");
      const outsideDir = path.join(rootDir, "outside");
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });
      const outsideFile = path.join(outsideDir, DEFAULT_AGENTS_FILENAME);
      const linkPath = path.join(workspaceDir, DEFAULT_AGENTS_FILENAME);
      await fs.writeFile(outsideFile, "outside", "utf-8");
      try {
        await fs.link(outsideFile, linkPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EXDEV") {
          return;
        }
        throw err;
      }

      const files = await loadWorkspaceBootstrapFiles(workspaceDir);
      const agents = files.find((file) => file.name === DEFAULT_AGENTS_FILENAME);
      expect(agents?.missing).toBe(false);
      expect(agents?.content).toBe("[UNREADABLE: path must not be hardlinked]");
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("retries a transient bootstrap read instead of dropping the file for the turn", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_AGENTS_FILENAME,
      content: "# AGENTS.md\n\nkeep me\n",
    });

    // The bounded fd reader consumes the descriptor via fs.read; inject the
    // transient failure at that seam.
    const originalRead = syncFs.read.bind(syncFs);
    let readCalls = 0;
    let threwTransient = false;
    const readSpy = vi.spyOn(syncFs, "read").mockImplementation(((...args: unknown[]) => {
      readCalls += 1;
      if (!threwTransient) {
        threwTransient = true;
        const callback = args.at(-1) as (error: Error) => void;
        callback(
          Object.assign(new Error("Unknown system error -11: read"), {
            code: "EAGAIN",
            errno: -11,
          }),
        );
        return;
      }
      (originalRead as (...forwarded: unknown[]) => void)(...args);
    }) as typeof syncFs.read);

    try {
      const files = await loadWorkspaceBootstrapFiles(tempDir);
      expect(threwTransient).toBe(true);
      // The retry re-opens and reads again, so the failed first read is followed
      // by at least one more successful read.
      expect(readCalls).toBeGreaterThanOrEqual(2);
      const agents = files.find((file) => file.name === DEFAULT_AGENTS_FILENAME);
      expect(agents?.missing).toBe(false);
      expect(agents?.content).toContain("keep me");
    } finally {
      readSpy.mockRestore();
    }
  });

  it("marks a bootstrap file unreadable after transient read retries are exhausted", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_AGENTS_FILENAME,
      content: "# AGENTS.md\n",
    });

    const readSpy = vi.spyOn(syncFs, "read").mockImplementation(((...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error) => void;
      callback(
        Object.assign(new Error("Unknown system error -11: read"), {
          code: "EAGAIN",
          errno: -11,
        }),
      );
    }) as typeof syncFs.read);

    try {
      const files = await loadWorkspaceBootstrapFiles(tempDir);
      const agents = files.find((file) => file.name === DEFAULT_AGENTS_FILENAME);
      expect(agents?.missing).toBe(false);
      expect(agents?.content).toBe("[UNREADABLE: Unknown system error -11: read]");
    } finally {
      readSpy.mockRestore();
    }
  });

  it("retries a transient boundary-resolution failure before dropping a bootstrap file", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_AGENTS_FILENAME,
      content: "# AGENTS.md\n\nboundary retry\n",
    });

    // fs-safe 0.8 checks child metadata synchronously against the canonical root.
    const agentsPath = path.join(syncFs.realpathSync(tempDir), DEFAULT_AGENTS_FILENAME);
    const originalLstat = syncFs.lstatSync.bind(syncFs);
    let agentsLstatAttempts = 0;
    const lstatSpy = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
      target: unknown,
      options?: unknown,
    ) => {
      if (String(target) === agentsPath && ++agentsLstatAttempts === 1) {
        throw Object.assign(new Error("Unknown system error -11: lstat"), {
          code: "EAGAIN",
          errno: -11,
        });
      }
      return originalLstat(target as never, options as never);
    }) as typeof syncFs.lstatSync);

    try {
      const files = await loadWorkspaceBootstrapFiles(tempDir);
      // fs-safe 0.8 lstats the child more than once per successful open.
      expect(agentsLstatAttempts).toBeGreaterThanOrEqual(2);
      const agents = files.find((file) => file.name === DEFAULT_AGENTS_FILENAME);
      expect(agents?.missing).toBe(false);
      expect(agents?.content).toContain("boundary retry");
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it("retries a transient open failure before dropping a bootstrap file", async () => {
    const tempDir = await makeTempWorkspace("openclaw-workspace-");
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_AGENTS_FILENAME,
      content: "# AGENTS.md\n\nopen retry\n",
    });

    // openRootFile reports a transient open failure as reason "io"; the reader
    // must retry it (re-open) rather than drop the file for the turn.
    const originalOpenSync = syncFs.openSync.bind(syncFs);
    let threwTransientOpen = false;
    const openSpy = vi.spyOn(syncFs, "openSync").mockImplementation(((
      ...args: Parameters<typeof syncFs.openSync>
    ) => {
      if (!threwTransientOpen) {
        threwTransientOpen = true;
        throw Object.assign(new Error("Unknown system error -11: open"), {
          code: "EAGAIN",
          errno: -11,
        });
      }
      return originalOpenSync(...args);
    }) as typeof syncFs.openSync);

    try {
      const files = await loadWorkspaceBootstrapFiles(tempDir);
      expect(threwTransientOpen).toBe(true);
      const agents = files.find((file) => file.name === DEFAULT_AGENTS_FILENAME);
      expect(agents?.missing).toBe(false);
      expect(agents?.content).toContain("open retry");
    } finally {
      openSpy.mockRestore();
    }
  });
});

describe("filterBootstrapFilesForSession", () => {
  const mockFiles: WorkspaceBootstrapFile[] = [
    { name: "AGENTS.md", path: "/w/AGENTS.md", content: "", missing: false },
    { name: "SOUL.md", path: "/w/SOUL.md", content: "", missing: false },
    { name: "IDENTITY.md", path: "/w/IDENTITY.md", content: "", missing: false },
    { name: "USER.md", path: "/w/USER.md", content: "", missing: false },
    { name: "BOOTSTRAP.md", path: "/w/BOOTSTRAP.md", content: "", missing: false },
    { name: "MEMORY.md", path: "/w/MEMORY.md", content: "", missing: false },
  ];

  it("returns all files for main session (no sessionKey)", () => {
    const result = filterBootstrapFilesForSession(mockFiles);
    expect(result).toStrictEqual(mockFiles);
  });

  it("returns all files for normal (non-subagent, non-cron) session key", () => {
    const result = filterBootstrapFilesForSession(mockFiles, "agent:default:chat:main");
    expect(result).toStrictEqual(mockFiles);
  });

  it("filters to allowlist for subagent sessions", () => {
    const result = filterBootstrapFilesForSession(mockFiles, "agent:default:subagent:task-1");
    expectSubagentAllowedBootstrapNames(result);
  });

  it("filters to allowlist for cron sessions", () => {
    const result = filterBootstrapFilesForSession(mockFiles, "agent:default:cron:daily-check");
    expectCronAllowedBootstrapNames(result);
  });
});
