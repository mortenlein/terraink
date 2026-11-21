#!/usr/bin/env bash
# Deploys the renderer (container gable-maps on 127.0.0.1:8215) with a way back:
#
#   infra/deploy.sh              # build HEAD, prove it on a scratch port, swap 8215 to it
#   infra/deploy.sh --rollback   # swap 8215 back to the previous image (run again to go forward)
#   infra/deploy.sh --status     # what current, previous and the live container are
#
# State is two docker tags: gable-maps:current is what 8215 runs (infra/compose.yml says
# `image: gable-maps:current`, so the compose file stays the one truth for the container's config
# and a plain `docker compose -f infra/compose.yml up -d` recreates exactly the live image), and
# gable-maps:previous is the one before. Each build is also tagged gable-maps:<12-char sha> and
# labelled org.opencontainers.image.revision=<full sha>. Only current + previous are kept: any other
# gable-maps:<sha> tag, the legacy gable-maps:latest, and the image a deploy pushes out of
# `previous` are removed (only repository gable-maps, never -f, never an image a container uses).
#
# Deploy, each step only after the one before succeeded:
#   1. The lock <repo>/.cache/deploy.lock (flock -n): a second deploy exits.
#   2. A tree with uncommitted changes to tracked files is refused: the image is built from the
#      commit (`git archive HEAD | docker build -`), so the sha tag is exactly that commit, and an
#      edit you meant to ship would silently not be in it. Untracked files are not in the archive.
#   3. Build gable-maps:<sha>, or reuse it when it exists with this commit's revision label (a
#      rebuild gets a new id). If that image is already current, nothing moves (deploying the live
#      commit again must not push the real previous out); the live service is verified and it ends.
#   4. Probe: the new image as a throwaway container (--rm, label com.gable.project=gable-maps-probe)
#      on a free scratch port in 127.0.0.1:9000-9099, on the compose network so it reaches
#      gable-maps-tiles, with the compose file's environment and memory limit. It gets no geocode
#      cache volume: it writes into its own container layer, gone with --rm, never the live cache.
#      It must answer /health and render one real PNG (POST /render, Mo i Rana, README's example).
#      A failed probe removes the new tag; the live container is not touched.
#   5. Swap: previous := current, current := new, `compose up -d --no-deps --force-recreate maps`
#      (a few seconds without the renderer). Then /health on 8215 (polled, not Docker's 30 s
#      healthcheck), the container's image id equals gable-maps:current, and one render on 8215.
#      If that fails, the tags are put back and the old image is started again and verified.
#   6. Prune as above.
# --rollback swaps current and previous and verifies the same way (and swaps back on failure).
#
# The last line is always one of:
#   deploy: OK <action> current=<id> (<revision>) previous=<id> (<revision>)
#   deploy: FAIL <reason>
# Exit codes: 0 OK, 2 uncommitted changes, 3 no previous image to roll back to, 4 locked, 5 build
# failed, 6 probe failed (live untouched), 7 the new image failed on 8215 (put back on the old one),
# 8 putting the old one back did not bring 8215 up (renderer down: needs a human), 1 anything else.
#
# Overrides for tests (infra/test-deploy.sh), not for production use: DEPLOY_REPO (the git tree to
# build), DEPLOY_IMAGE_REPO (default gable-maps), DEPLOY_CONTAINER (default gable-maps),
# DEPLOY_LIVE_URL (default http://127.0.0.1:8215), DEPLOY_BUILD_CMD (gets <tag> <full sha>),
# DEPLOY_PROBE_CMD (gets <tag>), DEPLOY_SWAP_CMD, DEPLOY_VERIFY_CMD (gets the expected image id).
# DEPLOY_PROBE_ENV="K=V ..." adds environment to the probe only (the red test breaks TILE_URL).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "${DEPLOY_REPO:-$here/..}" && pwd)"
compose_file="$here/compose.yml"
R="${DEPLOY_IMAGE_REPO:-gable-maps}"
container="${DEPLOY_CONTAINER:-gable-maps}"
live_url="${DEPLOY_LIVE_URL:-http://127.0.0.1:8215}"
result=""
reason=""
rc_fail=1
probe_name=""
tmp=""

finish() {
  local rc=$?
  [[ -n "$probe_name" ]] && docker rm -f -v "$probe_name" >/dev/null 2>&1 || true
  [[ -n "$tmp" ]] && rm -rf "$tmp"
  if [[ -z "$result" ]]; then
    result="FAIL ${reason:-unexpected exit $rc}"
    (( rc == 0 )) && rc=$rc_fail
  fi
  echo "deploy: $result"
  exit "$rc"
}
trap finish EXIT
fail() { reason="$1"; rc_fail="$2"; exit "$2"; }
log() { echo "$(date -u +%FT%TZ) $*"; }

img_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || true; }
short() { [[ -n "$1" ]] && echo "${1#sha256:}" | cut -c1-12 || echo none; }
revision() {
  [[ -n "$(img_id "$1")" ]] || { echo -; return; }
  local r
  r="$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1" 2>/dev/null || true)"
  [[ -n "$r" && "$r" != "<no value>" ]] && echo "${r:0:12}" || echo "unknown revision"
}
describe() { echo "current=$(short "$(img_id "$R:current")") ($(revision "$R:current")) previous=$(short "$(img_id "$R:previous")") ($(revision "$R:previous"))"; }
live_id() { docker inspect -f '{{.Image}}' "$container" 2>/dev/null || true; }

mkdir -p "$repo/.cache"
tmp="$(mktemp -d "$repo/.cache/deploy-XXXXXX")"

# The render every check asks for: README's example, small, flat, with the label and pin.
RENDER_BODY='{"lat":66.3128,"lng":14.1428,"zoom":14,"width":600,"height":400,"preset":"paper-warm","label":"deploy probe","format":"png"}'
health_ok() { # health_ok <base url> <seconds>
  local i
  for (( i = 0; i < $2 * 2; i++ )); do
    [[ "$(curl -fsS --max-time 5 "$1/health" 2>/dev/null || true)" == *'"ok":true'* ]] && return 0
    sleep 0.5
  done
  log "no healthy /health at $1 after $2 s"
  return 1
}
render_ok() { # render_ok <base url>: one PNG, not an error page
  local out="$tmp/render.png" meta bytes
  rm -f "$out"
  meta="$(curl -sS --max-time 60 -o "$out" -w '%{http_code} %{content_type}' -X POST "$1/render" \
    -H 'Content-Type: application/json' -d "$RENDER_BODY" 2>&1 || true)"
  bytes=$(stat -c %s "$out" 2>/dev/null || echo 0)
  if [[ "$meta" != "200 image/png"* ]] || [[ "$(head -c 4 "$out" 2>/dev/null | od -An -tx1 | tr -d ' \n')" != 89504e47 ]] || (( bytes < 1000 )); then
    log "render at $1 failed: $meta, $bytes bytes: $(head -c 300 "$out" 2>/dev/null | tr -cd '[:print:]')"
    return 1
  fi
  log "render at $1: $bytes bytes PNG"
}

build() { # build <tag> <full sha>
  if [[ -n "${DEPLOY_BUILD_CMD:-}" ]]; then "$DEPLOY_BUILD_CMD" "$1" "$2"; return; fi
  git -C "$repo" archive --format=tar "$2" \
    | docker build --label "org.opencontainers.image.revision=$2" -t "$1" -
}

probe() { # probe <tag>
  if [[ -n "${DEPLOY_PROBE_CMD:-}" ]]; then "$DEPLOY_PROBE_CMD" "$1"; return; fi
  local cfg network mem port p args=() kv
  cfg="$(docker compose -f "$compose_file" config --format json)"
  network="$(jq -r '.networks.default.name' <<< "$cfg")"
  mem="$(jq -r '.services.maps.mem_limit // empty' <<< "$cfg")"
  while IFS= read -r kv; do args+=(-e "$kv"); done < <(jq -r '.services.maps.environment // {} | to_entries[] | "\(.key)=\(.value)"' <<< "$cfg")
  for kv in ${DEPLOY_PROBE_ENV:-}; do args+=(-e "$kv"); done
  [[ -n "$mem" ]] && args+=(--memory "$mem")
  port=""
  for (( p = 9000; p <= 9099; p++ )); do
    if [[ -z "$(ss -Htln "sport = :$p" 2>/dev/null)" ]]; then port=$p; break; fi
  done
  [[ -n "$port" ]] || { log "probe: no free port in 9000-9099"; return 1; }
  probe_name="gable-maps-probe-$$"
  log "probe: $1 as $probe_name on 127.0.0.1:$port (network $network)"
  docker run -d --rm --init --name "$probe_name" --label com.gable.project=gable-maps-probe \
    --network "$network" -p "127.0.0.1:$port:3000" "${args[@]}" "$1" >/dev/null || return 1
  local ok=0
  health_ok "http://127.0.0.1:$port" 60 && render_ok "http://127.0.0.1:$port" || ok=1
  (( ok == 0 )) || docker logs --tail 20 "$probe_name" 2>&1 | sed 's/^/  probe log: /'
  docker rm -f -v "$probe_name" >/dev/null 2>&1 || true
  probe_name=""
  return $ok
}

swap() {
  if [[ -n "${DEPLOY_SWAP_CMD:-}" ]]; then bash -c "$DEPLOY_SWAP_CMD"; return; fi
  docker compose -f "$compose_file" up -d --no-deps --force-recreate maps
}

verify_live() { # verify_live <expected image id>
  if [[ -n "${DEPLOY_VERIFY_CMD:-}" ]]; then "$DEPLOY_VERIFY_CMD" "$1"; return; fi
  health_ok "$live_url" 90 || return 1
  local running
  running="$(live_id)"
  [[ "$running" == "$1" ]] || { log "$container runs $(short "$running"), expected $(short "$1")"; return 1; }
  render_ok "$live_url"
}

# Tag `name` at image `id`, or remove the tag when id is empty.
set_tag() { if [[ -n "$2" ]]; then docker tag "$2" "$R:$1"; else docker rmi "$R:$1" >/dev/null 2>&1 || true; fi; }

# An image that lost its last tag in a move: delete it, unless it is current or previous or a
# container still uses it (docker rmi without -f refuses that by itself).
drop_untagged() {
  local id="$1" cur prev
  [[ -n "$id" ]] || return 0
  cur="$(img_id "$R:current")"; prev="$(img_id "$R:previous")"
  [[ "$id" == "$cur" || "$id" == "$prev" ]] && return 0
  [[ "$(docker image inspect -f '{{len .RepoTags}}' "$id" 2>/dev/null || echo x)" == 0 ]] || return 0
  if docker rmi "$id" >/dev/null 2>&1; then log "removed untagged image $(short "$id")"; else log "kept untagged image $(short "$id") (in use)"; fi
}

prune() {
  local cur prev tag id
  cur="$(img_id "$R:current")"; prev="$(img_id "$R:previous")"
  while IFS= read -r tag; do
    [[ "$tag" =~ ^[0-9a-f]{7,40}$ || "$tag" == latest ]] || continue
    id="$(img_id "$R:$tag")"
    if [[ "$tag" == latest || ( "$id" != "$cur" && "$id" != "$prev" ) ]]; then
      if docker rmi "$R:$tag" >/dev/null 2>&1; then log "pruned $R:$tag ($(short "$id"))"; else log "could not prune $R:$tag (in use)"; fi
    fi
  done < <(docker images "$R" --format '{{.Tag}}')
}

# Puts the tags back to (cur, prev) and the old image on 8215; exits 7 or 8.
put_back() { # put_back <cur> <prev> <why> [image this run built, to drop once untagged]
  local cur="$1" prev="$2" why="$3" built="${4:-}"
  log "$why: putting $(short "$cur") back on $container"
  set_tag current "$cur"
  set_tag previous "$prev"
  drop_untagged "$built"
  if [[ -z "$cur" ]]; then fail "$why; there was no earlier image to put back: renderer needs a human" 8; fi
  swap || log "swap command failed"
  verify_live "$cur" || fail "$why, and putting $(short "$cur") back did not bring $container up: renderer down, needs a human" 8
  fail "$why; put back on $(short "$cur")" 7
}

mode="${1:-deploy}"
case "$mode" in deploy|--rollback|--status) ;; *) fail "unknown argument $mode (use no argument, --rollback or --status)" 1 ;; esac

if [[ "$mode" == --status ]]; then
  echo "live $container: $(short "$(live_id)")"
  result="OK status $(describe)"
  exit 0
fi

exec 9>"$repo/.cache/deploy.lock"
flock -n 9 || fail "locked: another deploy holds $repo/.cache/deploy.lock" 4

# First run under this script: adopt what the container runs as current.
if [[ -z "$(img_id "$R:current")" ]]; then
  running="$(live_id)"
  if [[ -n "$running" ]]; then log "no $R:current yet: adopting the running image $(short "$running")"; docker tag "$running" "$R:current"; fi
fi
cur="$(img_id "$R:current")"
prev="$(img_id "$R:previous")"

if [[ "$mode" == --rollback ]]; then
  [[ -n "$prev" ]] || fail "no $R:previous to roll back to; 8215 untouched" 3
  [[ -n "$cur" ]] || fail "no $R:current; 8215 untouched" 3
  log "rollback: $(short "$cur") -> $(short "$prev")"
  set_tag current "$prev"
  set_tag previous "$cur"
  swap || log "swap command failed"
  verify_live "$prev" || put_back "$cur" "$prev" "the previous image failed on $container"
  result="OK rollback $(describe)"
  exit 0
fi

# Deploy.
if [[ -n "$(git -C "$repo" status --porcelain --untracked-files=no)" ]]; then
  fail "uncommitted changes in $repo: commit them (the image is built from the commit)" 2
fi
# The probe joins the compose network to reach the tiles; on a fresh host it does not exist until
# compose has started the tile service, and the probe would then fail with a misleading reason.
if [[ -z "${DEPLOY_PROBE_CMD:-}" ]]; then
  network="$(docker compose -f "$compose_file" config --format json | jq -r '.networks.default.name')"
  docker network inspect "$network" >/dev/null 2>&1 \
    || fail "no network $network: start the tiles first (docker compose -f infra/compose.yml up -d tiles)" 1
fi
full_sha="$(git -C "$repo" rev-parse HEAD)"
sha="${full_sha:0:12}"
tag="$R:$sha"
tag_existed="$(img_id "$tag")"
# A build is not reproducible (each gets a new created time, so a new id): an image this script
# already built from this commit is reused, so deploying the live commit again moves nothing and
# deploying the previous one goes back to that exact image.
if [[ -n "$tag_existed" && "$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$tag")" == "$full_sha" ]]; then
  log "reusing $tag = $(short "$tag_existed"), built from $full_sha"
else
  log "building $tag from $full_sha"
  build "$tag" "$full_sha" || { [[ -z "$tag_existed" ]] && docker rmi "$tag" >/dev/null 2>&1 || true; fail "build failed (output above)" 5; }
fi
new="$(img_id "$tag")"
[[ -n "$new" ]] || fail "build finished without $tag" 5
[[ "$new" == "$tag_existed" ]] || log "built $tag = $(short "$new")"

if [[ "$new" == "$cur" ]]; then
  log "$(short "$new") is already current: nothing to swap"
  verify_live "$cur" || fail "already current, but $container does not verify (check it; nothing was changed)" 1
  prune
  result="OK unchanged $(describe)"
  exit 0
fi

if ! probe "$tag"; then
  [[ -z "$tag_existed" ]] && docker rmi "$tag" >/dev/null 2>&1 || true
  fail "probe failed for $(short "$new"), $container untouched on $(short "$cur")" 6
fi
log "probe passed"

log "swap: $(short "$cur") -> $(short "$new")"
set_tag previous "$cur"
set_tag current "$new"
swap || log "swap command failed"
if ! verify_live "$new"; then
  [[ -z "$tag_existed" ]] && docker rmi "$tag" >/dev/null 2>&1 || true
  put_back "$cur" "$prev" "the new image $(short "$new") failed on $container" "$new"
fi
prune
drop_untagged "$prev"
result="OK deployed $(describe)"
