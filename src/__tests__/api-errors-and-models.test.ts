/**
 * BOFF-25808: Claude API failures read as plain words with a code and a next
 * step (no raw JSON), and the model list comes from the Models API with a
 * short fallback.
 */
import { describe, expect, it } from "bun:test";

const {
  ClaudeApiError,
  claudeModelPrice,
  claudeModelsFromApi,
  describeClaudeApiError,
} = await import("../index.js");

/** The shape the Anthropic SDK throws: status, parsed body, raw-JSON message. */
function sdkError(status: number, type: string, message: string): Error {
  const body = { type: "error", error: { type, message } };
  const err = new Error(`${status} ${JSON.stringify(body)}`) as Error & {
    status: number;
    error: unknown;
  };
  err.status = status;
  err.error = body;
  return err;
}

describe("describeClaudeApiError", () => {
  it("turns the no-credit 400 into a plain message", () => {
    const out = describeClaudeApiError(
      sdkError(
        400,
        "invalid_request_error",
        "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
      ),
    );
    expect(out).toBeInstanceOf(ClaudeApiError);
    const e = out as InstanceType<typeof ClaudeApiError>;
    expect(e.code).toBe("CREDIT_EXHAUSTED");
    expect(e.message).toBe(
      "Claude could not answer: the Anthropic account for this API key has no credit left.",
    );
    expect(e.message).not.toContain("{");
    expect(e.nextStep).toContain("Plans & Billing");
    expect(e.status).toBe(400);
  });

  it("reads the JSON out of the message when the body is missing", () => {
    const err = new Error(
      '402 {"type":"error","error":{"type":"billing_error","message":"Payment required"}}',
    );
    const e = describeClaudeApiError(err) as InstanceType<
      typeof ClaudeApiError
    >;
    expect(e.code).toBe("CREDIT_EXHAUSTED");
  });

  it.each([
    [401, "authentication_error", "invalid x-api-key", "INVALID_CREDENTIAL"],
    [403, "permission_error", "no access", "PERMISSION_DENIED"],
    [404, "not_found_error", "model: claude-x", "MODEL_NOT_FOUND"],
    [429, "rate_limit_error", "slow down", "RATE_LIMITED"],
    [529, "overloaded_error", "Overloaded", "PROVIDER_OVERLOADED"],
    [500, "api_error", "Internal server error", "PROVIDER_ERROR"],
  ])("maps %i %s to %s", (status, type, message, code) => {
    const e = describeClaudeApiError(
      sdkError(status, type, message),
    ) as InstanceType<typeof ClaudeApiError>;
    expect(e.code).toBe(code);
    expect(e.message.startsWith("Claude could not answer:")).toBe(true);
    expect(e.message).not.toContain('"type"');
    expect(e.nextStep.length).toBeGreaterThan(0);
  });

  it("keeps the API's own words for a model that is not found", () => {
    const e = describeClaudeApiError(
      sdkError(404, "not_found_error", "model: claude-old"),
    );
    expect(e.message).toBe("Claude could not answer: model: claude-old");
  });

  it("leaves errors that are not API errors alone", () => {
    const plain = new Error("socket hang up");
    expect(describeClaudeApiError(plain)).toBe(plain);
    const already = new ClaudeApiError("x", "RATE_LIMITED", "wait");
    expect(describeClaudeApiError(already)).toBe(already);
    expect(describeClaudeApiError("text").message).toBe("text");
  });
});

describe("claudeModelsFromApi", () => {
  it("maps Models API entries and fills prices from the table", () => {
    const models = claudeModelsFromApi([
      {
        id: "claude-opus-5-6",
        display_name: "Claude Opus 5.6",
        max_input_tokens: 1_000_000,
        max_tokens: 128_000,
      },
      { id: "claude-haiku-4-5-20251001", display_name: "Claude Haiku 4.5" },
      { id: "claude-opus-5-6" },
      { id: "not-a-claude-model" },
    ]);
    expect(models.map((m) => m.id)).toEqual([
      "claude-opus-5-6",
      "claude-haiku-4-5-20251001",
    ]);
    expect(models[0]).toMatchObject({
      name: "Claude Opus 5.6",
      provider: "claude",
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      inputPricePerMToken: 4,
      outputPricePerMToken: 20,
    });
    expect(models[1]!.inputPricePerMToken).toBe(1);
  });

  it("uses the model ID as the name and zero prices for an unknown model", () => {
    const [m] = claudeModelsFromApi([{ id: "claude-future-9" }]);
    expect(m!.name).toBe("claude-future-9");
    expect(m!.inputPricePerMToken).toBe(0);
    expect(m!.contextWindow).toBe(200_000);
  });
});

describe("claudeModelPrice", () => {
  it("knows current and dated model IDs", () => {
    expect(claudeModelPrice("claude-sonnet-5-6")).toEqual([2, 10]);
    expect(claudeModelPrice("claude-haiku-4-5-20251001")).toEqual([1, 5]);
    expect(claudeModelPrice("gpt-x")).toBeUndefined();
  });
});
