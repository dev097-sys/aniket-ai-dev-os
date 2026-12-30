import test from "node:test";
import assert from "node:assert/strict";
import { invokeProvider, ProviderError } from "../src/provider-contract.mjs";
import { createGeminiProvider, GEMINI_MODEL_ID } from "../src/gemini-provider.mjs";

const request = {
  taskType: "synthetic-test",
  prompt: "Return the word READY.",
  context: "This is synthetic test context only.",
  maxOutputTokens: 64,
  timeoutMs: 1000,
};

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function successPayload(overrides = {}) {
  return {
    id: "test-interaction",
    status: "completed",
    model: GEMINI_MODEL_ID,
    usage: { total_input_tokens: 12, total_output_tokens: 3 },
    steps: [
      { type: "thought", signature: "not-output" },
      { type: "model_output", content: [
        { type: "text", text: "REA" },
        { type: "text", text: "DY" },
      ] },
    ],
    ...overrides,
  };
}

test("sends a bounded Interactions request and maps completed output + usage", async () => {
  let captured;
  const provider = createGeminiProvider({
    apiKey: "test-secret",
    fetchImpl: async (url, options) => {
      captured = { url, options, body: JSON.parse(options.body) };
      return jsonResponse(successPayload());
    },
  });

  const result = await invokeProvider(provider, request);
  assert.equal(captured.url, "https://generativelanguage.googleapis.com/v1beta/interactions");
  assert.equal(captured.options.method, "POST");
  assert.equal(captured.options.headers["x-goog-api-key"], "test-secret");
  assert.equal(captured.options.headers["content-type"], "application/json");
  assert.equal(captured.body.model, GEMINI_MODEL_ID);
  assert.equal(captured.body.store, false);
  assert.equal(captured.body.generation_config.max_output_tokens, 64);
  assert.equal(captured.body.generation_config.thinking_level, "low");
  assert.match(captured.body.input, /synthetic-test/);
  assert.match(captured.body.input, /synthetic test context/);
  assert.match(captured.body.input, /Return the word READY/);
  assert.equal(result.providerId, "google-gemini");
  assert.equal(result.modelId, GEMINI_MODEL_ID);
  assert.equal(result.text, "READY");
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 3 });
  assert.equal(JSON.stringify(result).includes("test-secret"), false);
});

test("rejects a missing API key without making a request", async () => {
  let called = false;
  const provider = createGeminiProvider({ fetchImpl: async () => { called = true; } });
  await assert.rejects(
    invokeProvider(provider, request),
    (error) => error instanceof ProviderError && error.category === "AUTHENTICATION"
  );
  assert.equal(called, false);
});

test("maps 401 and 403 to non-retryable authentication errors", async () => {
  for (const status of [401, 403]) {
    const provider = createGeminiProvider({
      apiKey: "test-secret",
      fetchImpl: async () => jsonResponse({ error: { message: "private provider detail" } }, status),
    });
    await assert.rejects(
      invokeProvider(provider, request),
      (error) => error.category === "AUTHENTICATION" && error.retryable === false
    );
  }
});

test("maps ordinary 429 to retryable rate limit", async () => {
  const provider = createGeminiProvider({
    apiKey: "test-secret",
    fetchImpl: async () => jsonResponse({ error: { message: "Too many requests" } }, 429),
  });
  await assert.rejects(
    invokeProvider(provider, request),
    (error) => error.category === "RATE_LIMIT" && error.retryable === true
  );
});

test("maps quota 429 to non-retryable quota exhaustion without leaking provider text", async () => {
  const provider = createGeminiProvider({
    apiKey: "test-secret",
    fetchImpl: async () => jsonResponse({
      error: { status: "RESOURCE_EXHAUSTED", message: "free tier quota exceeded: sensitive detail" },
    }, 429),
  });
  await assert.rejects(
    invokeProvider(provider, request),
    (error) => error.category === "QUOTA_EXHAUSTED" &&
      error.retryable === false &&
      !error.message.includes("sensitive detail")
  );
});

test("maps invalid request and unavailable model statuses", async () => {
  for (const [status, category] of [[400, "INVALID_REQUEST"], [404, "UNAVAILABLE"]]) {
    const provider = createGeminiProvider({
      apiKey: "test-secret",
      fetchImpl: async () => jsonResponse({ error: { message: "provider detail" } }, status),
    });
    await assert.rejects(
      invokeProvider(provider, request),
      (error) => error.category === category && error.retryable === false
    );
  }
});

test("maps 5xx to retryable transient error", async () => {
  const provider = createGeminiProvider({
    apiKey: "test-secret",
    fetchImpl: async () => jsonResponse({ error: { message: "temporary failure" } }, 503),
  });
  await assert.rejects(
    invokeProvider(provider, request),
    (error) => error.category === "TRANSIENT" && error.retryable === true
  );
});

test("maps an aborted request to timeout", async () => {
  const provider = createGeminiProvider({
    apiKey: "test-secret",
    fetchImpl: async () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    },
  });
  await assert.rejects(
    invokeProvider(provider, request),
    (error) => error.category === "TIMEOUT" && error.retryable === true
  );
});

test("maps network failures to retryable transient errors", async () => {
  const provider = createGeminiProvider({
    apiKey: "test-secret",
    fetchImpl: async () => { throw new Error("network details must not escape"); },
  });
  await assert.rejects(
    invokeProvider(provider, request),
    (error) => error.category === "TRANSIENT" &&
      error.retryable === true &&
      !error.message.includes("network details")
  );
});

test("rejects incomplete interactions and empty model output", async () => {
  for (const payload of [
    successPayload({ status: "incomplete" }),
    successPayload({ steps: [{ type: "thought", signature: "only-thought" }] }),
  ]) {
    const provider = createGeminiProvider({
      apiKey: "test-secret",
      fetchImpl: async () => jsonResponse(payload),
    });
    await assert.rejects(
      invokeProvider(provider, request),
      (error) => error.category === "INVALID_RESPONSE"
    );
  }
});

test("rejects malformed, oversized, and unexpected-model responses", async () => {
  const cases = [
    async () => new Response("{not-json", { status: 200 }),
    async () => new Response("{}", {
      status: 200,
      headers: { "content-length": "300000" },
    }),
    async () => new Response("x".repeat(256_001), { status: 200 }),
    async () => jsonResponse("bare-string"),
    async () => jsonResponse(["array-response"]),
    async () => jsonResponse(successPayload({ model: "unexpected-model" })),
  ];
  for (const fetchImpl of cases) {
    const provider = createGeminiProvider({ apiKey: "test-secret", fetchImpl });
    await assert.rejects(
      invokeProvider(provider, request),
      (error) => error.category === "INVALID_RESPONSE"
    );
  }
});

test("omits invalid token usage metadata while preserving valid model text", async () => {
  const provider = createGeminiProvider({
    apiKey: "test-secret",
    fetchImpl: async () => jsonResponse(successPayload({
      usage: { total_input_tokens: -1, total_output_tokens: 2.5 },
    })),
  });

  const result = await invokeProvider(provider, request);
  assert.equal(result.text, "READY");
  assert.equal("usage" in result, false);
});

test("provider contract rejects credential fields before adapter invocation", async () => {
  let called = false;
  const provider = createGeminiProvider({
    apiKey: "test-secret",
    fetchImpl: async () => { called = true; return jsonResponse(successPayload()); },
  });
  await assert.rejects(
    invokeProvider(provider, { ...request, apiKey: "must-not-be-accepted" }),
    (error) => error.category === "INVALID_REQUEST"
  );
  assert.equal(called, false);
});

test("enforces response byte limit while streaming chunked bodies", async () => {
  const oversized = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(200_000));
      controller.enqueue(new Uint8Array(100_001));
    },
  });
  const provider = createGeminiProvider({
    apiKey: "test-secret",
    fetchImpl: async () => new Response(oversized, { status: 200 }),
  });
  await assert.rejects(
    invokeProvider(provider, request),
    (error) => error.category === "INVALID_RESPONSE" && /size limit/.test(error.message)
  );
});

test("bounds provider error bodies before parsing", async () => {
  const provider = createGeminiProvider({
    apiKey: "test-secret",
    fetchImpl: async () => new Response("x".repeat(20_000), { status: 503 }),
  });
  await assert.rejects(
    invokeProvider(provider, request),
    (error) => error.category === "TRANSIENT" && !error.message.includes("xxxxx")
  );
});
