# Roadmap

## Next, ordered (2026-11-08)

Gable's fork. Hours are Claude-hours counted from the parts to build (named in each line), not
padded; what needs Morten or ashguard is said. The upstream sections below this one (SEO,
directories, social) are terraink.app's and not ours.

1. **Schedule the monthly tile refresh** (0.5 h): a cron line on saman for `infra/refresh-tiles.sh`
   with its log, plus the `refresh-tiles: OK|FAIL` line in the lane-daemon catalog; the script and
   its tests exist (2026-11-08).
2. Done 2026-11-19: the three type errors are fixed, `bun run typecheck` is clean.
3. Done 2026-11-19: `refresh-tiles.sh` refuses under 12 GB MemAvailable (exit 10), with a red test.
4. **Show Kartverket's credit where a pin came from it**: done 2026-11-19 in Gable (dev 54d3a51; the
   editor shows «Adressedata: © Kartverket (CC BY 4.0)» under the address field after «Hent fra
   adressen»; staging GREEN with the screenshot). Not stored: after a reload the line is gone, and the
   published map carries no credit (a stored field and a migration would be needed).
5. Done 2026-11-19: «-gt.», «-vn.», «-v.», «-pl.» joined to a street are spelled out (`JOINED_ABBREVIATIONS`), and the hit filter folds gata/gaten/gate, veien/vei, plassen/plass as Kartverket does; real fixtures per suffix.
6. Done 2026-11-19: a `sok` with nothing left after the filter is retried once with `fuzzy=true` (`fuzzyHitMatchesQuery`: street within a length-scaled edit distance, number and place exact, two near streets give none); real fixtures both ways.
7. Done 2026-11-21: `infra/deploy.sh` builds `gable-maps:<sha>` from the commit, proves `/health` and one render on a scratch-port probe, swaps 8215 via `gable-maps:current` (previous kept), verifies health, image id and a render, and `--rollback` switches back in one command; `infra/test-deploy.sh`.
8. Done 2026-11-22 (Morten: «Ja»): `infra/watch-notices.py` reads
   `https://register.geonorge.no/api/register/varsler` and fails (exit 1) on a new or edited notice
   about the address API (record `44eeffdc-…`, or the API named in it) until `--ack`; an unreadable
   or shrunken register fails too (exit 2). Red tests `infra/test-watch-notices.sh` (16, two
   mutations caught). Scheduled as a lane-daemon job (ashguard's catalog), state in
   `~/.local/state/gable-maps/notices-seen.json`, seeded 2026-11-22 with the four withdrawn notices.
9. **Tiles beyond Norway's border** (4 h, needs a disk decision): a render near Svinesund or in
   Finnmark shows only ocean and Natural Earth across the border. Merge Geofabrik's Sweden and
   Finland (osmium extract to a buffer around Norway) into the build input, measure the peak,
   and only ship it if it stays under the 10 GB budget or ashguard raises it.
10. **Self-hosted address lookup** (8 h, only if Kartverket's API changes or limits us): load
    «Matrikkelen - Adresse» (CSV, CC BY 4.0) into a local table on a schedule and answer `sok` and
    `punktsok` from it; a loader, a table, a search, a refresh job and the same tests as now.

## SEO & Discoverability

- [ ] **Google Search Console** — Submit sitemap, monitor indexing, and track keyword performance (see setup steps below)
- [ ] **Blog / content pages** — Add server-rendered pages (e.g. "How to create a free map poster") to drive organic traffic; an SPA alone is limited since Google mostly sees a single URL
- [ ] **Submit to directories** — List Terraink on Product Hunt, AlternativeTo, Futurepedia, and similar design-tool directories
- [ ] **OpenStreetMap community** — Showcase Terraink in OSM forums, wiki tool pages, and community channels
- [ ] **Backlink outreach** — Reach out to map/design blogs for reviews or mentions
- [ ] **Social media presence** — Regular posts showcasing poster examples on Instagram, Reddit (r/MapPorn, r/Design), and X/Twitter to build domain authority

## Code Quality

- [ ] **TypeScript strict mode** — Migrate to `strict: true` and remove `allowJs`; currently gradual (`strict: false`, `allowJs: true`)
- [ ] **Fix pre-existing type errors** — `pngExporter.ts`, `StartupLocationModal.tsx`, `typography.ts` have unresolved TS errors

## Features

- [ ] **Expand export formats** — Additional export options or quality settings beyond current PNG, PDF, SVG
- [ ] **Markers improvements** — Enhance the `markers` feature (custom icons, bulk import, etc.)
- [ ] **Theme gallery** — Browsable theme previews to make discovery easier
- [ ] **Accessibility audit** — Ensure full keyboard navigation and screen reader support across all features

## Google Search Console Setup

1. Go to https://search.google.com/search-console
2. Click **Add Property** and choose **URL prefix** method
3. Enter `https://terraink.app`
4. Verify ownership using one of these methods:
   - **HTML meta tag** (easiest): Add the verification `<meta>` tag Google gives you to `index.html` `<head>`
   - **DNS TXT record**: Add a TXT record to your domain's DNS settings
   - **HTML file**: Upload a verification HTML file to `public/`
5. Once verified:
   - Go to **Sitemaps** in the left sidebar
   - Submit `https://terraink.app/sitemap.xml`
   - Go to **URL Inspection** and request indexing for `https://terraink.app`
6. Monitor the **Performance** tab for keyword impressions, clicks, and average position
