#!/usr/bin/env bash
# Local end-to-end check against `wrangler pages dev` on :8788.
# Uses temporary test accounts only; restores settings afterwards.
set -u
BASE=http://127.0.0.1:8788
JAR=$(mktemp)
J=$(curl -s -c "$JAR" "$BASE/api/config")
CSRF=$(grep -i csrf "$JAR" | awk '{print $7}')
pass=0; fail=0
ck() { # ck <label> <expected> <actual>
  if [ "$2" = "$3" ]; then pass=$((pass+1)); echo "PASS  $1"; else fail=$((fail+1)); echo "FAIL  $1 (expected=$2 actual=$3)"; fi
}
ckj() { # ckj <label> <jq-ish grep> ; expects "ok":true
  if echo "$1" | grep -q "$2"; then pass=$((pass+1)); echo "PASS  $3"; else fail=$((fail+1)); echo "FAIL  $3 -> $1"; fi
}
api() { # api <method> <path> [body]
  local m=$1 p=$2 b=${3:-}
  if [ -n "$b" ]; then
    curl -s -b "$JAR" -c "$JAR" -X "$m" "$BASE$p" \
      -H "content-type: application/json" -H "x-csrf-token: $CSRF" -H "origin: $BASE" --data "$b"
  else
    curl -s -b "$JAR" -c "$JAR" -X "$m" "$BASE$p" -H "x-csrf-token: $CSRF" -H "origin: $BASE"
  fi
}

echo "== 1. config / health =="
ckj "$J" '"ok":true' "config loads"
ckj "$(curl -s $BASE/api/health)" '"ok":true' "health ok"

echo "== 2. CSRF enforcement =="
R=$(curl -s -b "$JAR" -X POST "$BASE/api/auth/login" -H "content-type: application/json" --data '{"username":"nobody1","password":"Aa1#@3gH7kM2"}')
ckj "$R" '"code":"csrf"' "login without CSRF token rejected"

echo "== 3. registration gate while invite-only =="
R=$(api POST /api/auth/register '{"username":"probeuser1","password":"Aa1#@3gH7kM2","confirm":"Aa1#@3gH7kM2","invite_code":"deadbeef"}')
echo "  invite-mode register: $R"
echo "$R" | grep -q '"ok":true' && { fail=$((fail+1)); echo "FAIL  invite mode accepted a fake code"; } || { pass=$((pass+1)); echo "PASS  invite mode rejects bad code"; }

echo "== 4. flip to public registration (local only) =="
npx wrangler d1 execute album-library --local --command "UPDATE settings SET value='public' WHERE key='registration_mode';" >/dev/null 2>&1
# Raw SQL bypasses setSetting()'s cache invalidation, and the server holds its
# 30 s settings cache (D1 rows-read fix): wait for it to expire.
sleep 31
R=$(api POST /api/auth/register '{"username":"tester01","password":"Aa1#@3gH7kM2","confirm":"Aa1#@3gH7kM2"}')
ckj "$R" '"ok":true' "public registration creates account -> $R"
SIDCOOKIE=$(grep -c al_sess "$JAR" || true)

echo "== 5. login / me =="
curl -s -c "$JAR" "$BASE/api/config" >/dev/null
CSRF=$(grep -i csrf "$JAR" | awk '{print $7}')
R=$(api POST /api/auth/login '{"username":"tester01","password":"Aa1#@3gH7kM2"}')
ckj "$R" '"ok":true' "login works -> $R"
CSRF=$(grep -i csrf "$JAR" | awk '{print $7}')
R=$(api GET /api/auth/me)
ckj "$R" '"username":"tester01"' "me returns user"
echo "$R" | grep -q '"role_level":1' && { pass=$((pass+1)); echo "PASS  new user is Newbie (level 1)"; } || { fail=$((fail+1)); echo "FAIL  role not newbie -> $R"; }

echo "== 6. username uniqueness is case-insensitive =="
R=$(api POST /api/auth/register '{"username":"TESTER01","password":"Aa1#@3gH7kM2","confirm":"Aa1#@3gH7kM2"}')
echo "$R" | grep -q '"ok":true' && { fail=$((fail+1)); echo "FAIL  duplicate username accepted"; } || { pass=$((pass+1)); echo "PASS  duplicate (case-insensitive) rejected"; }

echo "== 7. albums =="
R=$(api POST /api/albums '{"name":"E2E Album","description":"temp","visibility":"private"}')
ckj "$R" '"ok":true' "create album -> $R"
ALB=$(echo "$R" | sed -n 's/.*"link_id":"\([^"]*\)".*/\1/p')
R=$(api GET "/api/albums/$ALB")
ckj "$R" '"name":"E2E Album"' "read album back (by hashed link token)"

echo "== 8. hierarchy: Newbie gets the read-only directory, nothing admin =="
R=$(api GET "/api/admin/users?limit=10")
ckj "$R" '"last_seen_at"' "newbie sees the read-only directory (rank + last seen)"
echo "$R" | grep -qE '"(flags|status|has_vault|password_vault)"' \
  && { fail=$((fail+1)); echo "FAIL directory leaks admin fields -> $R"; } \
  || { pass=$((pass+1)); echo "PASS directory exposes no admin fields"; }
R=$(api POST /api/admin/invitations '{"role":1}')
ckj "$R" '"code":"forbidden"' "newbie cannot create invitations"
R=$(api POST /api/library/lock)
ckj "$R" '"code":"forbidden"' "newbie cannot lock the library"
R=$(api GET "/api/admin/users/1/password")
ckj "$R" '"code":"forbidden"' "newbie cannot reveal passwords"
R=$(api POST '/api/videos/1/permanent-delete' '{}')
echo "$R" | grep -qE '"code":"(forbidden|auth|not_found|bad_request)"' && { pass=$((pass+1)); echo "PASS  newbie cannot permanent-delete"; } || { fail=$((fail+1)); echo "FAIL  permanent-delete -> $R"; }

echo "== 9. unauthenticated access =="
R=$(curl -s "$BASE/api/admin/settings")
echo "$R" | grep -qE '"code":"(auth|forbidden)"' && { pass=$((pass+1)); echo "PASS  anonymous blocked from admin settings"; } || { fail=$((fail+1)); echo "FAIL  anonymous admin access -> $R"; }

echo "== 10. search + library state =="
R=$(api GET "/api/search?q=hello&type=all")
ckj "$R" '"ok":true' "search works -> $R"
R=$(api GET /api/library)
ckj "$R" '"ok":true' "library state readable"

echo "== 11. logout =="
R=$(api POST /api/auth/logout '{}')
ckj "$R" '"ok":true' "logout ok"
R=$(api GET /api/auth/me)
echo "$R" | grep -q '"user":null' && { pass=$((pass+1)); echo "PASS  session ended"; } || { fail=$((fail+1)); echo "FAIL  still logged in -> $R"; }

echo "== 12. security headers =="
H=$(curl -s -D - -o /dev/null "$BASE/")
echo "$H" | grep -qi 'x-content-type-options: nosniff' && { pass=$((pass+1)); echo "PASS  nosniff"; } || { fail=$((fail+1)); echo "FAIL  nosniff"; }
echo "$H" | grep -qi 'content-security-policy' && { pass=$((pass+1)); echo "PASS  CSP"; } || { fail=$((fail+1)); echo "FAIL  CSP"; }
echo "$H" | grep -qi 'referrer-policy' && { pass=$((pass+1)); echo "PASS  referrer-policy"; } || { fail=$((fail+1)); echo "FAIL  referrer-policy"; }

echo "== 13. static pages =="
# Pages serves both /page.html (308 -> /page) and /page; follow the redirect.
for p in / /browse.html /upload.html /login.html /register.html /admin.html /moderation.html /notices.html /share.html /guest.html /profile.html /video.html /album.html; do
  c=$(curl -s -L -o /dev/null -w "%{http_code}" "$BASE$p")
  [ "$c" = "200" ] && { pass=$((pass+1)); } || { fail=$((fail+1)); echo "FAIL  $p -> $c"; }
done
echo "  static page check done"

echo
echo "== cleanup: delete test data, restore invite mode =="
npx wrangler d1 execute album-library --local --command "DELETE FROM albums WHERE name='E2E Album'; DELETE FROM sessions WHERE user_id=(SELECT id FROM users WHERE normalized_username='tester01'); DELETE FROM users WHERE normalized_username IN ('tester01','probeuser1'); DELETE FROM rate_limits; UPDATE settings SET value='invite' WHERE key='registration_mode';" >/dev/null 2>&1
echo "cleanup exit=$?"
# Let the 30 s settings cache expire so the NEXT run starts in invite mode.
sleep 31

echo
echo "RESULT: pass=$pass fail=$fail"
rm -f "$JAR"
