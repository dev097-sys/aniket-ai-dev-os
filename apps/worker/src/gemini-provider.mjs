// Gemini Interactions API adapter. Server-side only; never expose its key to callers.
import { ProviderError } from "./provider-contract.mjs";

export const GEMINI_MODEL_ID = "gemini-3.8-flash";
const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const MAX_RESPONSE_BYTES = 256_000;
const MAX_ERROR_BODY_BYTES = 16_000;

async function readBoundedResponseText(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== "function") {
    throw new ProviderError("INVALID_RESPONSE", "Gemini response body is unavailable");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new ProviderError("INVALID_RESPONSE", "Gemini response exceeds the size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function classifyHttpError(status, providerMessage = "") {
  if (status === 401 || status === 403) {
    return new ProviderError("AUTHENTICATION", "Gemini authentication failed");
  }
  if (status === 429) {
    const quota = /quota|resource_exhausted|spend.?cap/i.test(providerMessage);
    return new ProviderError(
      quota ? "QUOTA_EXHAUSTED" : "RATE_LIMIT",
      quota ? "Gemini free-tier quota is exhausted" : "Gemini rate limit reached",
      { retryable: !quota }
    );
  }
  if (status === 400) {
    return new ProviderError("INVALID_REQUEST", "Gemini rejected the request");
  }
  if (status === 404) {
    return new ProviderError("UNAVAILABLE", "Gemini model or endpoint is unavailable");
  }
  if (status >= 500) {
    return new ProviderError("TRANSIENT", "Gemini service is temporarily unavailable", { retryable: true });
  }
  return new ProviderError("UNAVAILABLE", "Gemini request could not be completed");
}

function collectOutputText(payload) {
  if (!Array.isArray(payload.steps)) return "";
  return payload.steps
    .filter((step) => step && step.type === "model_output" && Array.isArray(step.content))
    .flatMap((step) => step.content)
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function mapUsage(usage) {
  if (!usage || typeof usage !== "object") return undefined;
  const mapped = {};
  if (Number.isInteger(usage.total_input_tokens) && usage.total_input_tokens >= 0) {
    mapped.inputTokens = usage.total_input_tokens;
  }
  if (Number.isInteger(usage.total_output_tokens) && usage.total_output_tokens >= 0) {
    mapped.outputTokens = usage.total_output_tokens;
  }
  return Object.keys(mapped).length ? mapped : undefined;
}

export function createGeminiProvider({ apiKey, fetchImpl = fetch } = {}) {
  return Object.freeze({
    async generate(request) {
      if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
        throw new ProviderError("AUTHENTICATION", "Gemini API key is not configured");
      }
      if (typeof fetchImpl !== "function") {
        throw new ProviderError("UNAVAILABLE", "Fetch implementation is unavailable");
      }

      const inputParts = [
        "Task type: " + request.taskType,
        request.context ? "Context:\n" + request.context : "",
        "Task:\n" + request.prompt,
      ].filter(Boolean);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), request.timeoutMs);

      try {
        const response = await fetchImpl(GEMINI_INTERACTIONS_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": apiKey.trim(),
          },
          body: JSON.stringify({
            model: GEMINI_MODEL_ID,
            input: inputParts.join("\n\n"),
            store: false,
            generation_config: {
              max_output_tokens: request.maxOutputTokens,
              thinking_level: "low",
            },
          }),
          signal: controller.signal,
        });

        if (!response || typeof response.ok !== "boolean") {
          throw new ProviderError("INVALID_RESPONSE", "Gemini returned an invalid HTTP response");
        }

        if (!response.ok) {
          let providerMessage = "";
          try {
            const errorText = await readBoundedResponseText(response, MAX_ERROR_BODY_BYTES);
            const errorBody = JSON.parse(errorText);
            providerMessage = typeof errorBody?.error?.message === "string" ? errorBody.error.message : "";
            if (typeof errorBody?.error?.status === "string") {
              providerMessage += " " + errorBody.error.status;
            }
          } catch {
            // Do not include raw provider bodies in errors or logs.
          }
          throw classifyHttpError(response.status, providerMessage);
        }

        let payload;
        try {
          const declaredLength = Number(response.headers?.get?.("content-length"));
          if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
            throw new ProviderError("INVALID_RESPONSE", "Gemini response exceeds the size limit");
          }
          const raw = await readBoundedResponseText(response, MAX_RESPONSE_BYTES);
          payload = JSON.parse(raw);
        } catch (error) {
          if (error instanceof ProviderError) throw error;
          throw new ProviderError("INVALID_RESPONSE", "Gemini returned malformed JSON", { cause: error });
        }

        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          throw new ProviderError("INVALID_RESPONSE", "Gemini returned a non-object response");
        }
        if (payload.status !== "completed") {
          throw new ProviderError("INVALID_RESPONSE", "Gemini did not complete the interaction");
        }
        if (payload.model && payload.model !== GEMINI_MODEL_ID) {
          throw new ProviderError("INVALID_RESPONSE", "Gemini returned an unexpected model");
        }

        const text = collectOutputText(payload);
        if (!text.trim()) {
          throw new ProviderError("INVALID_RESPONSE", "Gemini returned no text output");
        }

        const usage = mapUsage(payload.usage);
        return {
          providerId: "google-gemini",
          modelId: GEMINI_MODEL_ID,
          text,
          ...(usage ? { usage } : {}),
        };
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        if (controller.signal.aborted || (error && error.name === "AbortError")) {
          throw new ProviderError("TIMEOUT", "Gemini request timed out", { retryable: true });
        }
        throw new ProviderError("TRANSIENT", "Gemini network request failed", {
          retryable: true,
          cause: error,
        });
      } finally {
        clearTimeout(timeout);
      }
    },
  });
}
