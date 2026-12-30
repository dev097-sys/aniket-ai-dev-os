#!/usr/bin/env bash
# Local auth/session lifecycle smoke test. Never prints passwords or session tokens.
set -u
BASE="${BASE:-http://localhost:8787}"
PW="$(grep '^APP_PASSWORD=' .dev.vars | cut -d= -f2-)"
ROTATED_PW="ci-rotated-owner-password-2026-not-for-production"
JAR="$(mktemp)"; OLD_JAR="$(mktemp)"; HDR="$(mktemp)"
trap 'rm -f "$JAR" "$OLD_JAR" "$HDR"' EXIT
pass=0; fail=0

check() {
  if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1))
  else echo "FAIL $1 (expected $2, got $3)"; fail=$((fail+1)); fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
JSON='Content-Type: application/json'

check "health is public" 200 "$(code "$BASE/api/health")"
check "me without session" 401 "$(code "$BASE/api/me")"
check "unknown private route without session" 401 "$(code "$BASE/api/tasks")"
check "login without Origin" 403 "$(code -X POST -H "$JSON" -d '{"password":"x"}' "$BASE/api/login")"
check "login cross-origin" 403 "$(code -X POST -H 'Origin: http://evil.example' -H "$JSON" -d '{"password":"x"}' "$BASE/api/login")"
check "login malformed JSON" 400 "$(code -X POST -H "Origin: $BASE" -H "$JSON" -d '{bad' "$BASE/api/login")"
check "login wrong password" 401 "$(code -X POST -H "Origin: $BASE" -H "$JSON" -d '{"password":"definitely-wrong"}' "$BASE/api/login")"

LOGIN="$(curl -s -o /dev/null -D "$HDR" -c "$JAR" -w '%{http_code}' -X POST -H "Origin: $BASE" -H "$JSON" -d "{\"password\":\"$PW\"}" "$BASE/api/login")"
check "login correct password" 200 "$LOGIN"
COOKIE="$(grep -i '^set-cookie:' "$HDR" | tr -d '\r')"
echo "     cookie: $(echo "$COOKIE" | sed 's/=[^;]*/=<hidden>/')"
for flag in HttpOnly 'SameSite=Strict' 'Path=/' 'Max-Age='; do
  if echo "$COOKIE" | grep -qi "$flag"; then echo "PASS cookie has $flag"; pass=$((pass+1))
  else echo "FAIL cookie missing $flag"; fail=$((fail+1)); fi
done
if grep -qi '^cache-control: no-store' "$HDR"; then echo "PASS login response is no-store"; pass=$((pass+1))
else echo "FAIL login response not no-store"; fail=$((fail+1)); fi

check "me with session" 200 "$(code -b "$JAR" "$BASE/api/me")"
SESSIONS="$(curl -s -b "$JAR" "$BASE/api/security/sessions")"
if echo "$SESSIONS" | grep -q '"current":true'; then echo "PASS session list marks current session"; pass=$((pass+1))
else echo "FAIL session list missing current session"; fail=$((fail+1)); fi
cp "$JAR" "$OLD_JAR"

ROTATE_BODY="$(printf '{"current_password":"%s","new_password":"%s"}' "$PW" "$ROTATED_PW")"
ROTATE="$(curl -s -o /dev/null -D "$HDR" -c "$JAR" -w '%{http_code}' -X POST -b "$JAR" -H "Origin: $BASE" -H "$JSON" -d "$ROTATE_BODY" "$BASE/api/security/credential-rotation")"
check "credential rotation succeeds with current password" 200 "$ROTATE"
check "credential rotation invalidates the old session" 401 "$(code -b "$OLD_JAR" "$BASE/api/me")"
check "old credential no longer logs in" 401 "$(code -X POST -H "Origin: $BASE" -H "$JSON" -d "{\"password\":\"$PW\"}" "$BASE/api/login")"

NEW_LOGIN="$(curl -s -o /dev/null -c "$JAR" -w '%{http_code}' -X POST -H "Origin: $BASE" -H "$JSON" -d "{\"password\":\"$ROTATED_PW\"}" "$BASE/api/login")"
check "new credential logs in" 200 "$NEW_LOGIN"
cp "$JAR" "$OLD_JAR"
REVOKE="$(code -X POST -b "$JAR" -H "Origin: $BASE" "$BASE/api/security/sessions/revoke-all")"
check "revoke-all endpoint succeeds" 200 "$REVOKE"
check "revoke-all invalidates every session" 401 "$(code -b "$OLD_JAR" "$BASE/api/me")"

FINAL_LOGIN="$(curl -s -o /dev/null -c "$JAR" -w '%{http_code}' -X POST -H "Origin: $BASE" -H "$JSON" -d "{\"password\":\"$ROTATED_PW\"}" "$BASE/api/login")"
check "login works after global session revocation" 200 "$FINAL_LOGIN"
check "logout without Origin" 403 "$(code -X POST -b "$JAR" "$BASE/api/logout")"
check "me still valid after rejected logout" 200 "$(code -b "$JAR" "$BASE/api/me")"
check "logout with Origin" 200 "$(code -X POST -b "$JAR" -H "Origin: $BASE" "$BASE/api/logout")"
check "old cookie rejected after logout" 401 "$(code -b "$JAR" "$BASE/api/me")"

echo "RESULT: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
