// 2026-12-13: "From Farcaster & Folio" (feed.team) has no age limit, but the index build's 30-day prune dropped
// "Introducing Farcaster Articles!" (0xd59f6618…, fid 1) and would drop "Building Folio, part one" (fid 16447) on ~Dec 15.
// Fix: the newest public piece per team account survives the prune (flag tk, kept out of every other list), a KV
// teamlast:<fid> fallback, and a one-time worker re-fetch of 0xd59f6618…. Fails on the pre-fix code (FOLIO_SRC=test/ref_pre_teamkeep).
import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { loadWorker, fakeKV, fakeCtx, noCache } from "./load.mjs";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const idx0 = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures/live_index_20261213T0810Z.json")));
const aux = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures/live_aux_20261213T0810Z.json")));
const FC = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures/fc_d59f6618_20261213.json")));
const FCA = "0xd59f6618f8af7f77242fe48b1f9b87401c23054f", FOLIO1 = "0xb8723ebf145b85e128165c0ca9f70a0f982f897b", SPAM = "0xb8f1e1c504e9cfb160ea5b1e44d4f6e888418b58";
const GONE_CAST = "0x8e1798ff1fabec8b06fad25a818c7f8ea07119df", REPOST = "0xc9d0f11535e5541cf63f2b2d0daba590f8dc9a1a";
const NEW = process.env.FOLIO_SRC || path.join(HERE, "..", "src"), OLD = path.join(HERE, "ref_pre_teamkeep");
const DAY = 86400000, T0 = idx0.updated + 60000, T3 = idx0.updated + 3 * DAY; // T3: "Building Folio, part one" is past 30 days
const mockFetch = async (u) => { u = String(u.url || u);
  if (u.includes("/v2/user-article?castHash=" + FCA)) return new Response(JSON.stringify(FC["user-article"]), { status: 200 });
  if (u.includes("/v2/thread-casts?castHash=" + FCA)) return new Response(JSON.stringify(FC["thread-casts"]), { status: 200 });
  return new Response("{}", { status: 404 }); };
const LISTS = ["today", "week", "latest", "writers", "nv", "count"];
async function cycle(dir, now, idx, extraKV = {}, runs = 1) {
  const RN = Date.now, RF = globalThis.fetch; Date.now = () => now; globalThis.fetch = mockFetch; noCache();
  try { const { T } = await loadWorker(dir); globalThis.__teamLast = {}; globalThis.__pinLast = { 1143161: aux["pinlast:1143161"].h }; globalThis.__fcDown = 0;
    const kv = fakeKV({ index: structuredClone(idx), ...aux, ...extraKV });
    for (let i = 0; i < runs; i++) await T.discover({ KV: kv }, false, { enrichOnly: true });
    const stored = JSON.parse(kv.m.get("index"));
    const feed = await (await T.feed({ KV: kv }, new URL("https://folio.pedieth.workers.dev/api/feed"), fakeCtx())).json();
    return { stored, feed, kv, T };
  } finally { Date.now = RN; globalThis.fetch = RF; } }
const ids = a => a.map(x => x.h);

for (const [label, now] of [["now (Dec 13)", T0], ["3 days later", T3]]) test("[bug team-prune] team section keeps both team cards after an index rebuild, " + label, async () => {
  const n = await cycle(NEW, now, idx0, {}, 2), o = await cycle(OLD, now, idx0, {}, 2);
  const titles = n.feed.team.map(x => x.title);
  assert.ok(titles.includes("Introducing Farcaster Articles!"), "Farcaster card missing: " + JSON.stringify(titles));
  assert.ok(titles.includes("Building Folio, part one"), "Folio card missing: " + JSON.stringify(titles));
  assert.equal(n.feed.team.length, 2);
  assert.equal(n.stored.items[FCA].tk, 1, "re-fetched card not kept past the prune"); assert.equal(n.stored.items[FCA].meta, 1);
  assert.equal(n.stored.items[FCA].ts, 1794539016000, "re-fetched card has the wrong date");
  if (now === T3) assert.equal(n.stored.items[FOLIO1].tk, 1);
  for (const k of ["today", "week", "latest"]) for (const h of [GONE_CAST, REPOST, FCA]) assert.ok(!ids(n.feed[k]).includes(h), h + " listed in " + k);
  assert.ok(!ids(n.feed.team).includes(GONE_CAST) && !ids(n.feed.team).includes(SPAM), "deleted cast or prize spam in team");
  for (const k of LISTS) assert.deepEqual(n.feed[k], o.feed[k], "section " + k + " changed vs pre-fix code");
  // other sections that read the index see exactly the pre-fix items
  assert.deepEqual(ids(n.T.publicItems(n.stored)).sort(), ids(o.T.publicItems(o.stored)).sort());
  // items other than the kept team pieces are pruned exactly as before
  assert.deepEqual(Object.keys(n.stored.items).filter(h => !n.stored.items[h].tk).sort(), Object.keys(o.stored.items).sort());
  assert.equal(n.kv.m.has("teamlast:1") && JSON.parse(n.kv.m.get("teamlast:1")).h, FCA, "teamlast:1 not saved");
  assert.equal(JSON.parse(n.kv.m.get("teamlast:16447")).h, FOLIO1, "teamlast:16447 not saved");
});

test("[bug team-prune] teamlast fallback brings the card back if the index loses it; never a deleted cast", async () => {
  const card = (await cycle(NEW, T0, idx0)).feed.team.find(x => x.h === FCA); assert.ok(card);
  const idx = structuredClone(idx0); idx.tr = { [FCA]: 9 }; // restore already done, index has no fid 1 piece
  const RN = Date.now; Date.now = () => T0; noCache();
  try { const { T } = await loadWorker(NEW); globalThis.__teamLast = {}; globalThis.__pinLast = { 1143161: aux["pinlast:1143161"].h };
    const f = async (kvx) => (await (await T.feed({ KV: fakeKV({ index: structuredClone(idx), ...aux, ...kvx }) }, new URL("https://folio.pedieth.workers.dev/api/feed"), fakeCtx())).json()).team;
    assert.deepEqual(ids(await f({ "teamlast:1": card })).sort(), [FCA, FOLIO1].sort(), "teamlast fallback not used");
    globalThis.__teamLast = {};
    const gone = { ...card, h: GONE_CAST, a: { ...card.a, fid: 16447 }, ts: Date.now() };
    assert.deepEqual(ids(await f({ "teamlast:16447": gone })), [FOLIO1], "deleted cast came back from teamlast");
  } finally { Date.now = RN; }
});

test("[bug team-prune] a newer team piece replaces the kept one, and the restore never re-adds it", async () => {
  const first = await cycle(NEW, T3, idx0);
  const idx = first.stored; const nw = { ...structuredClone(idx.items[FOLIO1]), h: "0x" + "ab".repeat(20), ts: T3 - 3600e3, title: "Farcaster newer piece", a: structuredClone(idx.items[FCA].a) };
  idx.items[nw.h] = nw;
  const n = await cycle(NEW, T3 + 600e3, idx, {}, 2);
  assert.ok(!n.stored.items[FCA], "superseded kept piece not pruned / re-added");
  assert.deepEqual(n.feed.team.map(x => x.title).sort(), ["Building Folio, part one", "Farcaster newer piece"]);
});
