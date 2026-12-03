import test from "node:test";
import assert from "node:assert/strict";
import {
  invokeProvider,
  ProviderError,
  validateProviderRequest,
  validateProviderResult,
} from "../src/provider-contract.mjs";

const validRequest = {
  taskType: "general",
  prompt: "Explain the purpose of a queue.",
  maxOutputTokens: 512,
  timeoutMs: 30000,
};

const validResult = {
  providerId: "fake",
  modelId: "fake-model-v1",
  text: "A queue holds work until a worker can process it.",
  usage: { inputTokens: 12, outputTokens: 11 },
};

function fakeProvider(result = validResult) {
  return { async generate(request) {
    assert.equal(request.taskType, "general");
    return result;
  } };
}

test("accepts and freezes a valid bounded request", () => {
  const request = validateProviderRequest(validRequest);
  assert.equal(request.prompt, validRequest.prompt);
  assert.equal(Object.isFrozen(request), true);
});

test("rejects an unsupported request field", () => {
  assert.throws(
    () => validateProviderRequest({ ...validRequest, apiKey: "must-not-be-here" }),
    (error) => error instanceof ProviderError && error.category === "INVALID_REQUEST",
  );
});

test("rejects prompts above the request limit", () => {
  assert.throws(
    () => validateProviderRequest({ ...validRequest, prompt: "x".repeat(8001) }),
    (error) => error.category === "INVALID_REQUEST",
  );
});

test("rejects invalid token and timeout limits", () => {
  assert.throws(() => validateProviderRequest({ ...validRequest, maxOutputTokens: 9000 }));
  assert.throws(() => validateProviderRequest({ ...validRequest, timeoutMs: 999 }));
});

test("accepts a valid provider result and usage metadata", () => {
  const result = validateProviderResult(validResult);
  assert.equal(result.providerId, "fake");
  assert.equal(result.usage.outputTokens, 11);
});

test("rejects missing provider metadata", () => {
  assert.throws(
    () => validateProviderResult({ text: "hello" }),
    (error) => error.category === "INVALID_RESPONSE",
  );
});

test("rejects malformed usage metadata", () => {
  assert.throws(
    () => validateProviderResult({ ...validResult, usage: { outputTokens: -1 } }),
    (error) => error.category === "INVALID_RESPONSE",
  );
});

test("rejects empty provider output", () => {
  assert.throws(
    () => validateProviderResult({ ...validResult, text: "   " }),
    (error) => error.category === "INVALID_RESPONSE",
  );
});

test("rejects output beyond the result limit", () => {
  assert.throws(
    () => validateProviderResult({ ...validResult, text: "x".repeat(50001) }),
    (error) => error.category === "INVALID_RESPONSE",
  );
});

test("invokes a fake provider and returns its validated result", async () => {
  const result = await invokeProvider(fakeProvider(), validRequest);
  assert.equal(result.text, validResult.text);
});

test("preserves classified provider errors", async () => {
  const provider = { async generate() {
    throw new ProviderError("QUOTA_EXHAUSTED", "Free quota exhausted");
  } };
  await assert.rejects(
    invokeProvider(provider, validRequest),
    (error) => error.category === "QUOTA_EXHAUSTED" && error.retryable === false,
  );
});

test("classifies unknown provider exceptions as retryable transient errors", async () => {
  const provider = { async generate() { throw new Error("network detail"); } };
  await assert.rejects(
    invokeProvider(provider, validRequest),
    (error) => error.category === "TRANSIENT" && error.retryable === true,
  );
});

test("fails closed when no provider is configured", async () => {
  await assert.rejects(
    invokeProvider(null, validRequest),
    (error) => error.category === "UNAVAILABLE",
  );
});
