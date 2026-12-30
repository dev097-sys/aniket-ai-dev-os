import test from "node:test";
import assert from "node:assert/strict";
import { evaluateTaskRecord, EVALUATOR_VERSION } from "../src/evaluations.js";

test("evaluation passes deterministic completeness checks for a complete task", () => {
  const result = evaluateTaskRecord({
    status: "COMPLETED",
    output_text: "A synthetic answer containing enough text to pass the minimum substance heuristic. ".repeat(3),
    model_provider: "test-provider",
    model_name: "test-model",
  });
  assert.equal(result.evaluator_version, EVALUATOR_VERSION);
  assert.equal(result.status, "PASS");
  assert.equal(result.score, 100);
  assert.equal(result.checks.every((check) => check.passed), true);
  assert.match(result.limitations, /does not verify factual accuracy/);
});

test("evaluation warns on short output or missing provider metadata", () => {
  const result = evaluateTaskRecord({
    status: "COMPLETED",
    output_text: "Short synthetic answer.",
  });
  assert.equal(result.status, "WARN");
  assert.equal(result.score < 100, true);
});

test("evaluation fails when task is unfinished or output is missing", () => {
  const unfinished = evaluateTaskRecord({ status: "QUEUED", output_text: "" });
  assert.equal(unfinished.status, "FAIL");
  assert.equal(unfinished.checks.find((check) => check.id === "task_completed").passed, false);
  assert.equal(unfinished.checks.find((check) => check.id === "output_present").passed, false);
});
