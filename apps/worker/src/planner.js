import { getToolDefinition, validateToolInput } from "./tool-registry.js";

export const PLAN_LIMITS = Object.freeze({
  max_steps: 12,
  max_execution_seconds: 120,
  max_output_bytes: 48000,
  max_input_bytes: 16000,
});

const STEP_ID_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const encoder = new TextEncoder();

export function validatePlanProposal(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "invalid_plan" };
  for (const key of Object.keys(data)) {
    if (key !== "goal" && key !== "steps") return { error: "unknown_plan_field" };
  }
  if (typeof data.goal !== "string" || !data.goal.trim() || data.goal.trim().length > 800) {
    return { error: "invalid_goal" };
  }
  if (!Array.isArray(data.steps) || data.steps.length < 1 || data.steps.length > PLAN_LIMITS.max_steps) {
    return { error: "invalid_step_count" };
  }

  const knownStepIds = new Set();
  const steps = [];
  let totalInputBytes = 0;
  let estimatedOutputBytes = 0;

  for (let index = 0; index < data.steps.length; index++) {
    const proposed = data.steps[index];
    if (!proposed || typeof proposed !== "object" || Array.isArray(proposed)) {
      return { error: "invalid_step" };
    }
    for (const key of Object.keys(proposed)) {
      if (!["id", "tool_id", "input", "depends_on"].includes(key)) {
        return { error: "unknown_step_field" };
      }
    }
    if (typeof proposed.id !== "string" || !STEP_ID_RE.test(proposed.id) || knownStepIds.has(proposed.id)) {
      return { error: "invalid_step_id" };
    }

    const tool = getToolDefinition(proposed.tool_id);
    if (!tool || !tool.enabled) return { error: "tool_not_available" };
    // M14/M15 intentionally compile only bounded, read-only internal tools.
    if (tool.capability !== "READ_INTERNAL" || tool.side_effects || tool.network_access) {
      return { error: "tool_capability_not_allowed_in_plan" };
    }
    const checkedInput = validateToolInput(tool.id, proposed.input === undefined ? {} : proposed.input);
    if (checkedInput.error) return { error: checkedInput.error };

    const dependencies = proposed.depends_on === undefined ? [] : proposed.depends_on;
    if (!Array.isArray(dependencies) || dependencies.length > 5 ||
        dependencies.some((id) => typeof id !== "string") ||
        new Set(dependencies).size !== dependencies.length) {
      return { error: "invalid_dependencies" };
    }
    // A dependency must already exist in the ordered prefix. This makes cycles
    // and forward references impossible without running graph code on user input.
    if (dependencies.some((id) => !knownStepIds.has(id))) return { error: "dependency_must_precede_step" };

    const inputBytes = encoder.encode(JSON.stringify(checkedInput.value)).byteLength;
    totalInputBytes += inputBytes;
    estimatedOutputBytes += tool.max_output_bytes;
    if (inputBytes > tool.max_input_bytes) return { error: "tool_input_too_large" };
    if (totalInputBytes > PLAN_LIMITS.max_input_bytes) return { error: "plan_input_budget_exceeded" };
    if (estimatedOutputBytes > PLAN_LIMITS.max_output_bytes) return { error: "plan_output_budget_exceeded" };

    knownStepIds.add(proposed.id);
    steps.push({
      step_id: proposed.id,
      tool_id: tool.id,
      input: checkedInput.value,
      depends_on: dependencies.slice(),
      capability: tool.capability,
      max_output_bytes: tool.max_output_bytes,
    });
  }

  return {
    value: {
      version: 1,
      goal: data.goal.trim(),
      steps,
      budget: {
        ...PLAN_LIMITS,
        estimated_output_bytes: estimatedOutputBytes,
        declared_input_bytes: totalInputBytes,
      },
    },
  };
}
