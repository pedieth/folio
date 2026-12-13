// Loads a Folio worker source dir (default ../src) in Node for tests.
// Copies the modules to a temp dir, swaps the wasm import for a stub, and appends
// a test-only export of internal functions. Nothing touches Cloudflare, D1 or KV.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INTERNALS = ["lcSplit", "publicItems", "rankToday", "qaFid", "gmfList", "getBody", "page", "isGoneH", "claimOnce", "feed", "J", "GONE", "hybridKV", "discover", "teamKeep"];

export async function loadWorker(srcDir = process.env.FOLIO_SRC || path.join(HERE, "..", "src")) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "folio-"));
  for (const f of fs.readdirSync(srcDir)) if (/\.(m?js)$/.test(f)) fs.copyFileSync(path.join(srcDir, f), path.join(tmp, f));
  // Reference snapshots under test/ref_* keep only the files that differ from src/; the rest come from src/.
  const SRC = path.join(HERE, "..", "src");
  for (const f of fs.readdirSync(SRC)) if (/\.(m?js)$/.test(f) && !fs.existsSync(path.join(tmp, f))) fs.copyFileSync(path.join(SRC, f), path.join(tmp, f));
  let b = fs.readFileSync(path.join(tmp, "build.js"), "utf8");
  b = b.replace('import RESVG from "./resvg.wasm";', "const RESVG = null;");
  const have = INTERNALS.filter(n => new RegExp("(function\\*?|const|let|class)\\s+" + n + "\\b").test(b));
  b += "\nexport const __T = { " + have.join(", ") + " };\n";
  fs.writeFileSync(path.join(tmp, "build.mjs"), b);
  const m = await import(pathToFileURL(path.join(tmp, "build.mjs")).href + "?t=" + Date.now());
  return { worker: m.default, T: m.__T, dir: tmp };
}

// ---- tiny fakes ----
export function fakeKV(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
  return {
    m, gets: 0, puts: 0,
    async get(k, o) { this.gets++; const t = typeof o === "string" ? o : o && o.type; const v = m.get(k); if (v == null) return null; if (t === "json") return JSON.parse(v); if (t === "arrayBuffer") return new TextEncoder().encode(v).buffer; return v; },
    async getWithMetadata(k, o) { return { value: await this.get(k, o), metadata: null }; },
    async put(k, v) { this.puts++; m.set(k, typeof v === "string" ? v : String(v)); },
    async delete(k) { m.delete(k); },
    async list() { return { keys: [...m.keys()].map(name => ({ name })), list_complete: true }; },
  };
}
export function fakeCtx() { const p = []; return { waitUntil(x) { p.push(Promise.resolve(x).catch(() => {})); }, passThroughOnException() {}, done: () => Promise.all(p) }; }
export function noCache() { globalThis.caches = { default: { async match() { return undefined; }, async put() {} } }; }

// D1-shaped fake on Node's built-in SQLite (real SQL semantics for upserts and IN queries).
export async function fakeD1() {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const D = { db, queries: 0, log: [],
    prepare(sql) { const st = { sql, args: [],
      bind(...a) { st.args = a; return st; },
      async first() { D.queries++; D.log.push(sql); return db.prepare(sql).get(...st.args) || null; },
      async all() { D.queries++; D.log.push(sql); return { results: db.prepare(sql).all(...st.args) }; },
      async run() { D.queries++; D.log.push(sql); await new Promise(r => setTimeout(r, 1)); const r = db.prepare(sql).run(...st.args); return { meta: { changes: Number(r.changes) } }; } }; return st; },
    async batch(sts) { return Promise.all(sts.map(s => /^\s*select/i.test(s.sql) ? s.all() : s.run())); },
  };
  return D;
}
