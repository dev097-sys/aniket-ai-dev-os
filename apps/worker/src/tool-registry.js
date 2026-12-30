// Reviewed, server-owned tool catalogue. Callers can select a tool ID but cannot
// register handlers, widen capabilities, or supply approval metadata.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TASK_STATUSES = new Set([
  "CREATED", "QUEUED", "RUNNING", "WAITING_FOR_APPROVAL", "WAITING_FOR_INPUT",
  "WAITING_FOR_PROVIDER", "VALIDATING", "COMPLETED", "RETRY_PENDING", "FAILED", "CANCELLED",
]);

export const CAPABILITY_MANIFEST = Object.freeze({
  READ_INTERNAL: Object.freeze({ policy: "ALLOW", approval: "NONE", external: false }),
  WRITE_INTERNAL: Object.freeze({ policy: "ALLOW", approval: "NONE", external: false }),
  EXTERNAL_READ: Object.freeze({ policy: "ALLOW_ALLOWLISTED", approval: "ALLOWLIST", external: true }),
  EXTERNAL_WRITE: Object.freeze({ policy: "REQUIRE_APPROVAL", approval: "OWNER", external: true }),
  DESTRUCTIVE: Object.freeze({ policy: "REQUIRE_APPROVAL", approval: "OWNER", external: true }),
  SECURITY_CHANGE: Object.freeze({ policy: "BLOCK", approval: "DIRECT_OWNER", external: false }),
  FINANCIAL: Object.freeze({ policy: "BLOCK", approval: "NEVER", external: true }),
});

const definitions = [
  {
    id: "tasks.list",
    version: 1,
    title: "List tasks",
    description: "Read a bounded list of the owner's task metadata.",
    owner: "platform-core",
    capability: "READ_INTERNAL",
    enabled: true,
    side_effects: false,
    network_access: false,
    max_input_bytes: 256,
    max_output_bytes: 8000,
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 20, default: 10 },
        status: { type: "string", enum: [...TASK_STATUSES] },
      },
    },
    output_schema: {
      type: "object",
      required: ["tasks"],
      properties: { tasks: { type: "array", maxItems: 20 } },
    },
  },
  {
    id: "tasks.get",
    version: 1,
    title: "Get task",
    description: "Read a task's safe detail fields and a bounded output preview.",
    owner: "platform-core",
    capability: "READ_INTERNAL",
    enabled: true,
    side_effects: false,
    network_access: false,
    max_input_bytes: 128,
    max_output_bytes: 5000,
    input_schema: {
      type: "object",
      additionalProperties: false,
      required: ["task_id"],
      properties: { task_id: { type: "string", format: "uuid" } },
    },
    output_schema: {
      type: "object",
      required: ["task"],
      properties: { task: { type: "object" } },
    },
  },
  {
    id: "memories.search",
    version: 1,
    title: "Search confirmed memories",
    description: "Search only CONFIRMED owner memories using bounded literal matching.",
    owner: "platform-core",
    capability: "READ_INTERNAL",
    enabled: true,
    side_effects: false,
    network_access: false,
    max_input_bytes: 512,
    max_output_bytes: 8000,
    input_schema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 120 },
        limit: { type: "integer", minimum: 1, maximum: 5, default: 5 },
      },
    },
    output_schema: {
      type: "object",
      required: ["memories"],
      properties: { memories: { type: "array", maxItems: 5 } },
    },
  },
];

export const TOOL_REGISTRY = Object.freeze(definitions.map((definition) => Object.freeze(definition)));

export function getToolDefinition(toolId) {
  return TOOL_REGISTRY.find((tool) => tool.id === toolId) || null;
}

export function listToolCapabilities() {
  return {
    version: 1,
    capability_categories: CAPABILITY_MANIFEST,
    tools: TOOL_REGISTRY.map((tool) => ({
      id: tool.id,
      version: tool.version,
      title: tool.title,
      description: tool.description,
      owner: tool.owner,
      capability: tool.capability,
      enabled: tool.enabled,
      side_effects: tool.side_effects,
      network_access: tool.network_access,
      max_input_bytes: tool.max_input_bytes,
      max_output_bytes: tool.max_output_bytes,
      input_schema: tool.input_schema,
      output_schema: tool.output_schema,
    })),
  };
}

export function validateToolInput(toolId, input) {
  const tool = getToolDefinition(toolId);
  if (!tool || !tool.enabled) return { error: "tool_not_available" };
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { error: "invalid_tool_input" };
  }
  let normalized;
  if (toolId === "tasks.list") {
    for (const key of Object.keys(input)) {
      if (key !== "limit" && key !== "status") return { error: "unknown_tool_input_field" };
    }
    const limit = input.limit === undefined ? 10 : input.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) return { error: "invalid_limit" };
    if (input.status !== undefined && (typeof input.status !== "string" || !TASK_STATUSES.has(input.status))) {
      return { error: "invalid_status" };
    }
    normalized = { limit };
    if (input.status !== undefined) normalized.status = input.status;
  } else if (toolId === "tasks.get") {
    if (Object.keys(input).some((key) => key !== "task_id")) return { error: "unknown_tool_input_field" };
    if (typeof input.task_id !== "string" || !UUID_RE.test(input.task_id)) return { error: "invalid_task_id" };
    normalized = { task_id: input.task_id };
  } else if (toolId === "memories.search") {
    if (Object.keys(input).some((key) => key !== "query" && key !== "limit")) return { error: "unknown_tool_input_field" };
    if (typeof input.query !== "string" || !input.query.trim() || input.query.trim().length > 120) {
      return { error: "invalid_query" };
    }
    const limit = input.limit === undefined ? 5 : input.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 5) return { error: "invalid_limit" };
    normalized = { query: input.query.trim(), limit };
  } else {
    return { error: "tool_not_available" };
  }
  const bytes = new TextEncoder().encode(JSON.stringify(normalized)).byteLength;
  if (bytes > tool.max_input_bytes) return { error: "tool_input_too_large" };
  return { value: normalized, tool };
}
