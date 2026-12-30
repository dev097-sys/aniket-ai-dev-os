import test from "node:test";
import assert from "node:assert/strict";
import {
  CAPABILITY_MANIFEST,
  listToolCapabilities,
  getToolDefinition,
  validateToolInput,
} from "../src/tool-registry.js";
import { validatePlanProposal, PLAN_LIMITS } from "../src/planner.js";

test("registry exposes only owner-scoped bounded read-only tools", () => {
  const manifest = listToolCapabilities();
  assert.equal(manifest.version, 1);
  assert.deepEqual(manifest.capability_categories, CAPABILITY_MANIFEST);
  assert.deepEqual(manifest.tools.map((tool) => tool.id), [
    "tasks.list", "tasks.get", "memories.search",
  ]);
  for (const tool of manifest.tools) {
    assert.equal(tool.owner, "platform-core");
    assert.equal(tool.capability, "READ_INTERNAL");
    assert.equal(tool.side_effects, false);
    assert.equal(tool.network_access, false);
    assert.ok(tool.max_input_bytes > 0 && tool.max_output_bytes > 0);
    assert.equal(tool.input_schema.additionalProperties, false);
  }
});

test("tool input validation rejects unknown fields, unsafe limits and malformed IDs", () => {
  assert.equal(validateToolInput("tasks.list", { limit: 21 }).error, "invalid_limit");
  assert.equal(validateToolInput("tasks.list", { sql: "DROP TABLE tasks" }).error, "unknown_tool_input_field");
  assert.equal(validateToolInput("tasks.get", { task_id: "not-a-uuid" }).error, "invalid_task_id");
  assert.equal(validateToolInput("memories.search", { query: "  " }).error, "invalid_query");
  assert.equal(validateToolInput("memories.search", { query: "UPSC", status: "PROPOSED" }).error, "unknown_tool_input_field");
  assert.equal(getToolDefinition("shell.exec"), null);
});

test("planner accepts a bounded ordered plan with dependencies", () => {
  const result = validatePlanProposal({
    goal: "Review current tasks and search my confirmed memories.",
    steps: [
      { id: "tasks", tool_id: "tasks.list", input: { limit: 5 } },
      { id: "memories", tool_id: "memories.search", input: { query: "study", limit: 3 }, depends_on: ["tasks"] },
    ],
  });
  assert.equal(result.error, undefined);
  assert.equal(result.value.version, 1);
  assert.equal(result.value.steps.length, 2);
  assert.deepEqual(result.value.steps[1].depends_on, ["tasks"]);
  assert.equal(result.value.budget.max_steps, PLAN_LIMITS.max_steps);
});

test("planner rejects forward references, duplicate identifiers and unknown tools", () => {
  assert.equal(validatePlanProposal({
    goal: "Invalid order",
    steps: [
      { id: "first", tool_id: "tasks.list", input: {}, depends_on: ["later"] },
      { id: "later", tool_id: "tasks.list", input: {} },
    ],
  }).error, "dependency_must_precede_step");
  assert.equal(validatePlanProposal({
    goal: "Duplicate IDs",
    steps: [
      { id: "same", tool_id: "tasks.list", input: {} },
      { id: "same", tool_id: "tasks.list", input: {} },
    ],
  }).error, "invalid_step_id");
  assert.equal(validatePlanProposal({
    goal: "Unknown tool",
    steps: [{ id: "run", tool_id: "shell.exec", input: { command: "id" } }],
  }).error, "tool_not_available");
});

test("planner rejects attempts to smuggle side effects and budgets", () => {
  assert.equal(validatePlanProposal({
    goal: "External write",
    steps: [{ id: "write", tool_id: "email.send", input: {} }],
  }).error, "tool_not_available");
  assert.equal(validatePlanProposal({
    goal: "Unknown root field",
    steps: [{ id: "read", tool_id: "tasks.list", input: {} }],
    budget: { max_steps: 1000 },
  }).error, "unknown_plan_field");
  assert.equal(validatePlanProposal({
    goal: "Too many steps",
    steps: Array.from({ length: PLAN_LIMITS.max_steps + 1 }, (_, i) => ({
      id: "step" + i, tool_id: "tasks.list", input: {},
    })),
  }).error, "invalid_step_count");
});
