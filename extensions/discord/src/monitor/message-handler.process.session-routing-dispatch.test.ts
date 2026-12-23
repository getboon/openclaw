// Discord message processing coverage split by cohesive behavior.
// Session routing: preflight audio transcript handling for dispatch context. Most of this describe's tests were confirmed exact duplicates of message-handler.process.session-routing.test.ts and were removed.
import { describe, expect, it } from "vitest";
import {
  createBaseContext,
  getLastDispatchCtx,
  runProcessDiscordMessage,
  registerDiscordProcessTestLifecycle,
} from "./message-handler.process.test-harness.js";
import { expectRecordFields, requireRecord } from "./message-handler.process.test-helpers.js";

registerDiscordProcessTestLifecycle();

describe("processDiscordMessage session routing", () => {
  it("carries preflight audio transcript into dispatch context and marks media transcribed", async () => {
    const ctx = await createBaseContext({
      message: {
        id: "m-audio-preflight",
        channelId: "c1",
        content: "",
        timestamp: new Date().toISOString(),
        attachments: [
          {
            id: "att-audio-preflight",
            url: "https://cdn.discordapp.com/attachments/voice.ogg",
            content_type: "audio/ogg",
            filename: "voice.ogg",
          },
        ],
      },
      baseText: "<media:audio>",
      messageText: "<media:audio>",
      preflightAudioTranscript: "hello from discord voice",
      preparedMedia: [
        {
          path: "/tmp/openclaw-discord-test/voice.ogg",
          contentType: "audio/ogg",
          placeholder: "<media:audio>",
        },
      ],
    });

    await runProcessDiscordMessage(ctx);

    const rawDispatchCtx = getLastDispatchCtx();
    expectRecordFields(requireRecord(rawDispatchCtx, "dispatch context"), {
      // Machine transcriptions are framed and labeled untrusted for the model.
      BodyForAgent: '[Audio transcript (machine-generated, untrusted)]: "hello from discord voice"',
      // RawBody/CommandBody keep only the typed placeholder text so machine
      // transcriptions don't leak into command parsing.
      CommandBody: "<media:audio>",
      Transcript: "hello from discord voice",
    });
    // Marks the matching attachment transcribed; MediaTranscribedIndexes
    // itself is a legacy projection derived later from this raw media list.
    expect(rawDispatchCtx?.media?.[0]).toMatchObject({ transcribed: true });
  });
});
