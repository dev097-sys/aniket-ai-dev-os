import test from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_TYPES,
  buildAgentContext,
  getAgentProfile,
  listAgentProfiles,
} from "../src/agent-registry.js";

test("registry contains the four server-owned specialist profiles", () => {
  assert.deepEqual(AGENT_TYPES, ["general", "research", "study", "coding"]);
  const registry = listAgentProfiles();
  assert.equal(registry.orchestration_mode, "single_specialist_per_task");
  assert.equal(registry.shared_policy_boundary, true);
  assert.equal(registry.profiles.length, 4);
  for (const profile of registry.profiles) {
    assert.deepEqual(profile.external_tools, []);
    assert.equal(profile.shell_access, false);
    assert.equal(profile.unrestricted_network, false);
    assert.equal(profile.external_side_effects, false);
    assert.ok(profile.budget.max_context_chars <= 12000);
    assert.ok(profile.budget.max_output_tokens <= 1024);
    assert.ok(profile.budget.timeout_ms <= 60000);
  }
});

test("specialist context contains explicit trusted role policy and denies false execution claims", () => {
  const context = buildAgentContext("coding");
  assert.match(context, /TRUSTED SPECIALIST ROLE POLICY/);
  assert.match(context, /Do not claim external actions/);
  assert.equal(getAgentProfile("shell"), null);
  assert.throws(() => buildAgentContext("shell"), /unknown_agent_type/);
});
