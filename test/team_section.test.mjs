// 2026-12-13: "From Farcaster & Folio" (feed.team) and every other feed list must match the pre-audit code (ref_pre_audit = c69ccad2)
// on the same live index, except for the two intended audit changes: the Folio Learn share repost 0xc9d0… folded into its original.
// (Deleted cast 0x8e1798ff… was already hidden from lists before the audit.)
import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { loadWorker, fakeKV, fakeCtx, noCache } from "./load.mjs";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const idx = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures/live_index_20261213T0810Z.json")));
const aux = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures/live_aux_20261213T0810Z.json")));
const REPOST = "0xc9d0f11535e5541cf63f2b2d0daba590f8dc9a1a", ORIG = "0x2f9a6d93149d0fe955586d5b755a8cd48145ef19", GONE_CAST = "0x8e1798ff1fabec8b06fad25a818c7f8ea07119df";
async function run(dir) { const RN = Date.now; Date.now = () => idx.updated + 60000; noCache();
  try { const { T } = await loadWorker(dir); globalThis.__pinLast = { 1143161: aux["pinlast:1143161"].h };
    return await (await T.feed({ KV: fakeKV({ index: structuredClone(idx), ...aux }) }, new URL("https://folio.pedieth.workers.dev/api/feed"), fakeCtx())).json(); } finally { Date.now = RN; } }
test("feed lists match pre-audit except the folded repost", async () => {
  const o = await run(path.join(HERE, "ref_pre_audit")), n = await run(process.env.FOLIO_SRC || path.join(HERE, "..", "src"));
  assert.deepEqual(n.team, o.team, "From Farcaster & Folio changed");
  assert.deepEqual(n.nv, o.nv, "New voices changed");
  const ids = a => a.map(x => x.h), drop = a => ids(a).filter(h => h !== REPOST);
  assert.ok(!ids(n.today).includes(REPOST) && !ids(n.latest).includes(REPOST) && !ids(n.week).includes(REPOST), "share repost still listed");
  for (const k of ["today", "week", "latest"]) assert.ok(!ids(n[k]).includes(GONE_CAST), "deleted cast listed in " + k);
  assert.deepEqual(drop(n.today).filter(h => h !== ORIG), drop(o.today).filter(h => h !== ORIG), "Today changed beyond the repost");
  assert.deepEqual([...drop(n.week)].sort(), [...drop(o.week)].sort(), "Week set changed beyond the repost");
  { // Latest is capped at 3 per writer and 120 total: the freed slot can let one more piece by the repost's writer in and push the last one out.
    const ol = drop(o.latest), nl = ids(n.latest), RA = (o.latest.find(x => x.h === REPOST) || {}).a;
    const added = n.latest.filter(x => !ol.includes(x.h)); assert.ok(added.length <= 1 && added.every(x => RA && x.a.fid === RA.fid), "Latest gained unexpected items");
    const kept = nl.filter(h => ol.includes(h)); assert.deepEqual(kept, ol.slice(0, kept.length), "Latest order changed beyond the repost"); assert.ok(ol.length - kept.length <= 1, "Latest lost items"); }
  assert.equal(n.count, o.count - 1);
});
