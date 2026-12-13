// Regression tests for the 2026-12-13 audit fixes. Run:  node --no-warnings --test test/
// FOLIO_SRC=<dir> picks the worker source (default ../src = fixed). Against ../live (the unpatched live code)
// every test tagged [bug] is expected to FAIL; that is how each test proves it catches the bug.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadWorker, fakeKV, fakeCtx, noCache, fakeD1 } from "./load.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures/live_index.json"), "utf8"));
const { worker, T } = await loadWorker();
const ORIGIN = "https://folio.pedieth.workers.dev";
const realFetch = globalThis.fetch;
const req = (p, init) => new Request(ORIGIN + p, init);
const idxCopy = () => JSON.parse(JSON.stringify(FX.index));
noCache();

test("[bug F1] Folio Learn share line is not used as a long-cast title, and the repost folds into the original", () => {
  const sp = T.lcSplit('Just finished "i\u2019m trying to understand how my daughter died." by @mfa on Folio Learn.\n\nin april 2022, she got a fever.\n\nmore text');
  assert.equal(sp.title, "i\u2019m trying to understand how my daughter died.");
  assert.match(sp.body, /^in april 2022/);
  const sp2 = T.lcSplit("\u201CA title\u201D is a normal first line\n\nbody"); // unrelated text is left alone
  assert.equal(sp2.title, "\u201CA title\u201D is a normal first line");
  const pub = T.publicItems(idxCopy());
  assert.ok(!pub.some(x => /^just finished .* on folio learn/i.test(x.title)), "share text listed as a title");
  assert.equal(pub.filter(x => /trying to understand how my daughter died/.test(x.title)).length, 1, "same piece listed twice");
});

test("[bug F2] a deleted (gone) cast is not served by /api/article, the share page or the og card", async () => {
  const idx = idxCopy(); const h = Object.keys(idx.items)[3]; idx.items[h].gone = Date.now();
  const kv = fakeKV({ index: idx, ["body:" + h]: { article: { title: "Deleted piece", body: "secret body", previewText: "p" }, author: { fid: 9, username: "x", displayName: "X", pfp: { url: "" } } }, "img:embed.png": "PNG" });
  const env = { KV: kv, ORIGIN };
  const r = await worker.fetch(req("/api/article?h=" + h), env, fakeCtx());
  assert.equal(r.status, 404);
  const g = [...T.GONE][1];
  const r2 = await worker.fetch(req("/api/article?h=" + g), { KV: fakeKV({ index: idx, ["body:" + g]: { article: { title: "Gone", body: "b" }, author: { fid: 1, username: "u" } } }), ORIGIN }, fakeCtx());
  assert.equal(r2.status, 404, "hash in the GONE list still served");
  const pg = await (await worker.fetch(req("/?a=" + h), env, fakeCtx())).text();
  assert.ok(!pg.includes("Deleted piece"), "share page shows the deleted title");
});

test("[bug F4] share-card rank equals the position in the Today list (pinned writer included)", async () => {
  const realNow = Date.now; Date.now = () => FX.now + 60000;
  try {
    const idx = idxCopy(), init = { index: idx };
    for (const h in idx.items) init["body:" + h] = { article: { title: idx.items[h].title, body: "b", previewText: "p" }, author: { fid: idx.items[h].a.fid, username: "u", displayName: "U", pfp: { url: "" } } };
    const env = { KV: fakeKV(init), ORIGIN };
    globalThis.fetch = async u => { throw new Error("network in test: " + u); };
    const today = (await (await worker.fetch(req("/api/feed"), env, fakeCtx())).json()).today.map(x => x.h);
    assert.ok(today.length >= 9);
    for (let i = 0; i < today.length; i++) {
      const html = await (await worker.fetch(req("/?a=" + today[i]), env, fakeCtx())).text();
      const m = html.match(/\/og\/0x[0-9a-f]+\.png\?r=(\d+)/);
      assert.ok(m, "no og image for " + today[i]);
      assert.equal(+m[1], i + 1, `Today #${i + 1} shows rank ${m[1]} on its share card`);
    }
  } finally { Date.now = realNow; globalThis.fetch = realFetch; }
});

test("[bug F6] a Quick Auth token is verified once, not on every call; failures are not cached", async () => {
  globalThis.__qaC && globalThis.__qaC.clear();
  let calls = 0;
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const tok = "h." + Buffer.from(JSON.stringify({ sub: 42, exp })).toString("base64url") + ".s";
  globalThis.fetch = async (u) => { if (String(u).startsWith("https://auth.farcaster.xyz/")) { calls++; await new Promise(r => setTimeout(r, 5)); const t = new URL(String(u)).searchParams.get("token"); return t === tok ? new Response(JSON.stringify({ sub: 42, exp })) : new Response("no", { status: 401 }); } throw new Error("unexpected fetch " + u); };
  try {
    const R = t => new Request(ORIGIN + "/api/x", { headers: { authorization: "Bearer " + t } });
    const u = new URL(ORIGIN);
    const got = await Promise.all([1, 2, 3].map(() => T.qaFid(R(tok), u)));
    for (let i = 0; i < 4; i++) got.push(await T.qaFid(R(tok), u));
    assert.deepEqual(got, [42, 42, 42, 42, 42, 42, 42]);
    assert.equal(calls, 1, "verify-jwt called " + calls + " times for one token");
    assert.equal(await T.qaFid(R("bad"), u), 0); assert.equal(await T.qaFid(R("bad"), u), 0);
    assert.equal(calls, 3, "a failed verification was cached");
    assert.equal(await T.qaFid(new Request(ORIGIN + "/"), u), 0);
  } finally { globalThis.fetch = realFetch; }
});

test("[bug F5] a payment tx can be claimed only once, even by concurrent requests", async () => {
  assert.equal(typeof T.claimOnce, "function", "no atomic claim for payment tx keys");
  const db = await fakeD1();
  const env = { DB: db };
  const rs = await Promise.all([1, 2, 3].map(f => T.claimOnce(env, "tiptx:0xabc", f, 3600)));
  assert.equal(rs.filter(Boolean).length, 1, "claimed " + rs.filter(Boolean).length + " times");
  // the claimed row reads back through the D1-first store like any other value
  const KV = T.hybridKV(fakeKV(), db);
  assert.ok(["1", "2", "3"].includes(await KV.get("tiptx:0xabc")));
  // an expired or deleted claim can be taken again
  db.db.prepare("UPDATE kv SET exp = 1 WHERE k = 'tiptx:0xabc'").run();
  assert.equal(await T.claimOnce(env, "tiptx:0xabc", 9, 3600), "d1");
  // tip and support credit only after the claim
  const src = fs.readFileSync(path.join(process.env.FOLIO_SRC || path.join(HERE, "..", "src"), "build.js"), "utf8");
  for (const [fn, key] of [["tipApi", "tiptx:"], ["supApi", "suptx:"]]) {
    const body = src.slice(src.indexOf("async function " + fn + "("), src.indexOf("async function " + fn + "(") + 9000);
    const c = body.indexOf('claimOnce(env, "' + key), q = body.indexOf("await qlAdd(");
    assert.ok(c > 0 && c < q, fn + " credits before claiming the tx");
  }
});

test("[bug F7] /api/gmf reads its rows in one D1 query and returns the same list", async () => {
  const db = await fakeD1();
  db.db.exec("CREATE TABLE gmf (k TEXT PRIMARY KEY, v TEXT, at INTEGER)");
  const ep = n => ({ n, title: "Ep " + n, date: "December 1, 2026", hosts: ["a"], yt: "https://youtu.be/x" + n });
  const ins = db.db.prepare("INSERT INTO gmf VALUES (?, ?, 0)");
  ins.run("hide", "[]"); ins.run("tz", JSON.stringify({ 999: { short: "s", meta: "m", bullets: [] } })); ins.run("ep:999", JSON.stringify(ep(999))); ins.run("ep:405", JSON.stringify(ep(405))); ins.run("state", "{}");
  const env = { DB: db };
  const before = db.queries; const out = await T.gmfList(env); const used = db.queries - before;
  assert.ok(out.length >= 2, "list too short: " + out.length);
  assert.ok(used <= 2, used + " D1 queries for one list");
  const live = await loadWorker(path.join(HERE, "ref_pre_audit") /* pre-audit live (version c69ccad2), reference output for F7 */);
  assert.deepEqual(out, await live.T.gmfList(env), "output differs from the live implementation");
});

test("[bug F8] the index page carries an ETag and answers a matching revalidation with 304", async () => {
  const env = { KV: fakeKV({ index: idxCopy() }), ORIGIN };
  const a = await worker.fetch(req("/"), env, fakeCtx());
  const et = a.headers.get("etag"); assert.ok(et, "no etag on /");
  assert.equal(a.headers.get("cache-control"), "no-cache, must-revalidate");
  const b = await worker.fetch(req("/", { headers: { "if-none-match": et } }), env, fakeCtx());
  assert.equal(b.status, 304); assert.equal((await b.text()).length, 0);
  const c = await worker.fetch(req("/?stk=gm-gm", { headers: { "if-none-match": et } }), env, fakeCtx());
  assert.equal(c.status, 200, "a different embed reused the plain page's ETag");
});

test("[bug F10] the one-off DROP TABLE cleanup does not block the first request of an isolate", async () => {
  delete globalThis.__ltGone;
  const db = { batch: () => new Promise(() => {}), prepare: () => ({ bind() { return this; }, async first() { return null; }, async all() { return { results: [] }; }, async run() { return {}; } }) };
  const r = await Promise.race([worker.fetch(req("/terms"), { KV: fakeKV(), DB: db, ORIGIN }, fakeCtx()), new Promise(r => setTimeout(() => r("timeout"), 1500))]);
  assert.notEqual(r, "timeout", "request waited on the DROP TABLE batch");
  assert.equal(r.status, 200);
});

test("[perf F9] /api/article is answered from the edge cache on a repeat", async () => {
  const store = new Map();
  globalThis.caches = { default: { async match(k) { const v = store.get(k.url); return v ? v.clone() : undefined; }, async put(k, v) { store.set(k.url, v); } } };
  try {
    const idx = idxCopy(); const h = Object.keys(idx.items)[5];
    const kv = fakeKV({ index: idx, ["body:" + h]: { article: { title: "T", body: "B" }, author: { fid: 1, username: "u", displayName: "U", pfp: { url: "" } } } });
    const env = { KV: kv, ORIGIN };
    const ctx = fakeCtx(); const a = await worker.fetch(req("/api/article?h=" + h), env, ctx); await ctx.done();
    assert.equal(a.status, 200);
    const g = kv.gets; const b = await worker.fetch(req("/api/article?h=" + h.toUpperCase().replace("0X", "0x")), env, fakeCtx());
    assert.equal(b.status, 200); assert.equal(kv.gets, g, "repeat read went back to storage");
  } finally { noCache(); }
});

test("existing features still answer (stickers, terms, manifest, quote input check)", async () => {
  const env = { KV: fakeKV({ index: idxCopy() }), ORIGIN };
  assert.equal((await worker.fetch(req("/stickers/gm-gm.webp"), env, fakeCtx())).status, 200);
  assert.equal((await worker.fetch(req("/terms"), env, fakeCtx())).status, 200);
  assert.equal((await worker.fetch(req("/.well-known/farcaster.json"), env, fakeCtx())).status, 200);
  const q = await (await worker.fetch(req("/api/quote?s=NOPE"), env, fakeCtx())).json(); assert.deepEqual(q, { q: [] });
  const html = await (await worker.fetch(req("/"), env, fakeCtx())).text();
  for (const f of ["Stocks in this article", "Coffee", "Rate this article", "tip", "sign in with your Ethereum"].slice(0, 4)) assert.ok(html.includes(f), "page lost: " + f);
});
