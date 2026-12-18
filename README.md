# folio

<p align="center">
  <img src="docs/img/embed.png" alt="Folio" width="640">
</p>

a reading layer for long-form writing on farcaster. it finds the articles people actually read, ranks them by real reading time, and opens them in a clean reader inside the farcaster mini app.

**live:** [folio.pedieth.workers.dev](https://folio.pedieth.workers.dev)

## what it does

- today, this week and latest feeds ranked by reads, not likes
- reader with translation, listen, reading speed and highlights
- learn tab that turns farcaster articles into short courses
- gold tick for readers who tip writers
- gm farcaster tab with a short teaser for each new episode
- writers tab, following, saved articles and stories
- daily "who wrote it?" game with a shareable card
- sticker packs you can drop into a cast
- jobs: open roles at web3 companies from their own job boards (greenhouse, lever, ashby, recruitee, workable, breezy, bamboohr, teamtailor, personio, join and circle's careers site), only roles posted in the last 14 days and still live, with save, pay when the company lists it, and remote and outside us filters
- report button and takedown flow

## stack

cloudflare workers · kv · d1 · workers ai · farcaster mini app sdk

## layout

- `src/build.js` the worker: api routes and the mini app page
- `src/hub.mjs` fallback that reads users, casts and articles from a public farcaster hub when the client api is down
- `src/card.mjs` share card rendering
- `src/stickers.mjs` sticker images and the sticker routes
- `stickers/upload-animated.sh` uploads the animated gm farcaster stickers, which live in kv instead of the bundle
- `src/series.mjs` series pages
- `src/stocks.mjs` stock quotes shown inside articles
- `src/siwe.mjs` sign-in with ethereum signature checks (bundled)
- `src/resvg.mjs` svg to png (wasm not included in the repo)
- `jobs/` the jobs crawler, a separate worker that reads public job boards every 30 minutes and stores roles in d1 (`companies.mjs` is the board list)

- `api_probe.sh` read-only probe of the deployed worker (GETs only, fails on any 5xx)
- `check.py` regression checks on the worker source, run before every deploy
- `test/` regression tests for the worker (`load.mjs` loads `src/` in node with fake kv / d1 / cache; `ref_pre_*` hold the older `build.js` / `ns.mjs` the tests compare against; `fixtures/` are index snapshots)
- `e2e/` zero hour unit, migration and race tests on node's built-in sqlite

## tests

needs node 22.5 or newer (for `node:sqlite`) and python 3. no install step, no dependencies.

```sh
npm test                    # worker, jobs crawler and zero hour tests, fully offline
OFFLINE=1 python3 check.py  # static checks on src/ (what ci runs)
python3 check.py            # same, plus live checks against the deployed worker
sh api_probe.sh             # live probe only
```

ci (`.github/workflows/ci.yml`) runs the syntax checks, `npm test` and `OFFLINE=1 python3 check.py` in the `test` job, and gitleaks over the full history in the `gitleaks` job.

## configuration

nothing secret or account-specific is in this repo. everything comes from the environment or the worker's own settings:

| name | where | what |
|---|---|---|
| `ADMIN_KEY` | worker secret; optional env for `api_probe.sh` | admin routes (`?k=`). the probe uses it only for the read-only `/admin/store` |
| `FC_API_KEY` | worker secret; optional env for `api_probe.sh` | farcaster client api key for authenticated feeds. the probe only checks that it is accepted |
| `ACC_HEADER`, `ACC_PAYLOAD`, `ACC_SIG` | worker vars | farcaster mini app account association |
| `ORIGIN` | worker var | public origin of the worker |
| `DB` | d1 binding | the d1 database (id lives in the worker settings) |
| `KV` | kv binding | the kv namespace (id lives in the worker settings) |
| `AI` | workers ai binding | translation, summaries |
| `FOLIO_URL` | env for `api_probe.sh` / `check.py` | deployment to check, default `https://folio.pedieth.workers.dev` |
| `OFFLINE`, `NOPROBE` | env for `check.py` | `OFFLINE=1` skips every live check, `NOPROBE=1` skips only the api probe |
| `CF_API_TOKEN`, `CF_ACCOUNT_ID`, `KV_NAMESPACE_ID` | env for `stickers/upload-animated.sh` | cloudflare api access for the sticker upload |

secrets are never written to files here and the scripts never print them.

## sticker art

the bizarrebeasts pack is drawn by @bizarrebeast and used in folio with permission. its art is not included here and is not covered by this repo.

## holiday hat art

Holiday hat art adapted from santahat.gg by AugusDogus (MIT) — https://github.com/AugusDogus/santahat.gg
