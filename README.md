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

secrets (`ADMIN_KEY`, `FC_API_KEY`, account association) live in worker settings and are not in this repo.

## sticker art

the bizarrebeasts pack is drawn by @bizarrebeast and used in folio with permission. its art is not included here and is not covered by this repo.
