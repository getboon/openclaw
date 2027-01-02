import { describe, expect, it } from "vitest";
import { stripEncryptedReasoningContentFields } from "./openai-responses-replay-messages-internal.js";

describe("stripEncryptedReasoningContentFields", () => {
  it("strips nested encrypted reasoning content from retry payloads without changing ids", () => {
    const params = {
      model: "gpt-5.5",
      stream: true,
      input: [
        {
          type: "reasoning",
          id: "rs_prior",
          encrypted_content: "ciphertext",
          summary: [{ type: "summary_text", text: "checked" }],
          nested: { encrypted_content: "nested-ciphertext", keep: "value" },
        },
        {
          type: "function_call",
          id: "fc_prior",
          call_id: "call_abc",
          name: "price_lookup",
          arguments: "{}",
        },
      ],
    };

    const { value, changed } = stripEncryptedReasoningContentFields(params);
    const stripped = value as typeof params;

    expect(changed).toBe(true);
    expect(stripped).not.toBe(params);
    const strippedFirst = stripped.input[0] as Record<string, unknown>;
    expect(strippedFirst).toMatchObject({
      type: "reasoning",
      id: "rs_prior",
      summary: [{ type: "summary_text", text: "checked" }],
      nested: { keep: "value" },
    });
    expect(strippedFirst).not.toHaveProperty("encrypted_content");
    expect(strippedFirst.nested).not.toHaveProperty("encrypted_content");
    expect(stripped.input[1]).toEqual(params.input[1]);
  });

  it("leaves compaction items untouched", () => {
    const params = {
      input: [{ type: "compaction", encrypted_content: "ciphertext", id: "comp_1" }],
    };

    const { value, changed } = stripEncryptedReasoningContentFields(params);

    expect(changed).toBe(false);
    expect(value).toBe(params);
  });
});
