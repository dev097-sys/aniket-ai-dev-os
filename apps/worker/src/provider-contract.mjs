// Provider boundary for server-side model adapters.
// This module makes no network requests and contains no provider credentials.

export const PROVIDER_ERROR_CATEGORIES = Object.freeze([
  "AUTHENTICATION",
  "RATE_LIMIT",
  "QUOTA_EXHAUSTED",
  "TIMEOUT",
  "TRANSIENT",
  "INVALID_REQUEST",
  "INVALID_RESPONSE",
  "UNAVAILABLE",
]);

const MAX_PROMPT_CHARS = 8000;
const MAX_CONTEXT_CHARS = 12000;
const MAX_OUTPUT_CHARS = 50000;
const MAX_OUTPUT_TOKENS = 8192;
const MAX_TIMEOUT_MS = 120000;

export class ProviderError extends Error {
  constructor(category, message, options = {}) {
    if (!PROVIDER_ERROR_CATEGORIES.includes(category)) {
      throw new TypeError("Unknown provider error category");
    }
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "ProviderError";
    this.category = category;
    this.retryable = options.retryable === true;
  }
}

function requireBoundedString(value, field, maxLength) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) {
    throw new ProviderError("INVALID_REQUEST", field + " must be a non-empty string within its size limit");
  }
}

export function validateProviderRequest(request) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new ProviderError("INVALID_REQUEST", "Provider request must be an object");
  }
  const allowed = new Set(["taskType", "prompt", "context", "maxOutputTokens", "timeoutMs"]);
  if (Object.keys(request).some((key) => !allowed.has(key))) {
    throw new ProviderError("INVALID_REQUEST", "Provider request contains an unsupported field");
  }

  requireBoundedString(request.taskType, "taskType", 64);
  requireBoundedString(request.prompt, "prompt", MAX_PROMPT_CHARS);

  if (request.context !== undefined &&
      (typeof request.context !== "string" || request.context.length > MAX_CONTEXT_CHARS)) {
    throw new ProviderError("INVALID_REQUEST", "context exceeds its size limit");
  }
  if (!Number.isInteger(request.maxOutputTokens) ||
      request.maxOutputTokens < 1 || request.maxOutputTokens > MAX_OUTPUT_TOKENS) {
    throw new ProviderError("INVALID_REQUEST", "maxOutputTokens is outside the allowed range");
  }
  if (!Number.isInteger(request.timeoutMs) ||
      request.timeoutMs < 1000 || request.timeoutMs > MAX_TIMEOUT_MS) {
    throw new ProviderError("INVALID_REQUEST", "timeoutMs is outside the allowed range");
  }

  return Object.freeze({
    taskType: request.taskType.trim(),
    prompt: request.prompt,
    ...(request.context === undefined ? {} : { context: request.context }),
    maxOutputTokens: request.maxOutputTokens,
    timeoutMs: request.timeoutMs,
  });
}

export function validateProviderResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new ProviderError("INVALID_RESPONSE", "Provider returned no result object");
  }
  if (typeof result.providerId !== "string" || !result.providerId.trim() || result.providerId.length > 100) {
    throw new ProviderError("INVALID_RESPONSE", "Provider result has an invalid providerId");
  }
  if (typeof result.modelId !== "string" || !result.modelId.trim() || result.modelId.length > 100) {
    throw new ProviderError("INVALID_RESPONSE", "Provider result has an invalid modelId");
  }
  if (typeof result.text !== "string" || result.text.trim().length === 0 || result.text.length > MAX_OUTPUT_CHARS) {
    throw new ProviderError("INVALID_RESPONSE", "Provider result text is missing or exceeds the output limit");
  }
  if (result.usage !== undefined) {
    const usage = result.usage;
    if (!usage || typeof usage !== "object" || Array.isArray(usage) ||
        Object.keys(usage).some((key) => !["inputTokens", "outputTokens"].includes(key)) ||
        Object.values(usage).some((value) => !Number.isInteger(value) || value < 0)) {
      throw new ProviderError("INVALID_RESPONSE", "Provider usage metadata is invalid");
    }
  }

  return Object.freeze({
    providerId: result.providerId,
    modelId: result.modelId,
    text: result.text,
    ...(result.usage === undefined ? {} : { usage: Object.freeze({ ...result.usage }) }),
  });
}

// All adapters implement generate(request) and return the validated result shape.
// Unknown adapter exceptions are classified as transient; adapters should throw
// ProviderError when they can identify a more precise failure category.
export async function invokeProvider(provider, request) {
  if (!provider || typeof provider.generate !== "function") {
    throw new ProviderError("UNAVAILABLE", "No model provider is configured");
  }

  const safeRequest = validateProviderRequest(request);
  try {
    return validateProviderResult(await provider.generate(safeRequest));
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError("TRANSIENT", "Provider request failed unexpectedly", {
      retryable: true,
      cause: error,
    });
  }
}
