#!/usr/bin/env python3
"""Watch Geonorge's notice register for notices about Kartverket's address API (ROADMAP 8).

Why: the geocoder (server/geocode.ts) depends on «Adresse REST-API» staying as it is, and its
OpenAPI says breaking changes «vil bli annonsert minst 3 måneder i forveien» in this register
(docs/kartverket-terms.md). Nobody reads the register by hand, so the 3 months would be lost.

    infra/watch-notices.py           # check; meant for a daily lane-daemon job
    infra/watch-notices.py --ack     # after a human has read the new notices: mark them seen

A notice is ours when it points at the API's catalogue record (ServiceUuid or MetadataUrl holds
44eeffdc-6069-4000-a49b-2d6bfc59ac61), or its label or note names the API («Adresse REST-API»,
.../adresser/v1). Each notice is keyed by uuid@lastUpdated, so an edited notice is new again.

The first run (no state file) records what is there and alerts on nothing: on 2026-11-22 the
register held four such notices of 1772, all withdrawn («Tilbaketrukket»): three on «Adresse
REST-API» (2019, 2020, 2022) and the 2018 one retiring «Adresse, hurtigsøk», which names it. A new or
changed notice keeps the run failing (exit 1) until --ack, so the daemon's one alert per failure
streak is followed by a recovery message only when someone has acknowledged it.

A register that cannot be read, is not the JSON it was, or holds implausibly few notices fails
(exit 2): a watch that cannot see must not report OK.

The last line is always one of:
    notices: OK <ours> of <total>
    notices: NEW <count> (run with --ack after reading them)
    notices: FAIL <reason>
Exit codes: 0 OK (or seeded, or acked), 1 new notices, 2 could not read the register.

Overrides for tests (infra/test-watch-notices.sh): NOTICES_FILE (read this file instead of the
URL), NOTICES_STATE (default ~/.local/state/gable-maps/notices-seen.json), NOTICES_MIN_ITEMS (100).
"""

import json
import os
import sys
import urllib.request

URL = "https://register.geonorge.no/api/register/varsler"
RECORD = "44eeffdc-6069-4000-a49b-2d6bfc59ac61"
NAMES = ("adresse rest-api", "/adresser/v1")
STATE = os.environ.get("NOTICES_STATE") or os.path.expanduser("~/.local/state/gable-maps/notices-seen.json")
MIN_ITEMS = int(os.environ.get("NOTICES_MIN_ITEMS", "100"))


def done(code, line):
    print(f"notices: {line}")
    sys.exit(code)


def load_register():
    try:
        if os.environ.get("NOTICES_FILE"):
            with open(os.environ["NOTICES_FILE"], encoding="utf-8") as f:
                data = json.load(f)
        else:
            req = urllib.request.Request(URL, headers={"User-Agent": "gable-maps-notice-watch", "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=60) as r:
                data = json.load(r)
    except Exception as e:  # network, HTTP status, not JSON
        done(2, f"FAIL cannot read the register ({type(e).__name__}: {str(e)[:120]})")
    items = data.get("containeditems") if isinstance(data, dict) else None
    if not isinstance(items, list):
        done(2, "FAIL the register has no containeditems list (its shape changed)")
    if len(items) < MIN_ITEMS:
        done(2, f"FAIL the register lists {len(items)} notices, under {MIN_ITEMS} (truncated or changed)")
    if not all(isinstance(i, dict) and i.get("uuid") for i in items):
        done(2, "FAIL a notice has no uuid (the shape changed)")
    return items


def ours(item):
    if item.get("ServiceUuid") == RECORD or RECORD in str(item.get("MetadataUrl") or ""):
        return True
    text = f"{item.get('label') or ''} {item.get('Note') or ''}".lower()
    return any(n in text for n in NAMES)


def key(item):
    return f"{item['uuid']}@{item.get('lastUpdated') or ''}"


def describe(item):
    effective = (item.get("EffectiveDate") or "?")[:10]
    return f"{item.get('label')} | {item.get('AlertType')} | {item.get('status')} | effective {effective} | {item.get('id') or item['uuid']}"


def save(keys):
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    tmp = f"{STATE}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(sorted(keys), f, indent=1)
    os.replace(tmp, STATE)


def main():
    ack = sys.argv[1:] == ["--ack"]
    if sys.argv[1:] and not ack:
        print("usage: watch-notices.py [--ack]", file=sys.stderr)
        sys.exit(2)
    items = load_register()
    mine = [i for i in items if ours(i)]
    if not os.path.exists(STATE):
        save(key(i) for i in mine)
        for i in mine:
            print(f"seen: {describe(i)}")
        done(0, f"OK {len(mine)} of {len(items)} (first run: recorded, nothing alerted)")
    try:
        with open(STATE, encoding="utf-8") as f:
            seen = set(json.load(f))
    except Exception as e:
        done(2, f"FAIL cannot read the state file {STATE} ({type(e).__name__})")
    new = [i for i in mine if key(i) not in seen]
    if new and ack:
        save(seen | {key(i) for i in new})
        for i in new:
            print(f"acked: {describe(i)}")
        done(0, f"OK {len(mine)} of {len(items)} ({len(new)} acknowledged)")
    if new:
        for i in new:
            print(f"NEW: {describe(i)}")
        done(1, f"NEW {len(new)} (run with --ack after reading them)")
    done(0, f"OK {len(mine)} of {len(items)}")


if __name__ == "__main__":
    main()
