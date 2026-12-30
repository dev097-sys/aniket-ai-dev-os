import test from "node:test";
import assert from "node:assert/strict";
import { validateArtifactInput } from "../src/artifacts.js";

test("accepts bounded Markdown, text and valid JSON artifacts", () => {
  assert.equal(validateArtifactInput({
    name: "notes.md", media_type: "text/markdown", content: "# Synthetic notes",
  }).error, undefined);
  assert.equal(validateArtifactInput({
    name: "readme.txt", media_type: "text/plain", content: "Synthetic text",
  }).error, undefined);
  assert.equal(validateArtifactInput({
    name: "data.json", media_type: "application/json", content: "{\"ok\":true}",
  }).error, undefined);
});

test("rejects unapproved file types and malformed JSON", () => {
  assert.equal(validateArtifactInput({
    name: "anything.exe", media_type: "application/octet-stream", content: "synthetic",
  }).error, "invalid_media_type");
  assert.equal(validateArtifactInput({
    name: "broken.json", media_type: "application/json", content: "{broken",
  }).error, "invalid_json_content");
});

test("rejects unknown fields, oversized content and secret-like content", () => {
  assert.equal(validateArtifactInput({
    name: "safe.md", media_type: "text/markdown", content: "ok", owner_approved: true,
  }).error, "unknown_or_forbidden_field");
  assert.equal(validateArtifactInput({
    name: "large.md", media_type: "text/markdown", content: "x".repeat(50001),
  }).error, "invalid_content_length");
  assert.equal(validateArtifactInput({
    name: "secret.md", media_type: "text/markdown", content: "api_key=abcdef1234567890",
  }).error, "secret_like_content_rejected");
});

test("rejects invalid project and task links", () => {
  assert.equal(validateArtifactInput({
    name: "notes.md", media_type: "text/markdown", content: "x", project_id: "bad",
  }).error, "invalid_project_id");
  assert.equal(validateArtifactInput({
    name: "notes.md", media_type: "text/markdown", content: "x", task_id: "bad",
  }).error, "invalid_task_id");
});
