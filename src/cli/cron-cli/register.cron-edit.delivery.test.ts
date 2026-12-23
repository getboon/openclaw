// Cron edit register tests cover cron edit command registration and option
// wiring: falling back to cron.list, clearing model/tools/thinking/channel/
// to/thread-id/account overrides, reply-style, command-cwd/input, and
// webhook validation. Display-name, pacing bounds, trigger/script edits,
// best-effort delivery-only, and timezone/stagger preservation live in
// register.cron-edit.test.ts.
import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultRuntime } from "../../runtime.js";

const callGatewayFromCli = vi.fn();

vi.mock("../gateway-rpc.js", async () => {
  const actual = await vi.importActual<typeof import("../gateway-rpc.js")>("../gateway-rpc.js");
  return {
    ...actual,
    callGatewayFromCli: (...args: Parameters<typeof actual.callGatewayFromCli>) =>
      callGatewayFromCli(...args),
  };
});

const { registerCronEditCommand } = await import("./register.cron-edit.js");

function createCronProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerCronEditCommand(program);
  return program;
}

async function expectCronEditRejection(args: string[], message: string): Promise<void> {
  const errorSpy = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});

  try {
    await expect(
      createCronProgram().parseAsync(["edit", "job-1", ...args], { from: "user" }),
    ).rejects.toMatchObject({ name: "ExitError", code: 1 });

    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(message));
    expect(callGatewayFromCli).not.toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
  }
}

describe("cron edit command", () => {
  beforeEach(() => {
    callGatewayFromCli.mockReset();
    callGatewayFromCli.mockResolvedValue({ ok: true });
  });

  it("updates script timeout with the script-specific option", async () => {
    await createCronProgram().parseAsync(["edit", "job-1", "--script-timeout-seconds", "20"], {
      from: "user",
    });

    expect(callGatewayFromCli).toHaveBeenCalledWith(
      "cron.update",
      expect.objectContaining({ scriptTimeoutSeconds: "20" }),
      {
        id: "job-1",
        patch: {
          payload: {
            kind: "script",
            timeoutSeconds: 20,
          },
        },
      },
    );
  });

  it("falls back to cron.list when an older Gateway does not support cron.get", async () => {
    const unknownMethodError = Object.assign(new Error("unknown method: cron.get"), {
      name: "GatewayClientRequestError",
      gatewayCode: "INVALID_REQUEST",
    });
    callGatewayFromCli.mockImplementation(
      async (method: string, _opts: unknown, params?: unknown) => {
        if (method === "cron.get") {
          throw unknownMethodError;
        }
        if (method === "cron.list") {
          const offset = (params as { offset?: number }).offset ?? 0;
          if (offset === 0) {
            return {
              jobs: [{ id: "other-job", schedule: { kind: "cron", expr: "0 * * * *" } }],
              hasMore: true,
              nextOffset: 200,
            };
          }
          return {
            jobs: [
              {
                id: "job-1",
                schedule: { kind: "cron", expr: "0 */2 * * *", staggerMs: 300_000 },
              },
            ],
            hasMore: false,
            nextOffset: null,
          };
        }
        return { ok: true, params };
      },
    );
    const program = createCronProgram();

    await program.parseAsync(["edit", "job-1", "--exact"], { from: "user" });

    expect(callGatewayFromCli).toHaveBeenCalledWith("cron.get", expect.anything(), {
      id: "job-1",
    });
    expect(callGatewayFromCli).toHaveBeenCalledWith("cron.list", expect.anything(), {
      includeDisabled: true,
      limit: 200,
      offset: 0,
    });
    expect(callGatewayFromCli).toHaveBeenCalledWith("cron.list", expect.anything(), {
      includeDisabled: true,
      limit: 200,
      offset: 200,
    });
    expect(callGatewayFromCli).toHaveBeenCalledWith("cron.update", expect.anything(), {
      id: "job-1",
      patch: {
        schedule: {
          kind: "cron",
          expr: "0 */2 * * *",
          staggerMs: 0,
        },
      },
    });
  });

  it("clears the model override with --clear-model (CLI parity with cron.update model:null)", async () => {
    const program = createCronProgram();

    await program.parseAsync(["edit", "job-1", "--clear-model"], { from: "user" });

    expect(callGatewayFromCli).toHaveBeenCalledWith(
      "cron.update",
      expect.objectContaining({ clearModel: true }),
      {
        id: "job-1",
        patch: {
          payload: {
            kind: "agentTurn",
            model: null,
          },
        },
      },
    );
  });

  it.each([
    ["--model", "", "--clear-model"],
    ["--model", "   ", "--clear-model"],
    ["--thinking", "", "--clear-thinking"],
    ["--thinking", "   ", "--clear-thinking"],
  ])("rejects blank %s %j combined with %s", async (flag, value, clearFlag) => {
    await expectCronEditRejection(
      [flag, value, clearFlag],
      `Use ${flag} or ${clearFlag}, not both`,
    );
  });

  it("stores an explicit wildcard with --clear-tools", async () => {
    callGatewayFromCli.mockImplementation(async (method: string) => {
      if (method === "cron.get") {
        return { id: "job-1", payload: { kind: "agentTurn", message: "hello" } };
      }
      return { ok: true };
    });
    const program = createCronProgram();

    await program.parseAsync(["edit", "job-1", "--clear-tools"], { from: "user" });

    expect(callGatewayFromCli).toHaveBeenCalledWith(
      "cron.update",
      expect.objectContaining({ clearTools: true }),
      {
        id: "job-1",
        patch: {
          payload: {
            kind: "agentTurn",
            toolsAllow: ["*"],
          },
        },
      },
    );
  });

  it.each([
    { kind: "agentTurn", payload: { kind: "agentTurn", message: "hello" } },
    { kind: "command", payload: { kind: "command", argv: ["echo", "hello"] } },
    { kind: "script", payload: { kind: "script", script: "return { notify: 'hello' }" } },
    { kind: "systemEvent", payload: { kind: "systemEvent", text: "hello" } },
  ])("preserves $kind payloads when editing their tool allowlist", async ({ kind, payload }) => {
    callGatewayFromCli.mockImplementation(async (method: string) => {
      if (method === "cron.get") {
        return { id: "job-1", payload };
      }
      return { ok: true };
    });
    const program = createCronProgram();

    await program.parseAsync(["edit", "job-1", "--tools", "read,write"], { from: "user" });

    expect(callGatewayFromCli).toHaveBeenCalledWith("cron.get", expect.anything(), {
      id: "job-1",
    });
    expect(callGatewayFromCli).toHaveBeenCalledWith("cron.update", expect.anything(), {
      id: "job-1",
      patch: { payload: { kind, toolsAllow: ["read", "write"] } },
    });
  });

  it.each([
    { kind: "agentTurn", payload: { kind: "agentTurn", message: "hello" } },
    { kind: "command", payload: { kind: "command", argv: ["echo", "hello"] } },
    { kind: "script", payload: { kind: "script", script: "return { notify: 'hello' }" } },
    { kind: "systemEvent", payload: { kind: "systemEvent", text: "hello" } },
  ])("preserves $kind payloads when clearing their tool allowlist", async ({ kind, payload }) => {
    callGatewayFromCli.mockImplementation(async (method: string) => {
      if (method === "cron.get") {
        return { id: "job-1", payload };
      }
      return { ok: true };
    });
    const program = createCronProgram();

    await program.parseAsync(["edit", "job-1", "--clear-tools"], { from: "user" });

    expect(callGatewayFromCli).toHaveBeenCalledWith("cron.update", expect.anything(), {
      id: "job-1",
      patch: { payload: { kind, toolsAllow: ["*"] } },
    });
  });

  it.each([
    {
      label: "command with a restricted allowlist",
      payload: { kind: "command", argv: ["echo", "hello"] },
      toolArgs: ["--tools", "read,write"],
      toolsAllow: ["read", "write"],
    },
    {
      label: "command with a cleared allowlist",
      payload: { kind: "command", argv: ["echo", "hello"] },
      toolArgs: ["--clear-tools"],
      toolsAllow: ["*"],
    },
    {
      label: "agent turn with a restricted allowlist",
      payload: { kind: "agentTurn", message: "hello" },
      toolArgs: ["--tools", "read,write"],
      toolsAllow: ["read", "write"],
    },
    {
      label: "agent turn with a cleared allowlist",
      payload: { kind: "agentTurn", message: "hello" },
      toolArgs: ["--clear-tools"],
      toolsAllow: ["*"],
    },
  ])(
    "preserves the existing $label when editing its timeout",
    async ({ payload, toolArgs, toolsAllow }) => {
      callGatewayFromCli.mockImplementation(async (method: string) => {
        if (method === "cron.get") {
          return { id: "job-1", payload };
        }
        return { ok: true };
      });
      const program = createCronProgram();

      await program.parseAsync(["edit", "job-1", "--timeout-seconds", "12", ...toolArgs], {
        from: "user",
      });

      expect(callGatewayFromCli).toHaveBeenCalledWith("cron.get", expect.anything(), {
        id: "job-1",
      });
      expect(callGatewayFromCli).toHaveBeenCalledWith("cron.update", expect.anything(), {
        id: "job-1",
        patch: {
          payload: {
            kind: payload.kind,
            timeoutSeconds: 12,
            toolsAllow,
          },
        },
      });
    },
  );

  it("keeps explicit conversational payload changes independent of existing job reads", async () => {
    const program = createCronProgram();

    await program.parseAsync(
      ["edit", "job-1", "--message", "new message", "--timeout-seconds", "12", "--tools", "read"],
      { from: "user" },
    );

    expect(callGatewayFromCli.mock.calls.some(([method]) => method === "cron.get")).toBe(false);
    expect(callGatewayFromCli).toHaveBeenCalledWith("cron.update", expect.anything(), {
      id: "job-1",
      patch: {
        payload: {
          kind: "agentTurn",
          message: "new message",
          timeoutSeconds: 12,
          toolsAllow: ["read"],
        },
      },
    });
  });

  it.each([
    { duration: "0", cooldownMs: 0 },
    { duration: "0s", cooldownMs: 0 },
    { duration: "0m", cooldownMs: 0 },
    { duration: "30s", cooldownMs: 30_000 },
    { duration: "1h30m", cooldownMs: 5_400_000 },
  ])("accepts failure alert cooldown $duration", async ({ duration, cooldownMs }) => {
    const program = createCronProgram();

    await program.parseAsync(["edit", "job-1", "--failure-alert-cooldown", duration], {
      from: "user",
    });

    expect(callGatewayFromCli).toHaveBeenCalledWith("cron.update", expect.anything(), {
      id: "job-1",
      patch: { failureAlert: { cooldownMs } },
    });
  });

  it.each(["-1s", "not-a-duration", "999999999999999999d"])(
    "rejects invalid failure alert cooldown %s",
    async (duration) => {
      const errorSpy = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      const program = createCronProgram();

      try {
        await expect(
          program.parseAsync(["edit", "job-1", "--failure-alert-cooldown", duration], {
            from: "user",
          }),
        ).rejects.toMatchObject({ name: "ExitError", code: 1 });

        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining("Invalid --failure-alert-cooldown."),
        );
        expect(callGatewayFromCli).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    },
  );

  it("clears the thinking override with --clear-thinking (CLI parity with cron.update thinking:null)", async () => {
    const program = createCronProgram();

    await program.parseAsync(["edit", "job-1", "--clear-thinking"], { from: "user" });

    expect(callGatewayFromCli).toHaveBeenCalledWith(
      "cron.update",
      expect.objectContaining({ clearThinking: true }),
      {
        id: "job-1",
        patch: {
          payload: {
            kind: "agentTurn",
            thinking: null,
          },
        },
      },
    );
  });

  it("rejects combining --thinking with --clear-thinking", async () => {
    const errorSpy = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    const program = createCronProgram();

    await expect(
      program.parseAsync(["edit", "job-1", "--thinking", "high", "--clear-thinking"], {
        from: "user",
      }),
    ).rejects.toMatchObject({ name: "ExitError", code: 1 });

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("Use --thinking or --clear-thinking, not both"),
    );
    expect(callGatewayFromCli).not.toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it("documents the --clear-model flag alongside the sibling --clear-tools", () => {
    const editCommand = createCronProgram().commands.find((command) => command.name() === "edit");
    const help = editCommand?.helpInformation() ?? "";

    expect(help).toContain("--clear-model");
    expect(help).toContain("--clear-thinking");
    expect(help).toContain("--clear-tools");
  });

  it("clears the delivery channel with --clear-channel (CLI parity with cron.update channel:null)", async () => {
    const program = createCronProgram();

    await program.parseAsync(["edit", "job-1", "--clear-channel"], { from: "user" });

    expect(callGatewayFromCli).toHaveBeenCalledWith(
      "cron.update",
      expect.objectContaining({ clearChannel: true }),
      {
        id: "job-1",
        patch: { delivery: { channel: null } },
      },
    );
  });

  it("clears the delivery destination with --clear-to", async () => {
    const program = createCronProgram();

    await program.parseAsync(["edit", "job-1", "--clear-to"], { from: "user" });

    expect(callGatewayFromCli).toHaveBeenCalledWith(
      "cron.update",
      expect.objectContaining({ clearTo: true }),
      {
        id: "job-1",
        patch: { delivery: { to: null } },
      },
    );
  });

  it("clears the delivery thread id with --clear-thread-id", async () => {
    const program = createCronProgram();

    await program.parseAsync(["edit", "job-1", "--clear-thread-id"], { from: "user" });

    expect(callGatewayFromCli).toHaveBeenCalledWith(
      "cron.update",
      expect.objectContaining({ clearThreadId: true }),
      {
        id: "job-1",
        patch: { delivery: { threadId: null } },
      },
    );
  });

  it("clears the delivery account override with --clear-account", async () => {
    const program = createCronProgram();

    await program.parseAsync(["edit", "job-1", "--clear-account"], { from: "user" });

    expect(callGatewayFromCli).toHaveBeenCalledWith(
      "cron.update",
      expect.objectContaining({ clearAccount: true }),
      {
        id: "job-1",
        patch: { delivery: { accountId: null } },
      },
    );
  });

  it("sets a top-level completion reply style with --reply-style", async () => {
    const program = createCronProgram();

    await program.parseAsync(["edit", "job-1", "--reply-style", "top-level"], { from: "user" });

    expect(callGatewayFromCli).toHaveBeenCalledWith(
      "cron.update",
      expect.objectContaining({ replyStyle: "top-level" }),
      {
        id: "job-1",
        patch: { delivery: { replyStyle: "top-level" } },
      },
    );
  });

  it("clears the delivery reply style with --clear-reply-style", async () => {
    const program = createCronProgram();

    await program.parseAsync(["edit", "job-1", "--clear-reply-style"], { from: "user" });

    expect(callGatewayFromCli).toHaveBeenCalledWith(
      "cron.update",
      expect.objectContaining({ clearReplyStyle: true }),
      {
        id: "job-1",
        patch: { delivery: { replyStyle: null } },
      },
    );
  });

  it.each([
    { set: "--channel", value: "telegram", clear: "--clear-channel" },
    { set: "--to", value: "12345", clear: "--clear-to" },
    { set: "--thread-id", value: "42", clear: "--clear-thread-id" },
    { set: "--account", value: "writer", clear: "--clear-account" },
    { set: "--reply-style", value: "top-level", clear: "--clear-reply-style" },
  ])("rejects $set combined with $clear", async ({ set, value, clear }) => {
    const errorSpy = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    const program = createCronProgram();

    await expect(
      program.parseAsync(["edit", "job-1", set, value, clear], { from: "user" }),
    ).rejects.toMatchObject({ name: "ExitError", code: 1 });

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(`Use ${set} or ${clear}, not both`),
    );
    expect(callGatewayFromCli).not.toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it.each(["", "   "])("rejects blank --command-cwd %j", async (value) => {
    await expectCronEditRejection(["--command-cwd", value], "--command-cwd must not be blank");
  });

  it("rejects blank --command-cwd before loading an existing job", async () => {
    await expectCronEditRejection(
      ["--pacing-min", "30m", "--command-cwd", "   "],
      "--command-cwd must not be blank",
    );
  });

  it.each(["", "   "])("preserves --command-input %j as command stdin", async (value) => {
    await createCronProgram().parseAsync(["edit", "job-1", "--command-input", value], {
      from: "user",
    });

    expect(callGatewayFromCli).toHaveBeenCalledWith("cron.update", expect.anything(), {
      id: "job-1",
      patch: { payload: { kind: "command", input: value } },
    });
  });

  it("rejects --webhook combined with a delivery clear flag", async () => {
    const errorSpy = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    const program = createCronProgram();

    await expect(
      program.parseAsync(
        ["edit", "job-1", "--webhook", "https://example.invalid/hook", "--clear-channel"],
        { from: "user" },
      ),
    ).rejects.toMatchObject({ name: "ExitError", code: 1 });

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("--webhook cannot be combined with chat delivery options."),
    );
    expect(callGatewayFromCli).not.toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it.each(["", "not-a-url"])("rejects invalid --webhook %j before gateway RPC", async (value) => {
    await expectCronEditRejection(["--webhook", value], "--webhook must be a valid http(s) URL");
  });

  it("documents the delivery clear flags alongside the sibling --clear-model", () => {
    const editCommand = createCronProgram().commands.find((command) => command.name() === "edit");
    const help = editCommand?.helpInformation() ?? "";

    expect(help).toContain("--clear-channel");
    expect(help).toContain("--clear-to");
    expect(help).toContain("--clear-thread-id");
    expect(help).toContain("--clear-account");
  });

  it.each([
    ["--channel", "telegram"],
    ["--to", "+1234567890"],
    ["--account", "coordinator"],
    ["--thread-id", "42"],
  ])("rejects explicit chat delivery %s on main systemEvent cron edit", async (flag, value) => {
    const errorSpy = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    const program = createCronProgram();

    await expect(
      program.parseAsync(
        ["edit", "job-1", "--session", "main", "--system-event", "wakeup", flag, value],
        { from: "user" },
      ),
    ).rejects.toMatchObject({ name: "ExitError", code: 1 });

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "--channel, --to, --account, and --thread-id require a non-main agentTurn or command job with delivery.",
      ),
    );
    expect(callGatewayFromCli).not.toHaveBeenCalled();

    errorSpy.mockRestore();
  });
});
