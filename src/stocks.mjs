// Stocks in articles (2026-12-12). Prices from Yahoo chart endpoint, checked before showing.
// A price that fails a check is never shown; the client then shows the ticker and link only.
export const STOCKS = {
  AAPL: "Apple", TSLA: "Tesla", MSFT: "Microsoft", NVDA: "Nvidia", GOOGL: "Alphabet", AMZN: "Amazon",
  META: "Meta", NFLX: "Netflix", PLTR: "Palantir", AMD: "AMD", MSTR: "Strategy", HOOD: "Robinhood",
  MU: "Micron", ORCL: "Oracle", AVGO: "Broadcom", INTC: "Intel", UBER: "Uber", CRCL: "Circle"
};

const J = (o, s = 200, cc = "public, max-age=60") => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": cc } });
const num = x => typeof x === "number" && Number.isFinite(x);

// Pure: turn a Yahoo chart response into a checked quote, or null.
export function parseChart(sym, j, now = Date.now()) {
  const r = j && j.chart && Array.isArray(j.chart.result) && j.chart.result[0];
  if (!r || !r.meta) return null;
  const m = r.meta;
  if (String(m.symbol || "").toUpperCase() !== sym) return null;
  if (m.currency !== "USD") return null;
  const p = m.regularMarketPrice, pc = num(m.previousClose) ? m.previousClose : m.chartPreviousClose, t = m.regularMarketTime;
  if (!num(p) || p <= 0 || !num(pc) || pc <= 0 || !num(t)) return null;
  const tms = t * 1000;
  if (tms > now + 5 * 60e3 || now - tms > 5 * 86400e3) return null; // stale beyond a long weekend
  const ch = (p - pc) / pc * 100;
  if (!num(ch) || Math.abs(ch) > 60) return null;
  const ts = r.timestamp || [], cl = (r.indicators && r.indicators.quote && r.indicators.quote[0] && r.indicators.quote[0].close) || [];
  let pts = [];
  for (let i = 0; i < ts.length && i < cl.length; i++) {
    const c = cl[i];
    if (num(ts[i]) && num(c) && c > 0 && Math.abs(c - p) / p < 0.6) pts.push([ts[i], Math.round(c * 100) / 100]);
  }
  pts.sort((a, b) => a[0] - b[0]);
  pts = pts.filter((x, i) => i === 0 || x[0] !== pts[i - 1][0]);
  if (pts.length > 90) { const k = pts.length / 90, o = []; for (let i = 0; i < 90; i++) o.push(pts[Math.floor(i * k)]); o.push(pts[pts.length - 1]); pts = o; }
  if (pts.length < 2) pts = [];
  return { s: sym, n: STOCKS[sym], p: Math.round(p * 100) / 100, pc: Math.round(pc * 100) / 100, ch: Math.round(ch * 100) / 100, t, pts, tz: "America/New_York" };
}

async function fetchOne(sym) {
  const u = `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=1d&interval=5m`;
  for (let i = 0; i < 2; i++) {
    try {
      const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 5000);
      const r = await fetch(u, { headers: { "user-agent": "Mozilla/5.0 (compatible; Folio/1.0)", accept: "application/json" }, signal: ac.signal });
      clearTimeout(tm);
      if (r.ok) { const q = parseChart(sym, await r.json()); if (q) return q; }
    } catch (e) {}
  }
  return null;
}

// GET /api/quote?s=AAPL,TSLA  -> { q: [quote|{s,n,none:1}] }
export async function handleQuote(env, url, ctx) {
  const want = [...new Set(String(url.searchParams.get("s") || "").toUpperCase().split(",").map(x => x.trim()).filter(x => STOCKS[x]))].slice(0, 3);
  if (!want.length) return J({ q: [] });
  const cache = caches.default, out = [];
  await Promise.all(want.map(async (sym, i) => {
    const key = new Request(`https://folio-quote.internal/q/${sym}`);
    let q = null;
    try { const c = await cache.match(key); if (c) q = await c.json(); } catch (e) {}
    if (!q) {
      q = await fetchOne(sym);
      if (q) {
        const ttl = Date.now() - q.t * 1000 > 30 * 60e3 ? 600 : 60;
        try { ctx.waitUntil(cache.put(key, new Response(JSON.stringify(q), { headers: { "content-type": "application/json", "cache-control": `max-age=${ttl}` } }))); } catch (e) {}
        try { const W = globalThis.__stqw || (globalThis.__stqw = {}); if (env.KV && !(Date.now() - (W[sym] || 0) < 30 * 60e3)) { W[sym] = Date.now(); ctx.waitUntil(env.KV.put("stq:" + sym, JSON.stringify(q), { expirationTtl: 5 * 86400 })); } } catch (e) {}
      } else {
        // last good quote, shown with its own time so it is never mistaken for live
        try { const k = env.KV && await env.KV.get("stq:" + sym, "json"); if (k && parseChart(sym, { chart: { result: [{ meta: { symbol: sym, currency: "USD", regularMarketPrice: k.p, previousClose: k.pc, regularMarketTime: k.t } }] } })) q = { ...k, pts: k.pts || [], old: 1 }; } catch (e) {}
      }
    }
    out[i] = q || { s: sym, n: STOCKS[sym], none: 1 };
  }));
  return J({ q: out }, 200, "public, max-age=30");
}
