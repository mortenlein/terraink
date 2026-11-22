#!/usr/bin/env bash
# Red tests for infra/watch-notices.py (ROADMAP 8), on generated registers: no network.
#   bash infra/test-watch-notices.sh
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
export NOTICES_FILE="$work/register.json" NOTICES_STATE="$work/state/seen.json"
pass=0 fail=0

# register <extra items as a JSON array>: 150 unrelated notices, the three withdrawn address-API
# notices as on 2026-11-22, and the extra ones.
register() {
  python3 -I - "$1" >"$NOTICES_FILE" <<'EOF'
import json, sys
items = [{"uuid": f"u{n}", "label": f"Tjeneste {n} WMS", "status": "Gyldig", "owner": "Miljødirektoratet",
          "lastUpdated": "2026-05-13T13:00:00", "ServiceUuid": f"s{n}", "Note": "Tjenesten får ny adresse"} for n in range(150)]
for u, d in (("fff35a8f", "2019-06-27"), ("34d47ebd", "2020-12-01"), ("3b6ec620", "2022-05-16")):
    items.append({"uuid": u, "label": "Adresse REST-API", "status": "Tilbaketrukket", "owner": "Kartverket", "lastUpdated": d,
                  "MetadataUrl": "https://kartkatalog.geonorge.no/metadata/uuid/44eeffdc-6069-4000-a49b-2d6bfc59ac61"})
items += json.loads(sys.argv[1])
print(json.dumps({"containeditems": items}))
EOF
}

# check <name> <want exit> <want text in output> [args]
check() {
  local name="$1" want="$2" text="$3"; shift 3
  local out code
  out="$(python3 -I "$here/watch-notices.py" "$@" 2>&1)"; code=$?
  if [[ $code == "$want" ]] && grep -qF -- "$text" <<<"$out"; then
    pass=$((pass + 1)); echo "ok   $name"
  else
    fail=$((fail + 1)); echo "FAIL $name (exit $code, want $want and «$text»)"; sed 's/^/     /' <<<"$out"
  fi
}

NEW_BY_UUID='[{"uuid":"n1","label":"Adresse REST-API","AlertType":"Fjernet tjeneste","status":"Gyldig","owner":"Kartverket","lastUpdated":"2027-01-10T10:00:00","EffectiveDate":"2027-04-10T00:00:00","ServiceUuid":"44eeffdc-6069-4000-a49b-2d6bfc59ac61"}]'

register '[]'
check "first run records the three and alerts on nothing" 0 "OK 3 of 153 (first run"
check "a second run on the same register is OK" 0 "notices: OK 3 of 153"
register '[{"uuid":"x1","label":"Naturskog (v1)","status":"Gyldig","lastUpdated":"2027-01-01","ServiceUuid":"a0062ac4"}]'
check "a new notice about another service is not ours" 0 "notices: OK 3 of 154"
register "$NEW_BY_UUID"
check "a new notice on the API's record is NEW, exit 1" 1 "NEW: Adresse REST-API | Fjernet tjeneste | Gyldig | effective 2027-04-10"
check "it stays NEW until acknowledged" 1 "notices: NEW 1"
check "--ack marks it seen" 0 "1 acknowledged" --ack
check "after --ack the run is OK" 0 "notices: OK 4 of 154"
register '[{"uuid":"n1","label":"Adresse REST-API","status":"Gyldig","lastUpdated":"2027-02-01T09:00:00","ServiceUuid":"44eeffdc-6069-4000-a49b-2d6bfc59ac61"}]'
check "an edited notice (new lastUpdated) is NEW again" 1 "notices: NEW 1"
python3 -I "$here/watch-notices.py" --ack >/dev/null
register '[{"uuid":"m1","label":"Nye adresser","status":"Gyldig","lastUpdated":"2027-03-01","MetadataUrl":"https://kartkatalog.geonorge.no/metadata/uuid/44eeffdc-6069-4000-a49b-2d6bfc59ac61"}]'
check "matched by MetadataUrl alone" 1 "NEW: Nye adresser"
register '[{"uuid":"t1","label":"Kartverkets API-er flyttes","status":"Gyldig","lastUpdated":"2027-03-02","Note":"https://ws.geonorge.no/adresser/v1/ får ny adresse"}]'
check "matched by the API's path in the note" 1 "NEW: Kartverkets API-er flyttes"

# The watch must fail when it cannot see, never say OK.
NOTICES_MIN_ITEMS=200 check "too few notices fails, exit 2" 2 "FAIL the register lists"
printf 'not json' >"$NOTICES_FILE"
check "a register that is not JSON fails" 2 "FAIL cannot read the register"
printf '{"items": []}' >"$NOTICES_FILE"
check "a register without containeditems fails" 2 "FAIL the register has no containeditems"
register '[{"label":"no uuid"}]'
check "a notice without a uuid fails" 2 "FAIL a notice has no uuid"
register '[]'
printf 'garbage' >"$NOTICES_STATE"
check "a broken state file fails, never reseeds" 2 "FAIL cannot read the state file"
NOTICES_FILE="$work/missing.json" check "a missing register file fails" 2 "FAIL cannot read the register"

echo "watch-notices: $pass passed, $fail failed"
((fail == 0))
