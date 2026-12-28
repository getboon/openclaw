// Covers subagent report capture through the real chat.history projection and
// per-message byte limit, so the text caps and the placeholder limit stay compatible.
import { afterEach, describe, expect, it } from "vitest";
import {
  readSubagentOutput,
  testing as subagentOutputTesting,
} from "../../agents/subagent-announce-output.js";
import type { callGateway } from "../call.js";
import {
  projectRecentChatDisplayMessages,
  resolveEffectiveChatHistoryMaxChars,
} from "../chat-display-projection.js";
import {
  CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES,
  replaceOversizedChatHistoryMessages,
} from "./chat.js";

const SUBAGENT_SESSION_KEY = "agent:main:subagent:child";
const DEFAULT_REQUEST = { sessionKey: SUBAGENT_SESSION_KEY, limit: 100 };
const FIRST_REQUEST = { ...DEFAULT_REQUEST, maxChars: 32_000 };
const SECOND_REQUEST = { ...DEFAULT_REQUEST, maxChars: 16_000 };

type ChatHistoryParams = { sessionKey: string; limit?: number; maxChars?: number };

function text(value: string) {
  return { type: "text", text: value };
}

function assistant(...content: unknown[]) {
  return { role: "assistant", stopReason: "stop", content };
}

function readChatHistory(rawMessages: unknown[], params: ChatHistoryParams): unknown[] {
  const projected = projectRecentChatDisplayMessages(rawMessages, {
    maxChars: resolveEffectiveChatHistoryMaxChars(undefined, params.maxChars),
    maxMessages: params.limit,
  });
  return replaceOversizedChatHistoryMessages({
    messages: projected,
    maxSingleMessageBytes: CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES,
  }).messages;
}

function installChatHistory(rawMessages: unknown[]) {
  const requests: ChatHistoryParams[] = [];
  const callChatHistory = async (request: { method: string; params: ChatHistoryParams }) => {
    const { method, params } = request;
    if (method !== "chat.history" || params.sessionKey !== SUBAGENT_SESSION_KEY) {
      return { messages: [] };
    }
    requests.push(params);
    return { messages: readChatHistory(rawMessages, params) };
  };
  subagentOutputTesting.setDepsForTest({
    callGateway: callChatHistory as unknown as typeof callGateway,
  });
  return requests;
}

async function readOutputWithDefaultRequest(rawMessages: unknown[]) {
  const messages = readChatHistory(rawMessages, DEFAULT_REQUEST);
  subagentOutputTesting.setDepsForTest({
    callGateway: (async () => ({ messages })) as unknown as typeof callGateway,
  });
  return await readSubagentOutput(SUBAGENT_SESSION_KEY);
}

describe("subagent reports read through chat.history", () => {
  afterEach(() => {
    subagentOutputTesting.setDepsForTest();
  });

  it("returns a report longer than the default history text cap whole", async () => {
    const lastLine = "\nFINAL-LINE: 42 doors, 17 windows";
    const report = "r".repeat(28_000 - lastLine.length) + lastLine;
    const requests = installChatHistory([assistant(text(report))]);

    const output = await readSubagentOutput(SUBAGENT_SESSION_KEY);

    expect(output?.slice(-lastLine.length)).toBe(lastLine);
    expect(output).toBe(report);
    expect(requests).toStrictEqual([FIRST_REQUEST]);
  });

  it("cuts a report over the subagent output cap and marks it as truncated", async () => {
    const requests = installChatHistory([assistant(text("r".repeat(32_001)))]);

    const output = await readSubagentOutput(SUBAGENT_SESSION_KEY);

    expect(output).toBe(`${"r".repeat(32_000)}\n...(truncated)...`);
    expect(requests).toStrictEqual([FIRST_REQUEST]);
  });

  it("keeps a multibyte report at the cap under the message byte limit", async () => {
    const report = "漢".repeat(32_000);
    const requests = installChatHistory([assistant(text(report))]);

    const output = await readSubagentOutput(SUBAGENT_SESSION_KEY);

    expect(output).toBe(report);
    expect(requests).toStrictEqual([FIRST_REQUEST]);
  });

  it("keeps the text of a multi-block report that is oversized at the first cap", async () => {
    const messages = [assistant(text("漢".repeat(24_000)), text("字".repeat(24_000)))];
    const defaultOutput = await readOutputWithDefaultRequest(messages);
    const requests = installChatHistory(messages);

    const output = await readSubagentOutput(SUBAGENT_SESSION_KEY);

    expect(output).toContain("漢".repeat(16_000));
    expect(output).toContain("字".repeat(16_000));
    expect(output?.length).toBeGreaterThan(defaultOutput?.length ?? 0);
    expect(requests).toStrictEqual([FIRST_REQUEST, SECOND_REQUEST]);
  });

  it("returns a report whole when its reasoning makes the message oversized", async () => {
    const report = "漢".repeat(12_000);
    const reasoning = { type: "thinking", thinking: "思".repeat(40_000) };
    const requests = installChatHistory([assistant(reasoning, text(report))]);

    const output = await readSubagentOutput(SUBAGENT_SESSION_KEY);

    expect(output).toBe(report);
    expect(requests).toStrictEqual([FIRST_REQUEST, SECOND_REQUEST]);
  });

  it("falls back to the default cap when the message is oversized at both larger caps", async () => {
    const messages = [assistant(...["漢", "字", "語"].map((char) => text(char.repeat(24_000))))];
    const defaultOutput = await readOutputWithDefaultRequest(messages);
    const requests = installChatHistory(messages);

    const output = await readSubagentOutput(SUBAGENT_SESSION_KEY);

    expect(defaultOutput).toContain("漢".repeat(8_000));
    expect(output).toBe(defaultOutput);
    expect(requests).toStrictEqual([FIRST_REQUEST, SECOND_REQUEST, DEFAULT_REQUEST]);
  });

  it("does not retry for an oversized message that is not the selected output", async () => {
    const requests = installChatHistory([
      assistant(text("漢".repeat(24_000)), text("字".repeat(24_000))),
      { role: "user", content: [text("Continue.")] },
      assistant(text("final report")),
    ]);

    await expect(readSubagentOutput(SUBAGENT_SESSION_KEY)).resolves.toBe("final report");
    expect(requests).toStrictEqual([FIRST_REQUEST]);
  });
});
