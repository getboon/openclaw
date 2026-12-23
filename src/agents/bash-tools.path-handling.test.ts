/**
 * Integration tests for the public Bash/process tool barrel and shared tool
 * factory: PATH handling, findPathKey/applyPathPrepend, and backgrounded
 * onUpdate suppression (abort-listener cleanup). Exec tool backgrounding,
 * exit codes, and notifyOnExit behavior live in bash-tools.test.ts.
 */
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyPathPrepend, findPathKey } from "../infra/path-prepend.js";
import { resetSystemEventsForTest } from "../infra/system-events.js";
import { captureEnv } from "../test-utils/env.js";
import { getFinishedSession } from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createExecTool } from "./bash-tools.js";
import { getBashShellConfig, sanitizeBinaryOutput } from "./shell-utils.js";

vi.mock("../infra/channel-summary.js", () => ({
  buildChannelSummary: vi.fn(async () => []),
}));

vi.mock("../infra/exec-approval-surface.js", () => ({
  describeNativeExecApprovalClientSetup: () => null,
  listNativeExecApprovalClientLabels: () => [],
  resolveExecApprovalInitiatingSurfaceState: (params: {
    channel?: string | null;
    accountId?: string | null;
  }) => {
    const channel = params.channel ?? undefined;
    return {
      kind: "enabled",
      channel,
      channelLabel:
        channel === "tui" ? "terminal UI" : channel === "internal" ? "Web UI" : "this platform",
      accountId: params.accountId ?? undefined,
    };
  },
  supportsNativeExecApprovalClient: (channel?: string | null) =>
    !channel || channel === "internal" || channel === "tui",
}));

vi.mock("../utils/delivery-context.shared.js", () => ({
  normalizeDeliveryContext: (context?: {
    channel?: string | null;
    to?: string | number | null;
    accountId?: string | null;
    threadId?: string | number | null;
  }) => {
    if (!context) {
      return undefined;
    }
    const channel = context.channel?.trim().toLowerCase();
    const to = context.to == null ? undefined : String(context.to).trim();
    const accountId = context.accountId?.trim();
    const threadId = context.threadId == null ? undefined : context.threadId;
    if (!channel && !to && !accountId && threadId == null) {
      return undefined;
    }
    return {
      channel: channel || undefined,
      to: to || undefined,
      accountId: accountId || undefined,
      ...(threadId != null && threadId !== "" ? { threadId } : {}),
    };
  },
}));

vi.mock("./bash-tools.exec-approval-followup.js", () => ({
  sendExecApprovalFollowup: vi.fn(async () => false),
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: vi.fn(async () => ({ ok: true })),
  readGatewayCallOptions: vi.fn(() => ({})),
}));

vi.mock("../infra/shell-env.js", async () => {
  const actual =
    await vi.importActual<typeof import("../infra/shell-env.js")>("../infra/shell-env.js");
  return {
    ...actual,
    getShellPathFromLoginShell: vi.fn(() => null),
    resolveShellEnvFallbackTimeoutMs: vi.fn(() => 0),
  };
});

vi.mock("../process/supervisor/index.js", () => {
  type SpawnInput = {
    argv?: string[];
    ptyCommand?: string;
    env?: NodeJS.ProcessEnv;
    onStdout?: (chunk: string) => void;
  };

  const immediate = () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  const readPathKey = (env?: NodeJS.ProcessEnv) =>
    env && "Path" in env && !("PATH" in env) ? "Path" : "PATH";
  const readEnvPath = (env?: NodeJS.ProcessEnv) => env?.[readPathKey(env)] ?? "";
  const writeEnvPath = (env: NodeJS.ProcessEnv, value: string) => {
    env[readPathKey(env)] = value;
  };
  const extractCommand = (input: SpawnInput) => input.ptyCommand ?? input.argv?.at(-1) ?? "";
  const parseShellSingleQuoted = (input: string) => {
    if (!input.startsWith("'")) {
      return null;
    }
    let output = "";
    for (let index = 1; index < input.length; index += 1) {
      const char = input[index];
      if (char !== "'") {
        output += char;
        continue;
      }
      if (input.startsWith("'\\''", index)) {
        output += "'";
        index += 3;
        continue;
      }
      return input.slice(index + 1).trim().length === 0 ? output : null;
    }
    return null;
  };
  const unwrapSnapshotEvalCommand = (command: string) => {
    const evalIndex = command.lastIndexOf("\neval ");
    const evalCommand =
      evalIndex === -1
        ? command.trimStart().startsWith("eval ")
          ? command.trimStart().slice("eval ".length)
          : null
        : command.slice(evalIndex + "\neval ".length);
    return evalCommand ? (parseShellSingleQuoted(evalCommand.trim()) ?? command) : command;
  };
  const splitCommands = (command: string) => {
    const commands: string[] = [];
    for (const part of command.split(";")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        commands.push(trimmed);
      }
    }
    return commands;
  };
  const applySegmentShellEffects = (segment: string, env: NodeJS.ProcessEnv) => {
    if (segment === 'export PATH="${OPENCLAW_PREPEND_PATH}${PATH:+:$PATH}"') {
      const prepend = env.OPENCLAW_PREPEND_PATH ?? "";
      const current = readEnvPath(env);
      writeEnvPath(env, `${prepend}${current ? `:${current}` : ""}`);
      return;
    }
    if (segment === "unset OPENCLAW_PREPEND_PATH") {
      delete env.OPENCLAW_PREPEND_PATH;
    }
  };
  const stdoutForSegment = (segment: string, env: NodeJS.ProcessEnv) => {
    if (segment === "echo $PATH" || segment === "Write-Output $env:PATH") {
      return `${readEnvPath(env)}\n`;
    }
    if (segment.startsWith("echo ")) {
      return `${segment.slice("echo ".length)}\n`;
    }
    if (segment.startsWith("Write-Output ")) {
      return `${segment.slice("Write-Output ".length)}\n`;
    }
    return "";
  };

  const commandOutput = (command: string, env?: NodeJS.ProcessEnv) => {
    const shellEnv = { ...env };
    return splitCommands(unwrapSnapshotEvalCommand(command))
      .map((segment) => {
        applySegmentShellEffects(segment, shellEnv);
        return stdoutForSegment(segment, shellEnv);
      })
      .join("");
  };

  return {
    getProcessSupervisor: () => ({
      spawn: async (input: SpawnInput) => {
        const command = extractCommand(input);
        const output = commandOutput(command, input.env);
        const exitCode = splitCommands(unwrapSnapshotEvalCommand(command)).includes("exit 1")
          ? 1
          : 0;
        const stagedOutput = command.includes("after")
          ? output.replace(/after[^\n]*\n?/gu, "")
          : output;
        const deferredOutput = output.slice(stagedOutput.length);
        if (stagedOutput) {
          input.onStdout?.(stagedOutput);
        }
        return {
          runId: "mock-bash-run",
          startedAtMs: Date.now(),
          pid: 123,
          stdin: undefined,
          wait: async () => {
            await immediate();
            await immediate();
            if (deferredOutput) {
              input.onStdout?.(deferredOutput);
            }
            return {
              reason: "exit" as const,
              exitCode,
              exitSignal: null,
              durationMs: 0,
              stdout: "",
              stderr: "",
              timedOut: false,
              noOutputTimedOut: false,
            };
          },
          cancel: vi.fn(),
        };
      },
      cancel: vi.fn(),
      cancelScope: vi.fn(),
      getRecord: vi.fn(),
    }),
  };
});

const isWin = process.platform === "win32";
const defaultShell = isWin
  ? undefined
  : process.env.OPENCLAW_TEST_SHELL || getBashShellConfig().shell;
// PowerShell: Start-Sleep for delays, ; for command separation, $null for null device
const shortDelayCmd = isWin ? "Start-Sleep -Milliseconds 4" : "sleep 0.004";
const POLL_INTERVAL_MS = isWin ? 15 : 2;
const BACKGROUND_POLL_TIMEOUT_MS = isWin ? 8000 : 1200;
const BACKGROUND_POLL_OPTIONS = {
  timeout: BACKGROUND_POLL_TIMEOUT_MS,
  interval: POLL_INTERVAL_MS,
};
const SHELL_ENV_KEYS = ["OPENCLAW_EXEC_SHELL_SNAPSHOT", "SHELL"] as const;
const PATH_SHELL_ENV_KEYS = ["OPENCLAW_EXEC_SHELL_SNAPSHOT", "PATH", "SHELL"] as const;
const PROCESS_STATUS_RUNNING = "running";
const shellEcho = (message: string) => (isWin ? `Write-Output ${message}` : `echo ${message}`);
const COMMAND_PRINT_PATH = isWin ? "Write-Output $env:PATH" : "echo $PATH";
const TEST_EXEC_DEFAULTS = {
  host: "gateway" as const,
  security: "full" as const,
  ask: "off" as const,
};
let callIdCounter = 0;
const nextCallId = () => `call${++callIdCounter}`;
type ExecToolInstance = ReturnType<typeof createExecTool>;
type ExecToolArgs = Parameters<ExecToolInstance["execute"]>[1];
type ExecToolRunOptions = Omit<ExecToolArgs, "command">;
const createTestExecTool = (
  defaults?: Parameters<typeof createExecTool>[0],
): ReturnType<typeof createExecTool> => createExecTool({ ...TEST_EXEC_DEFAULTS, ...defaults });
const execTool = createTestExecTool();
// Both PowerShell and bash use ; for command separation
const joinCommands = (commands: string[]) => commands.join("; ");
const normalizeText = (value?: string) =>
  sanitizeBinaryOutput(value ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+$/u, ""))
    .join("\n")
    .trim();
type ToolTextContent = Array<{ type: string; text?: string }>;
const readTextContent = (content: ToolTextContent) =>
  content.find((part) => part.type === "text")?.text;
const readNormalizedTextContent = (content: ToolTextContent) =>
  normalizeText(readTextContent(content));
const waitOneTurn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
const readProcessStatus = (details: unknown) => (details as { status?: string }).status;
const executeExecTool = (tool: ExecToolInstance, params: ExecToolArgs) =>
  tool.execute(nextCallId(), params);
const executeExecCommand = (
  tool: ExecToolInstance,
  command: string,
  options: ExecToolRunOptions = {},
) => executeExecTool(tool, { command, ...options });
function applyDefaultShellEnv() {
  process.env.OPENCLAW_EXEC_SHELL_SNAPSHOT = "0";
  if (!isWin && defaultShell) {
    process.env.SHELL = defaultShell;
  }
}

function useCapturedEnv(keys: string[], afterCapture?: () => void) {
  let envSnapshot: ReturnType<typeof captureEnv>;

  beforeEach(() => {
    envSnapshot = captureEnv(keys);
    afterCapture?.();
  });

  afterEach(() => {
    envSnapshot.restore();
  });
}

function requireSessionId(details: { sessionId?: string }): string {
  if (!details.sessionId) {
    throw new Error("expected sessionId in exec result details");
  }
  return details.sessionId;
}

beforeEach(() => {
  callIdCounter = 0;
  resetProcessRegistryForTests();
  resetSystemEventsForTest();
});

describe("exec PATH handling", () => {
  useCapturedEnv([...PATH_SHELL_ENV_KEYS], applyDefaultShellEnv);

  it("prepends configured path entries", async () => {
    const basePath = isWin ? "C:\\Windows\\System32" : "/usr/bin";
    const prepend = isWin ? ["C:\\custom\\bin", "C:\\oss\\bin"] : ["/custom/bin", "/opt/oss/bin"];
    process.env.PATH = basePath;

    const tool = createTestExecTool({ pathPrepend: prepend });
    const result = await executeExecCommand(tool, COMMAND_PRINT_PATH);

    const text = readNormalizedTextContent(result.content);
    const entries = text.split(path.delimiter);
    const prependIndexes = prepend.map((entry) => entries.indexOf(entry));
    for (const index of prependIndexes) {
      expect(index).toBeGreaterThanOrEqual(0);
    }
    for (let i = 1; i < prependIndexes.length; i += 1) {
      expect(prependIndexes[i]).toBeGreaterThan(
        expectDefined(prependIndexes[i - 1], "prependIndexes[i - 1] test invariant"),
      );
    }
    const baseIndex = entries.indexOf(basePath);
    expect(baseIndex).toBeGreaterThanOrEqual(0);
    for (const index of prependIndexes) {
      expect(index).toBeLessThan(baseIndex);
    }
  });

  it("protects POSIX prepended paths from shell startup overrides", async () => {
    if (isWin) {
      return;
    }
    process.env.PATH = "/evil/bin:/usr/bin";
    const tool = createTestExecTool({ pathPrepend: ["/custom/bin"] });

    const result = await executeExecCommand(tool, COMMAND_PRINT_PATH);

    const text = readNormalizedTextContent(result.content);
    const entries = text.split(path.delimiter);

    // Simulate a shell startup file prepending /evil/bin before the command runs.
    // The exec wrapper must still restore configured pathPrepend entries to the front.
    expect(entries).toEqual(["/custom/bin", "/evil/bin", "/usr/bin"]);
  });
});

describe("findPathKey", () => {
  it("returns PATH when key is uppercase", () => {
    expect(findPathKey({ PATH: "/usr/bin" })).toBe("PATH");
  });

  it("returns Path when key is mixed-case (Windows style)", () => {
    expect(findPathKey({ Path: "C:\\Windows\\System32" })).toBe("Path");
  });

  it("returns PATH as default when no PATH-like key exists", () => {
    expect(findPathKey({ HOME: "/home/user" })).toBe("PATH");
  });

  it("prefers uppercase PATH when both PATH and Path exist", () => {
    expect(findPathKey({ PATH: "/usr/bin", Path: "C:\\Windows" })).toBe("PATH");
  });
});

describe("applyPathPrepend with case-insensitive PATH key", () => {
  it("prepends to Path key on Windows-style env (no uppercase PATH)", () => {
    const env: Record<string, string> = { Path: "C:\\Windows\\System32" };
    applyPathPrepend(env, ["C:\\custom\\bin"]);
    // Should write back to the same `Path` key, not create a new `PATH`
    expect(env.Path).toContain("C:\\custom\\bin");
    expect(env.Path).toContain("C:\\Windows\\System32");
    expect("PATH" in env).toBe(false);
  });

  it("preserves all existing entries when prepending via Path key", () => {
    // Use platform-appropriate paths and delimiters
    const delim = path.delimiter;
    const existing = isWin
      ? ["C:\\Windows\\System32", "C:\\Windows", "C:\\Program Files\\nodejs"]
      : ["/usr/bin", "/usr/local/bin", "/opt/node/bin"];
    const prepend = isWin ? ["C:\\custom\\bin"] : ["/custom/bin"];
    const existingPath = existing.join(delim);
    const env: Record<string, string> = { Path: existingPath };
    applyPathPrepend(env, prepend);
    const parts = expectDefined(env.Path, "env.Path test invariant").split(delim);
    expect(parts[0]).toBe(prepend[0]);
    for (const entry of existing) {
      expect(parts).toContain(entry);
    }
  });

  it("respects requireExisting option with Path key", () => {
    const env: Record<string, string> = { HOME: "/home/user" };
    applyPathPrepend(env, ["C:\\custom\\bin"], { requireExisting: true });
    // No Path/PATH key exists, so nothing should be written
    expect("PATH" in env).toBe(false);
    expect("Path" in env).toBe(false);
  });
});

describe("exec backgrounded onUpdate suppression", () => {
  useCapturedEnv([...SHELL_ENV_KEYS], applyDefaultShellEnv);

  it(
    "does not invoke onUpdate after the session is backgrounded",
    async () => {
      const onUpdateSpy = vi.fn();
      const tool = createTestExecTool({ allowBackground: true, backgroundMs: 0 });
      const command = joinCommands([shellEcho("before"), shortDelayCmd, shellEcho("after")]);
      const result = await tool.execute(
        nextCallId(),
        { command, background: true },
        undefined,
        onUpdateSpy,
      );

      expect(readProcessStatus(result.details)).toBe(PROCESS_STATUS_RUNNING);
      const sessionId = requireSessionId(result.details as { sessionId?: string });
      const callsBeforeBackground = onUpdateSpy.mock.calls.length;
      await expect
        .poll(() => {
          const finished = getFinishedSession(sessionId);
          return Boolean(finished);
        }, BACKGROUND_POLL_OPTIONS)
        .toBe(true);
      expect(onUpdateSpy.mock.calls.length).toBe(callsBeforeBackground);
    },
    isWin ? 15_000 : 5_000,
  );

  it(
    "does not invoke onUpdate after the foreground exec process exits",
    async () => {
      const onUpdateSpy = vi.fn();
      // Run a foreground command that produces output then exits.
      const command = joinCommands([shellEcho("line1"), shellEcho("line2")]);
      await execTool.execute(nextCallId(), { command }, undefined, onUpdateSpy);
      const callsAtExit = onUpdateSpy.mock.calls.length;
      // Allow a tick for any straggling stdout data events.
      await waitOneTurn();
      expect(onUpdateSpy.mock.calls.length).toBe(callsAtExit);
    },
    isWin ? 10_000 : 5_000,
  );

  it("removes the abort listener after a foreground exec process exits", async () => {
    const abortController = new AbortController();
    const addListenerSpy = vi.spyOn(abortController.signal, "addEventListener");
    const removeListenerSpy = vi.spyOn(abortController.signal, "removeEventListener");

    await execTool.execute(
      nextCallId(),
      { command: shellEcho("foreground-cleanup") },
      abortController.signal,
      vi.fn(),
    );

    const abortListener = addListenerSpy.mock.calls.find(([type]) => type === "abort")?.[1];
    expect(abortListener).toBeDefined();
    expect(removeListenerSpy).toHaveBeenCalledWith("abort", abortListener);
  });

  it("removes the abort listener when an exec process is backgrounded", async () => {
    const abortController = new AbortController();
    const addListenerSpy = vi.spyOn(abortController.signal, "addEventListener");
    const removeListenerSpy = vi.spyOn(abortController.signal, "removeEventListener");
    const tool = createTestExecTool({ allowBackground: true, backgroundMs: 0 });

    const result = await tool.execute(
      nextCallId(),
      { command: shellEcho("background-cleanup"), background: true },
      abortController.signal,
      vi.fn(),
    );

    expect(readProcessStatus(result.details)).toBe(PROCESS_STATUS_RUNNING);
    const abortListener = addListenerSpy.mock.calls.find(([type]) => type === "abort")?.[1];
    expect(abortListener).toBeDefined();
    expect(removeListenerSpy).toHaveBeenCalledWith("abort", abortListener);
  });

  it(
    "suppresses onUpdate after abort signal fires",
    async () => {
      const abortController = new AbortController();
      const onUpdateSpy = vi.fn(() => abortController.abort());
      // Run a command that produces output over time.
      const beforeAbort = shellEcho("before-abort");
      const afterAbort = shellEcho("after-abort");
      const command = joinCommands([beforeAbort, shortDelayCmd, afterAbort]);
      await expect(
        execTool.execute(nextCallId(), { command }, abortController.signal, onUpdateSpy),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(onUpdateSpy).toHaveBeenCalledTimes(1);
      // Allow a tick for any straggling stdout data events.
      await waitOneTurn();
      // After abort, no new onUpdate calls should have been made.
      expect(onUpdateSpy).toHaveBeenCalledTimes(1);
    },
    isWin ? 10_000 : 5_000,
  );
});
