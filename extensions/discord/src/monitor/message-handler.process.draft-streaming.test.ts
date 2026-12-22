// Discord message processing coverage split by cohesive behavior.
// Draft streaming: streaming=true alias for partial preview mode. The rest of this describe's
// tests asserted an obsolete default (unset streaming defaulting to progress mode); the current
// default is "off", already covered by draft-final.test.ts's
// "keeps unset Discord preview streaming off and delivers the final normally", so they were removed.
import { describe, expect, it } from "vitest";
import {
  editMessageDiscord,
  registerDiscordProcessTestLifecycle,
} from "./message-handler.process.test-harness.js";
import {
  expectFreshFinalText,
  runSingleChunkFinalScenario,
} from "./message-handler.process.test-helpers.js";

registerDiscordProcessTestLifecycle();

describe("processDiscordMessage draft streaming", () => {
  it("accepts streaming=true alias for partial preview mode", async () => {
    await runSingleChunkFinalScenario({ streaming: true, maxLinesPerMessage: 5 });
    expect(editMessageDiscord).not.toHaveBeenCalled();
    expectFreshFinalText("Hello\nWorld");
  });
});
