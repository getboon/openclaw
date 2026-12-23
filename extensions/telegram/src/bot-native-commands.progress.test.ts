// Telegram tests cover plugin-command progress placeholder send/edit/
// button-preservation/fallback/cleanup, silent and rich-message error
// replies, topic-scoped and direct-message binding-context forwarding,
// and suppressed-reply handling. Native-command menu scoping/truncation,
// safe command-name filtering, callback-data routing, and peer reply-
// target/stop-cancellation behavior live in bot-native-commands.test.ts.
import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCommandBot,
  createNativeCommandTestParams,
  createPrivateCommandContext,
  deliverReplies,
  editMessageTelegram,
  emitTelegramMessageSentHooks,
  resetNativeCommandMenuMocks,
} from "./bot-native-commands.menu-test-support.js";
import { resetTelegramForumFlagCacheForTest } from "./bot/helpers.js";
import { pluginCommandMocks, resetPluginCommandMocks } from "./test-support/plugin-command.js";

let registerTelegramNativeCommands: typeof import("./bot-native-commands.js").registerTelegramNativeCommands;

type CommandBotHarness = ReturnType<typeof createCommandBot>;
type PlugCommandHarnessParams = {
  botHarness?: CommandBotHarness;
  cfg?: OpenClawConfig;
  command?: Record<string, unknown>;
  args?: string;
  result?: Record<string, unknown>;
  registerOverrides?: Partial<Parameters<typeof registerTelegramNativeCommands>[0]>;
};

function primePlugCommand(params: PlugCommandHarnessParams = {}) {
  pluginCommandMocks.getPluginCommandSpecs.mockReturnValue([
    {
      name: "plug",
      description: "Plugin command",
    },
  ] as never);
  pluginCommandMocks.matchPluginCommand.mockReturnValue({
    command: {
      key: "plug",
      requireAuth: false,
      ...params.command,
    },
    args: params.args,
  } as never);
  pluginCommandMocks.executePluginCommand.mockResolvedValue(
    (params.result ?? { text: "ok" }) as never,
  );
}

function registerPlugCommand(params: PlugCommandHarnessParams = {}) {
  const botHarness = params.botHarness ?? createCommandBot();
  primePlugCommand(params);
  registerTelegramNativeCommands({
    ...createNativeCommandTestParams(params.cfg ?? {}, {
      bot: botHarness.bot,
    }),
    ...params.registerOverrides,
  });
  const handler = botHarness.commandHandlers.get("plug");
  if (!handler) {
    throw new Error("expected plug command handler to be registered");
  }
  return {
    ...botHarness,
    handler,
  };
}

function firstCall(mock: { mock: { calls: Array<Array<unknown>> } }) {
  const call = mock.mock.calls.at(0);
  if (!call) {
    throw new Error("expected first mock call");
  }
  return call;
}

function firstCallArg(mock: { mock: { calls: Array<Array<unknown>> } }, argIndex = 0) {
  const arg = firstCall(mock)[argIndex];
  if (!arg || typeof arg !== "object") {
    throw new Error(`expected first mock call arg ${argIndex}`);
  }
  return arg as Record<string, unknown>;
}

function firstDeliverRepliesParams() {
  return firstCallArg(deliverReplies as unknown as { mock: { calls: Array<Array<unknown>> } });
}

function firstExecutePluginCommandParams() {
  return firstCallArg(
    pluginCommandMocks.executePluginCommand as unknown as {
      mock: { calls: Array<Array<unknown>> };
    },
  );
}

function replyAt(params: Record<string, unknown>, index = 0) {
  const replies = params.replies as Array<Record<string, unknown>> | undefined;
  const reply = replies?.[index];
  if (!reply) {
    throw new Error(`expected reply ${index}`);
  }
  return reply;
}

describe("registerTelegramNativeCommands", () => {
  beforeAll(async () => {
    ({ registerTelegramNativeCommands } = await import("./bot-native-commands.js"));
  });

  beforeEach(() => {
    resetTelegramForumFlagCacheForTest();
    resetNativeCommandMenuMocks();
    resetPluginCommandMocks();
  });

  it("uses plugin command metadata to send and edit a Telegram progress placeholder", async () => {
    const { handler, sendMessage, deleteMessage } = registerPlugCommand({
      args: "now",
      command: {
        nativeProgressMessages: {
          telegram:
            "Running this command now...\n\nI'll edit this message with the final result when it's ready.",
        },
      },
      result: {
        text: "Command completed successfully",
      },
    });

    await handler(
      createPrivateCommandContext({
        match: "now",
      }),
    );

    const sendMessageCall = firstCall(sendMessage);
    expect(sendMessageCall[0]).toBe(100);
    expect(String(sendMessageCall[1])).toContain("Running this command now");
    expect(sendMessageCall[2]).toBeUndefined();
    const editCall = firstCall(
      editMessageTelegram as unknown as { mock: { calls: Array<Array<unknown>> } },
    );
    expect(editCall[0]).toBe(100);
    expect(editCall[1]).toBe(999);
    expect(String(editCall[2])).toContain("Command completed successfully");
    expect((editCall[3] as { accountId?: string } | undefined)?.accountId).toBe("default");
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(deliverReplies).not.toHaveBeenCalled();
    const hookParams = firstCallArg(
      emitTelegramMessageSentHooks as unknown as { mock: { calls: Array<Array<unknown>> } },
    );
    expect(hookParams.chatId).toBe("100");
    expect(hookParams.content).toBe("Command completed successfully");
    expect(hookParams.messageId).toBe(999);
    expect(hookParams.success).toBe(true);
  });

  it("preserves Telegram buttons when editing a metadata-driven progress placeholder", async () => {
    const { handler, sendMessage, deleteMessage } = registerPlugCommand({
      args: "now",
      command: {
        nativeProgressMessages: { telegram: "Working on it..." },
      },
      result: {
        text: "Choose an option",
        channelData: {
          telegram: {
            buttons: [[{ text: "Approve", callback_data: "approve" }]],
          },
        },
      },
    });

    await handler(createPrivateCommandContext({ match: "now" }));

    expect(sendMessage).toHaveBeenCalledWith(100, "Working on it...", undefined);
    const editCall = firstCall(
      editMessageTelegram as unknown as { mock: { calls: Array<Array<unknown>> } },
    );
    expect(editCall[0]).toBe(100);
    expect(editCall[1]).toBe(999);
    expect(editCall[2]).toBe("Choose an option");
    expect((editCall[3] as { buttons?: unknown } | undefined)?.buttons).toEqual([
      [{ text: "Approve", callback_data: "approve" }],
    ]);
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(deliverReplies).not.toHaveBeenCalled();
  });

  it("falls back to a normal reply when a metadata-driven progress result is not editable", async () => {
    const { handler, sendMessage, deleteMessage } = registerPlugCommand({
      args: "now",
      command: {
        nativeProgressMessages: { telegram: "Working on it..." },
      },
      result: {
        text: "rich output",
        mediaUrl: "/tmp/render.png",
      },
    });

    await handler(
      createPrivateCommandContext({
        match: "now",
      }),
    );

    expect(sendMessage).toHaveBeenCalledWith(100, "Working on it...", undefined);
    expect(editMessageTelegram).not.toHaveBeenCalled();
    expect(deleteMessage).toHaveBeenCalledWith(100, 999);
    expect(replyAt(firstDeliverRepliesParams()).mediaUrl).toBe("/tmp/render.png");
  });

  it("falls back to a normal reply when a progress result has presentation controls", async () => {
    const presentation = {
      blocks: [
        {
          type: "buttons",
          buttons: [{ label: "Approve", action: { type: "callback", value: "/approve yes" } }],
        },
      ],
    };
    const { handler, sendMessage, deleteMessage } = registerPlugCommand({
      args: "now",
      command: {
        nativeProgressMessages: { telegram: "Working on it..." },
      },
      result: {
        text: "Approval required",
        presentation,
      },
    });

    await handler(createPrivateCommandContext({ match: "now" }));

    expect(sendMessage).toHaveBeenCalledWith(100, "Working on it...", undefined);
    expect(editMessageTelegram).not.toHaveBeenCalled();
    expect(deleteMessage).toHaveBeenCalledWith(100, 999);
    expect(replyAt(firstDeliverRepliesParams())).toMatchObject({
      text: "Approval required",
      presentation,
    });
  });

  it("cleans up the progress placeholder before falling back after an edit failure", async () => {
    const { handler, sendMessage, deleteMessage } = registerPlugCommand({
      args: "now",
      command: {
        nativeProgressMessages: { telegram: "Working on it..." },
      },
      result: {
        text: "Command completed successfully",
      },
    });
    editMessageTelegram.mockRejectedValueOnce(new Error("message to edit not found"));

    await handler(createPrivateCommandContext({ match: "now" }));

    expect(sendMessage).toHaveBeenCalledWith(100, "Working on it...", undefined);
    expect(editMessageTelegram).toHaveBeenCalledTimes(1);
    expect(deleteMessage).toHaveBeenCalledWith(100, 999);
    expect(replyAt(firstDeliverRepliesParams()).text).toBe("Command completed successfully");
  });

  it("cleans up the progress placeholder when Telegram suppresses a local exec approval reply", async () => {
    const { handler, sendMessage, deleteMessage } = registerPlugCommand({
      args: "now",
      command: {
        nativeProgressMessages: { telegram: "Working on it..." },
      },
      result: {
        text: "Approval required.\n\n```txt\n/approve 7f423fdc allow-once\n```",
        channelData: {
          execApproval: {
            approvalId: "7f423fdc-1111-2222-3333-444444444444",
            approvalSlug: "7f423fdc",
            allowedDecisions: ["allow-once", "allow-always", "deny"],
          },
        },
      },
      cfg: {
        channels: {
          telegram: {
            execApprovals: {
              enabled: true,
              approvers: ["12345"],
              target: "dm",
            },
          },
        },
      },
    });

    await handler(createPrivateCommandContext({ match: "now" }));

    expect(sendMessage).toHaveBeenCalledWith(100, "Working on it...", undefined);
    expect(deleteMessage).toHaveBeenCalledWith(100, 999);
    expect(editMessageTelegram).not.toHaveBeenCalled();
    expect(deliverReplies).not.toHaveBeenCalled();
  });

  it("sends plugin command error replies silently when silentErrorReplies is enabled", async () => {
    const { handler } = registerPlugCommand({
      cfg: {
        channels: {
          telegram: {
            silentErrorReplies: true,
          },
        },
      },
      result: {
        text: "plugin failed",
        isError: true,
      },
      registerOverrides: {
        telegramCfg: { silentErrorReplies: true } as TelegramAccountConfig,
      },
    });

    await handler(createPrivateCommandContext());

    const deliverParams = firstDeliverRepliesParams();
    expect(deliverParams.silent).toBe(true);
    expect(replyAt(deliverParams).isError).toBe(true);
  });

  it("uses rich messages for plugin command replies when enabled", async () => {
    const { handler } = registerPlugCommand({
      cfg: {
        channels: {
          telegram: {
            richMessages: true,
          },
        },
      },
      registerOverrides: {
        telegramCfg: { richMessages: true } as TelegramAccountConfig,
      },
    });

    await handler(createPrivateCommandContext());

    expect(firstDeliverRepliesParams().richMessages).toBe(true);
  });

  it("forwards topic-scoped binding context to Telegram plugin commands", async () => {
    const { handler } = registerPlugCommand();

    await handler({
      match: "",
      message: {
        message_id: 2,
        date: Math.floor(Date.now() / 1000),
        chat: {
          id: -1001234567890,
          type: "supergroup",
          title: "Forum Group",
          is_forum: true,
        },
        message_thread_id: 77,
        from: { id: 200, username: "bob" },
      },
    });

    const commandParams = firstExecutePluginCommandParams();
    expect(commandParams.channel).toBe("telegram");
    expect(commandParams.accountId).toBe("default");
    expect(commandParams.from).toBe("telegram:group:-1001234567890:topic:77");
    expect(commandParams.to).toBe("telegram:-1001234567890");
    expect(commandParams.messageThreadId).toBe(77);
  });

  it("treats Telegram forum #General commands as topic 1 when Telegram omits topic metadata", async () => {
    const getChat = vi.fn(async () => ({ id: -1001234567890, type: "supergroup", is_forum: true }));
    const { handler } = registerPlugCommand({
      botHarness: createCommandBot({ api: { getChat } }),
    });

    await handler({
      match: "",
      message: {
        message_id: 2,
        date: Math.floor(Date.now() / 1000),
        chat: {
          id: -1001234567890,
          type: "supergroup",
          title: "Forum Group",
        },
        from: { id: 200, username: "bob" },
      },
    });

    expect(getChat).toHaveBeenCalledWith(-1001234567890);
    const commandParams = firstExecutePluginCommandParams();
    expect(commandParams.accountId).toBe("default");
    expect(commandParams.from).toBe("telegram:group:-1001234567890:topic:1");
    expect(commandParams.to).toBe("telegram:-1001234567890");
    expect(commandParams.messageThreadId).toBe(1);
  });

  it("forwards direct-message binding context to Telegram plugin commands", async () => {
    const { handler } = registerPlugCommand();

    await handler(createPrivateCommandContext({ chatId: 100, userId: 200 }));

    const commandParams = firstExecutePluginCommandParams();
    expect(commandParams.channel).toBe("telegram");
    expect(commandParams.accountId).toBe("default");
    expect(commandParams.from).toBe("telegram:100");
    expect(commandParams.to).toBe("telegram:100");
    expect(commandParams.messageThreadId).toBeUndefined();
  });

  it("suppresses the fallback reply when a plugin command returns suppressReply: true", async () => {
    const { handler } = registerPlugCommand({
      result: { suppressReply: true },
    });

    await handler(createPrivateCommandContext());

    expect(deliverReplies).not.toHaveBeenCalled();
    expect(editMessageTelegram).not.toHaveBeenCalled();
  });

  it("uses bot topic capability for Telegram plugin command DM topic session keys", async () => {
    const { handler } = registerPlugCommand();

    await handler({
      ...createPrivateCommandContext({ chatId: 100, userId: 200, threadId: 77 }),
      me: { has_topics_enabled: true },
    });

    const commandParams = firstExecutePluginCommandParams();
    expect(commandParams.sessionKey).toBe("agent:main:main:thread:100:77");
    const deliveryParams = firstDeliverRepliesParams();
    expect(deliveryParams.sessionKeyForInternalHooks).toBe("agent:main:main:thread:100:77");
  });
});
