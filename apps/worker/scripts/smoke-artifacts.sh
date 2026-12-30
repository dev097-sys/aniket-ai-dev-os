#!/usr/bin/env bash
# M18 bounded D1 artifact API smoke suite; synthetic Markdown/text/JSON only.
set -Eeuo pipefail
BASE="${BASE:-http://127.0.0.1:18787}"
PW="$(sed -n 's/^APP_PASSWORD=//p' .dev.vars | head -n1)"
JAR="$(mktemp)"; BODY="$(mktemp)"
trap 'rm -f "$JAR" "$BODY"' EXIT
pass=0; fail=0
check() {
  if [[ "$2" == "$3" ]]; then echo "PASS $1 ($3)"; pass=$((pass+1));
  else echo "FAIL $1 (expected $2, got ${3:-<empty>})"; fail=$((fail+1)); fi
}
code() { curl -s -o "$BODY" -w '%{http_code}' "$@"; }
check "login" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -c "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d "{\"password\":\"$PW\"}" "$BASE/api/login")"
check "create Markdown artifact" 201 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d '{"name":"synthetic-notes.md","media_type":"text/markdown","content":"# Synthetic artifact\n\nThis is a CI-only document."}' "$BASE/api/artifacts")"
ID="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).id||""))' < "$BODY")"
[[ -n "$ID" ]] && { echo "PASS artifact ID returned"; pass=$((pass+1)); } || { echo "FAIL artifact ID returned"; fail=$((fail+1)); }
check "get artifact content" 200 "$(code -b "$JAR" "$BASE/api/artifacts/$ID")"
grep -q '"version":1' "$BODY" && grep -q 'Synthetic artifact' "$BODY" && { echo "PASS initial artifact content and version"; pass=$((pass+1)); } || { echo "FAIL initial artifact content/version"; fail=$((fail+1)); }
PATCH='{"expected_version":1,"content":"# Updated synthetic artifact\n\nRevision two."}'
check "update artifact with expected revision" 200 "$(code -b "$JAR" -X PATCH -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$PATCH" "$BASE/api/artifacts/$ID")"
grep -q '"version":2' "$BODY" && { echo "PASS artifact revision increments"; pass=$((pass+1)); } || { echo "FAIL artifact revision increment"; fail=$((fail+1)); }
STALE='{"expected_version":1,"content":"Stale update must not replace revision two."}'
check "stale artifact edit rejected" 409 "$(code -b "$JAR" -X PATCH -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$STALE" "$BASE/api/artifacts/$ID")"
check "invalid JSON artifact rejected" 400 "$(code -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d '{"name":"broken.json","media_type":"application/json","content":"{bad"}' "$BASE/api/artifacts")"
check "binary artifact MIME type rejected" 400 "$(code -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d '{"name":"binary.bin","media_type":"application/octet-stream","content":"not allowed"}' "$BASE/api/artifacts")"
check "secret-like artifact content rejected" 400 "$(code -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d '{"name":"secret.md","media_type":"text/markdown","content":"api_key=abcdef1234567890"}' "$BASE/api/artifacts")"
check "artifact listing excludes content" 200 "$(code -b "$JAR" "$BASE/api/artifacts?limit=10")"
if grep -q '"content"' "$BODY"; then echo "FAIL artifact listing leaks content"; fail=$((fail+1)); else echo "PASS artifact listing returns metadata only"; pass=$((pass+1)); fi
check "delete artifact" 200 "$(code -b "$JAR" -X DELETE -H "Origin: $BASE" "$BASE/api/artifacts/$ID")"
check "deleted artifact not retrievable" 404 "$(code -b "$JAR" "$BASE/api/artifacts/$ID")"
echo "RESULT: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
