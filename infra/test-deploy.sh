#!/usr/bin/env bash
# Tests for infra/deploy.sh: its tags, pruning and decisions, against the real script and real docker
# tags, without a real build, probe or swap.
#
#   infra/test-deploy.sh                                  # all cases
#   DEPLOY_SCRIPT=path/to/copy infra/test-deploy.sh       # run them against another copy (red tests)
#
# Never touches the live renderer: every run sets DEPLOY_IMAGE_REPO to a throwaway repository
# (gable-maps-deploytest-<pid>, refused if it is gable-maps), DEPLOY_CONTAINER to a name that does not
# exist, and DEPLOY_BUILD_CMD/PROBE_CMD/SWAP_CMD/VERIFY_CMD to stubs. The images are FROM scratch with
# a label (599 bytes). "Live" is a file the swap stub writes the current tag's id into. The source is
# a throwaway git repo. Temp files live in <repo>/.cache/deploy-test-* (gitignored, not /tmp) and are
# removed on any exit with the test images; the last checks assert both are gone.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/.." && pwd)"
script="${DEPLOY_SCRIPT:-$here/deploy.sh}"
R="gable-maps-deploytest-$$"
R2="gable-maps-deploytest2-$$"
DECOY="gable-maps-deploytest-$$-decoy"
[[ "$R" != gable-maps && "$R2" != gable-maps ]] || { echo "refusing: test repo is the live one"; exit 1; }

mkdir -p "$repo/.cache"
tmp="$(mktemp -d "$repo/.cache/deploy-test-XXXXXX")"
test_images() { docker images --format '{{.ID}}' --filter "label=gable.deploytest=$$" | sort -u; }
cleanup() {
  local ids
  ids="$(test_images)"
  [[ -n "$ids" ]] && docker rmi -f $ids >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

pass=0
failed=0
ok() { echo "  ok   $1"; pass=$((pass + 1)); }
no() { echo "  FAIL $1"; failed=$((failed + 1)); }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else no "$name"; fi; }
id_of() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || true; }
exists() { [[ -n "$(id_of "$1")" ]]; }
gone() { [[ -z "$(docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || true)" ]]; }

# A tiny image with a unique label, tagged <ref>; prints its id.
n=0
mkimage() {
  n=$((n + 1))
  printf 'FROM scratch\nLABEL gable.deploytest=%s gable.deploytest.n=%s\n' "$$" "$n" | docker build -q -t "$1" - >/dev/null
  id_of "$1"
}

# The source tree: a git repo with one commit; commit() adds one.
src="$tmp/src"
git init -q "$src"
git -C "$src" -c user.email=t@t -c user.name=t commit -q --allow-empty -m one
commit() { git -C "$src" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "c$RANDOM"; }

# Stubs. Each records that it ran; flag files make them fail.
mkdir -p "$tmp/bin"
cat > "$tmp/bin/build" <<EOF
#!/usr/bin/env bash
# build <tag> <sha>: a new image, or the current one again when \$T/build-same exists
echo "\$1" >> "$tmp/built"
if [[ -e "$tmp/build-same" ]]; then docker tag "$R:current" "\$1"; exit 0; fi
[[ ! -e "$tmp/build-fails" ]] || { echo "bun fell over" >&2; exit 1; }
printf 'FROM scratch\nLABEL gable.deploytest=%s org.opencontainers.image.revision=%s\n' "$$" "\$2" | docker build -q -t "\$1" - >/dev/null
EOF
cat > "$tmp/bin/probe" <<EOF
#!/usr/bin/env bash
echo "\$1" >> "$tmp/probed"
[[ ! -e "$tmp/probe-fails" ]]
EOF
cat > "$tmp/bin/swap" <<EOF
#!/usr/bin/env bash
# what compose would start: the current tag's image
echo swap >> "$tmp/swapped"
docker image inspect -f '{{.Id}}' "\$DEPLOY_IMAGE_REPO:current" > "$tmp/live"
EOF
cat > "$tmp/bin/verify" <<EOF
#!/usr/bin/env bash
# verify <expected id>: live is that id, and it is not the image marked bad
[[ "\$(cat "$tmp/live" 2>/dev/null)" == "\$1" ]] || exit 1
[[ "\$(cat "$tmp/bad-id" 2>/dev/null)" != "\$1" ]]
EOF
chmod +x "$tmp/bin/"*

# run_deploy [args] [-- VAR=value ...]: sets $rc and $last; clears the stubs' records first.
run_deploy() {
  local args=() envs=()
  while (( $# )); do [[ "$1" == -- ]] && { shift; envs=("$@"); break; }; args+=("$1"); shift; done
  rm -f "$tmp/built" "$tmp/probed" "$tmp/swapped"
  set +e
  env DEPLOY_REPO="$src" DEPLOY_IMAGE_REPO="$R" DEPLOY_CONTAINER="gable-maps-deploytest-none-$$" \
    DEPLOY_LIVE_URL="http://127.0.0.1:1" DEPLOY_BUILD_CMD="$tmp/bin/build" DEPLOY_PROBE_CMD="$tmp/bin/probe" \
    DEPLOY_SWAP_CMD="$tmp/bin/swap" DEPLOY_VERIFY_CMD="$tmp/bin/verify" "${envs[@]}" \
    "$script" "${args[@]}" > "$tmp/run.log" 2>&1
  rc=$?
  set -e
  last="$(tail -n 1 "$tmp/run.log")"
}
live() { cat "$tmp/live" 2>/dev/null || true; }
sha() { git -C "$src" rev-parse --short=12 HEAD; }
ran() { [[ -s "$tmp/$1" ]]; }

echo "uncommitted changes are refused before anything is built"
echo x > "$src/file"; git -C "$src" add file
run_deploy
check "exits 2" test "$rc" = 2
check "says so" grep -q '^deploy: FAIL uncommitted changes' <<< "$last"
check "nothing built or swapped" test ! -e "$tmp/built" -a ! -e "$tmp/swapped"
git -C "$src" -c user.email=t@t -c user.name=t commit -q -m file
echo y > "$src/untracked"
run_deploy -- DEPLOY_PROBE_CMD=/bin/false
check "an untracked file is not refused (it is not in the archive)" test "$rc" = 6
rm -f "$src/untracked"

echo "first deploy: nothing current yet"
run_deploy
A="$(id_of "$R:current")"
check "exits 0" test "$rc" = 0
check "says deployed" grep -q '^deploy: OK deployed current=' <<< "$last"
check "built the commit's tag" test "$(cat "$tmp/built")" = "$R:$(sha)"
check "probed it before the swap" test "$(cat "$tmp/probed")" = "$R:$(sha)"
check "live is the new image" test "$(live)" = "$A"
check "no previous" gone "$R:previous"

echo "second deploy: previous is the first"
commit; run_deploy
B="$(id_of "$R:current")"; SHA_B="$(sha)"
check "exits 0" test "$rc" = 0
check "current is new" test -n "$B" -a "$B" != "$A"
check "previous is the first" test "$(id_of "$R:previous")" = "$A"
check "live is the new image" test "$(live)" = "$B"

echo "third deploy prunes: only current + previous of this repository stay"
X="$(mkimage "$R:deadbeef0001")"           # a stray sha tag on its own image
docker tag "$B" "$R:latest"                 # the legacy tag, on the image that becomes previous
docker tag "$X" "$DECOY:current"             # another repository whose name starts like ours,
docker tag "$X" "$DECOY:abcdef123456"        # with our tag names: never touched
commit; run_deploy
C="$(id_of "$R:current")"
check "exits 0" test "$rc" = 0
check "current is new, previous is the second" test "$(id_of "$R:previous")" = "$B" -a "$C" != "$B"
check "the image pushed out of previous is deleted" gone "$A"
check "the stray sha tag is pruned" gone "$R:deadbeef0001"
check "the decoy's tags are untouched (and keep the stray image)" \
  test "$(id_of "$DECOY:abcdef123456")" = "$X" -a "$(id_of "$DECOY:current")" = "$X"
check "latest is pruned" gone "$R:latest"
check "the previous image itself stays" exists "$B"
check "previous and current keep their sha tags" \
  test "$(id_of "$R:$SHA_B")" = "$B" -a "$(id_of "$R:$(sha)")" = "$C"
check "the repository holds exactly current, previous and their sha tags" \
  test "$(docker images "$R" --format '{{.ID}}' | sort -u | wc -l)" = 2
check "no dangling test image was left behind" test -z "$(docker images -q --filter dangling=true --filter "label=gable.deploytest=$$")"

echo "deploying the live commit again builds nothing and moves nothing"
run_deploy
check "exits 0" test "$rc" = 0
check "says unchanged" grep -q '^deploy: OK unchanged' <<< "$last"
check "nothing built, probed or swapped" test ! -e "$tmp/built" -a ! -e "$tmp/probed" -a ! -e "$tmp/swapped"
check "previous kept" test "$(id_of "$R:previous")" = "$B" -a "$(id_of "$R:current")" = "$C"

echo "a rebuild that comes out as the live image moves nothing"
docker rmi "$R:$(sha)" >/dev/null                  # no sha tag to reuse: the build runs
touch "$tmp/build-same"; run_deploy; rm -f "$tmp/build-same"
check "it did build" test -s "$tmp/built"
check "exits 0" test "$rc" = 0
check "says unchanged" grep -q '^deploy: OK unchanged' <<< "$last"
check "previous kept (not overwritten by current)" test "$(id_of "$R:previous")" = "$B" -a "$(id_of "$R:current")" = "$C"
check "no probe, no swap" test ! -e "$tmp/probed" -a ! -e "$tmp/swapped"

echo "build fails: nothing moves"
touch "$tmp/build-fails"; commit; run_deploy; rm -f "$tmp/build-fails"
check "exits 5" test "$rc" = 5
check "no swap, tags as before" test ! -e "$tmp/swapped" -a "$(id_of "$R:current")" = "$C" -a "$(id_of "$R:previous")" = "$B"

echo "probe fails: live untouched"
touch "$tmp/probe-fails"; commit; run_deploy; rm -f "$tmp/probe-fails"
check "exits 6" test "$rc" = 6
check "says live untouched" grep -q '^deploy: FAIL probe failed .* untouched' <<< "$last"
check "no swap" test ! -e "$tmp/swapped"
check "live, current and previous as before" test "$(live)" = "$C" -a "$(id_of "$R:current")" = "$C" -a "$(id_of "$R:previous")" = "$B"
check "the failed build's tag and image are gone" gone "$R:$(sha)"

echo "the new image fails on the live port: put back"
cat > "$tmp/bin/build-bad" <<EOF
#!/usr/bin/env bash
"$tmp/bin/build" "\$@" && docker image inspect -f '{{.Id}}' "\$1" > "$tmp/bad-id"
EOF
chmod +x "$tmp/bin/build-bad"
commit; run_deploy -- DEPLOY_BUILD_CMD="$tmp/bin/build-bad"
bad="$(cat "$tmp/bad-id")"; rm -f "$tmp/bad-id"
check "exits 7" test "$rc" = 7
check "says put back" grep -q '^deploy: FAIL the new image .* put back on' <<< "$last"
check "swapped twice (to the new one and back)" test "$(wc -l < "$tmp/swapped")" = 2
check "live, current and previous as before" test "$(live)" = "$C" -a "$(id_of "$R:current")" = "$C" -a "$(id_of "$R:previous")" = "$B"
check "the bad image is gone" gone "$bad"

echo "rollback: one command back, and again forward"
run_deploy --rollback
check "exits 0" test "$rc" = 0
check "says rollback" grep -q '^deploy: OK rollback' <<< "$last"
check "nothing built or probed" test ! -e "$tmp/built" -a ! -e "$tmp/probed"
check "live and current are the previous, previous is the old current" \
  test "$(live)" = "$B" -a "$(id_of "$R:current")" = "$B" -a "$(id_of "$R:previous")" = "$C"
run_deploy --rollback
check "a second rollback goes forward again" test "$rc" = 0 -a "$(live)" = "$C" -a "$(id_of "$R:current")" = "$C"

echo "rollback to an image that fails on the live port: put back"
echo "$B" > "$tmp/bad-id"; run_deploy --rollback; rm -f "$tmp/bad-id"
check "exits 7" test "$rc" = 7
check "live, current and previous as before" test "$(live)" = "$C" -a "$(id_of "$R:current")" = "$C" -a "$(id_of "$R:previous")" = "$B"

echo "putting back fails too: renderer down, exit 8"
cat > "$tmp/bin/verify-never" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "$tmp/bin/verify-never"
commit; run_deploy -- DEPLOY_VERIFY_CMD="$tmp/bin/verify-never"
check "exits 8" test "$rc" = 8
check "says needs a human" grep -q 'needs a human' <<< "$last"
check "tags put back anyway" test "$(id_of "$R:current")" = "$C" -a "$(id_of "$R:previous")" = "$B"

echo "rollback with no previous: nothing touched"
mkimage "$R2:current" >/dev/null
rm -f "$tmp/live"
run_deploy --rollback -- DEPLOY_IMAGE_REPO="$R2"
check "exits 3" test "$rc" = 3
check "no swap" test ! -e "$tmp/swapped" -a ! -e "$tmp/live"

echo "a second deploy while one runs is refused"
exec 8>"$src/.cache/deploy.lock"; flock -n 8
commit; run_deploy
exec 8>&-
check "exits 4" test "$rc" = 4
check "nothing built" test ! -e "$tmp/built"

echo "cleanup"
cleanup; trap - EXIT
check "temp dir removed" test ! -e "$tmp"
check "test images removed" test -z "$(test_images)"
check "no test repository left" test -z "$(docker images --format '{{.Repository}}' | grep -E "^gable-maps-deploytest2?-$$" || true)"

echo "$pass passed, $failed failed"
(( failed == 0 ))
