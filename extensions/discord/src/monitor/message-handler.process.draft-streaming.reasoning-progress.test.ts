// Discord message processing coverage split by cohesive behavior.
// Draft streaming: raw-detail tool progress delivered through onItemEvent. The progress-label
// truncation and apply_patch summary tests here were confirmed exact duplicates (once corrected
// to the current bare-label-on-success behavior) of message-handler.process.draft-progress.test.ts's
// "keeps one configured summary through multiple tool calls" and
// message-handler.process.draft-reasoning.test.ts's "starts a quiet summary for a completed patch
// without exposing patch details", and were removed.
import { describe, expect, it } from "vitest";
import {
  createNoQueuedDispatchResult,
  dispatchInboundMessageForTest as dispatchInboundMessage,
  runProcessDiscordMessage,
  registerDiscordProcessTestLifecycle,
} from "./message-handler.process.test-harness.js";
import type { DispatchInboundParams } from "./message-handler.process.test-harness.js";
import {
  createAutomaticDraftContext,
  createMockDraftStreamForTest,
  useProgressDraftStartDelay,
} from "./message-handler.process.test-helpers.js";

registerDiscordProcessTestLifecycle();

describe("processDiscordMessage draft streaming", () => {
  it("omits a successful onItemEvent tool completion from the draft", async () => {
    const elapseProgressDraftStartDelay = useProgressDraftStartDelay();
    const draftStream = createMockDraftStreamForTest();

    dispatchInboundMessage.mockImplementationOnce(async (params?: DispatchInboundParams) => {
      await params?.replyOptions?.onToolStart?.({
        name: "exec",
        phase: "start",
        args: { command: "pnpm test -- --watch=false" },
        detailMode: "raw",
      });
      await elapseProgressDraftStartDelay();
      await params?.replyOptions?.onItemEvent?.({ progressText: "done" });
      return createNoQueuedDispatchResult();
    });

    const ctx = await createAutomaticDraftContext({
      discordConfig: {
        streaming: {
          mode: "progress",
          progress: {
            label: "Shelling",
          },
        },
      },
    });

    await runProcessDiscordMessage(ctx);

    expect(draftStream.update.mock.calls.map((call) => call[0])).toEqual(["Shelling"]);
  });

  it("omits a successful onItemEvent tool completion regardless of commandText config", async () => {
    const elapseProgressDraftStartDelay = useProgressDraftStartDelay();
    const draftStream = createMockDraftStreamForTest();

    dispatchInboundMessage.mockImplementationOnce(async (params?: DispatchInboundParams) => {
      await params?.replyOptions?.onToolStart?.({
        name: "exec",
        phase: "start",
        args: { command: "pnpm test -- --watch=false" },
        detailMode: "raw",
      });
      await elapseProgressDraftStartDelay();
      await params?.replyOptions?.onItemEvent?.({ progressText: "done" });
      return createNoQueuedDispatchResult();
    });

    const ctx = await createAutomaticDraftContext({
      discordConfig: {
        streaming: {
          mode: "progress",
          progress: {
            label: "Shelling",
            commandText: "status",
          },
        },
      },
    });

    await runProcessDiscordMessage(ctx);

    expect(draftStream.update.mock.calls.map((call) => call[0])).toEqual(["Shelling"]);
  });
});
