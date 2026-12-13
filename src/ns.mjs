// NS Daily (built 2026-12-08, p20): a daily edition of what @ns (Network School, fid 527487) recast on Farcaster.
// Data: the free protocol hub (haatz.quilibrium.com) only: reactionsByFid (Recast) for the list, castById for each cast,
// and author profiles from api.farcaster.xyz /v2/user (has profile.networkSchool) with the hub's userDataByFid as fallback.
// Edition day = Astana calendar day (UTC+5). Storage: one D1 table nsd (k, v, at), created at runtime. No KV, no AI.
// Built incrementally with a subrequest budget (Workers free plan: 50 per invocation): the fast cron calls nsCron every 10 min,
// and a page or API view tops it up on demand when the stored copy is stale.
// Routes: /ns (today) | /ns/YYYY-MM-DD | /ns/archive | /ns/screen (tall display with QR codes) | /ns/YYYY-MM-DD.png (share image) | /api/ns
import { init as cardInit } from "./card.mjs";
import { Resvg } from "./resvg.mjs";

export const NS_FID = 527487;
const HUB = "https://haatz.quilibrium.com", FC = "https://api.farcaster.xyz";
const FE = 1609459200; // Farcaster epoch (s)
const TZ = 5 * 3600e3, DAY = 86400e3; // Astana is UTC+5 all year
const KEEP_DAYS = 10; // editions can be built for the last 10 days (hub list is paged back that far at most)
const RX_FRESH = 8 * 60e3, ED_FRESH = 9 * 60e3, USER_TTL = 3 * DAY;
const SECS = [["shipped", "Shipped"], ["events", "Events"], ["photos", "Photos"], ["notes", "Notes"]];
const UA = { "user-agent": "folio-reader/1.0", accept: "application/json" };

export const dayOf = ms => new Date(ms + TZ).toISOString().slice(0, 10);
export const startOf = d => Date.parse(d + "T00:00:00Z") - TZ;
const DRE = /^\d{4}-\d{2}-\d{2}$/;
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const J = (o, st, h) => new Response(JSON.stringify(o), { status: st || 200, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", ...(h || {}) } });
const short = h => String(h || "").slice(0, 10);
export const castUrl = (u, h) => "https://farcaster.xyz/" + encodeURIComponent(u || "~") + "/" + short(h);
const fmtDay = (d, o) => new Date(Date.parse(d + "T12:00:00Z")).toLocaleDateString("en-US", { timeZone: "UTC", ...(o || { weekday: "long", month: "long", day: "numeric", year: "numeric" }) });
const hhmm = ms => new Date(ms + TZ).toISOString().slice(11, 16);

// ---------- storage ----------
let NS_INIT = null;
function nsInit(db) { if (!NS_INIT) NS_INIT = db.prepare("CREATE TABLE IF NOT EXISTS nsd (k TEXT PRIMARY KEY, v TEXT, at INTEGER)").run().catch(e => { NS_INIT = null; throw e; }); return NS_INIT; }
async function get(db, k) { await nsInit(db); const r = await db.prepare("SELECT v, at FROM nsd WHERE k = ?").bind(k).first(); if (!r) return null; try { return JSON.parse(r.v); } catch (e) { return null; } }
async function getMany(db, ks) { if (!ks.length) return {}; await nsInit(db); const out = {}; for (let i = 0; i < ks.length; i += 50) { const part = ks.slice(i, i + 50); const rs = (await db.prepare("SELECT k, v FROM nsd WHERE k IN (" + part.map(() => "?").join(",") + ")").bind(...part).all()).results || []; for (const r of rs) { try { out[r.k] = JSON.parse(r.v); } catch (e) {} } } return out; }
async function put(db, k, v) { await nsInit(db); await db.prepare("INSERT INTO nsd (k, v, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at").bind(k, JSON.stringify(v), Date.now()).run(); }

// ---------- fetching (every fetch counts against sr = { n, cap }) ----------
async function fj(url, sr, ms) {
  if (sr.n >= sr.cap) { const e = new Error("budget"); e.budget = 1; throw e; }
  sr.n++;
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms || 8000);
  try {
    const r = await fetch(url, { headers: UA, signal: ac.signal });
    if (r.status === 404 || r.status === 400) { const b = await r.text().catch(() => ""); if (/not ?found/i.test(b) || r.status === 404) return { __nf: 1 }; const e = new Error("http " + r.status); e.status = r.status; throw e; }
    if (!r.ok) { const e = new Error("http " + r.status); e.status = r.status; throw e; }
    return await r.json();
  } finally { clearTimeout(t); }
}
// newest-first list of @ns recasts, merged into the stored list so removed recasts drop out of the covered range
async function rxRefresh(db, sr, needSince, force) {
  const st = (await get(db, "rx")) || { l: [], cov: Infinity, at: 0, full: 0 };
  const now = Date.now();
  if (!force && now - st.at < RX_FRESH && st.cov <= needSince) return st;
  const got = []; let tok = "", oldest = Infinity, end = false;
  for (let p = 0; p < 6; p++) {
    let j; try { j = await fj(HUB + "/v1/reactionsByFid?fid=" + NS_FID + "&reaction_type=Recast&pageSize=100&reverse=true" + (tok ? "&pageToken=" + encodeURIComponent(tok) : ""), sr); } catch (e) { break; }
    for (const m of (j.messages || [])) { const d = m.data || {}, b = d.reactionBody || {}, t = b.targetCastId; if (!t || !t.hash) continue; const rt = (d.timestamp + FE) * 1000; got.push({ f: t.fid, h: t.hash.toLowerCase(), rt }); if (rt < oldest) oldest = rt; }
    tok = j.nextPageToken || "";
    if (!tok || !(j.messages || []).length) { end = true; break; }
    if (oldest < needSince) break;
  }
  if (!got.length && !end) return st; // hub unreachable: keep what we have
  const keepOld = st.l.filter(x => x.rt < oldest);
  const cont = st.at && oldest <= st.at; // the new pages reach back into what we already had
  const l = got.concat(keepOld).filter(x => x.rt > now - (KEEP_DAYS + 2) * DAY);
  const seen = new Set(); const ded = l.filter(x => { const k = x.h + x.rt; if (seen.has(k)) return false; seen.add(k); return true; });
  const out = { l: ded, cov: end ? 0 : (cont ? Math.min(st.cov, oldest) : oldest), at: now };
  await put(db, "rx", out);
  return out;
}
async function hubUser(fid, sr) {
  const j = await fj(HUB + "/v1/userDataByFid?fid=" + fid, sr);
  const o = { u: "", n: "", p: "", ns: null };
  for (const m of (j.messages || [])) { const b = (m.data || {}).userDataBody || {}; if (b.type === "USER_DATA_TYPE_USERNAME") o.u = b.value; else if (b.type === "USER_DATA_TYPE_DISPLAY") o.n = b.value; else if (b.type === "USER_DATA_TYPE_PFP") o.p = b.value; }
  return o;
}
async function fetchUser(fid, sr) {
  try {
    const j = await fj(FC + "/v2/user?fid=" + fid, sr, 6000); const u = j && j.result && j.result.user;
    if (u && u.username) return { u: u.username, n: u.displayName || "", p: (u.pfp && u.pfp.url) || "", ns: !!(u.profile && u.profile.networkSchool) };
  } catch (e) { if (e.budget) throw e; }
  return await hubUser(fid, sr); // reference API down or rate limited: protocol data, member flag unknown
}

// ---------- cast -> item ----------
const IMG_RE = /^https:\/\/(imagedelivery\.net\/|i\.imgur\.com\/|media\.tenor\.com\/|[^?#]+\.(png|jpe?g|gif|webp|avif)([?#]|$))/i;
const VID_RE = /^https:\/\/(stream\.farcaster\.xyz\/|[^?#]+\.(m3u8|mp4|mov|webm)([?#]|$))/i;
function rawOf(c) { // hub castById -> compact raw cast (users not resolved yet)
  const d = c.data || {}, b = d.castAddBody || {};
  const emb = b.embeds || [];
  return {
    h: String(c.hash || "").toLowerCase(), f: d.fid, ts: (d.timestamp + FE) * 1000, t: b.text || "",
    mp: (b.mentionsPositions || []).slice(0, 20), mf: (b.mentions || []).slice(0, 20),
    im: emb.filter(e => e.url && IMG_RE.test(e.url)).map(e => e.url).slice(0, 4),
    vd: emb.filter(e => e.url && !IMG_RE.test(e.url) && VID_RE.test(e.url)).map(e => e.url).slice(0, 2),
    ln: emb.filter(e => e.url && !IMG_RE.test(e.url) && !VID_RE.test(e.url)).map(e => e.url).slice(0, 3),
    q: (emb.find(e => e.castId) || {}).castId ? { f: emb.find(e => e.castId).castId.fid, h: String(emb.find(e => e.castId).castId.hash).toLowerCase() } : null,
    rp: b.parentCastId ? { f: b.parentCastId.fid } : null,
    ch: (String(b.parentUrl || "").match(/\/~\/channel\/([\w-]{1,40})$/) || [])[1] || "",
    art: b.chain && (b.chain.index | 0) === 0 && (b.chain.count | 0) > 1 ? 1 : 0
  };
}
// reference API cast (thread-casts) -> same raw shape; used when the hub does not have the cast (seen 2026-12-08 for new FIDs 3.35M+)
function rawOfApi(c) {
  const e = c.embeds || {}; const q = (e.casts || [])[0];
  const ims = (e.images || []).map(x => x.url).filter(Boolean), vds = (e.videos || []).map(x => x.url || x.sourceUrl).filter(Boolean);
  const lns = (e.urls || []).map(x => (x.openGraph && x.openGraph.url) || x.url).filter(u => u && /^https?:/.test(u));
  return { h: String(c.hash).toLowerCase(), f: c.author.fid, ts: +c.timestamp || Date.now(), t: c.text || "", mp: [], mf: [], im: ims.slice(0, 4), vd: vds.slice(0, 2), ln: lns.slice(0, 3),
    q: q && q.hash ? { f: (q.author && q.author.fid) || 0, h: String(q.hash).toLowerCase(), u: (q.author && q.author.username) || "" } : null,
    rp: c.parentHash ? { f: 0, u: (c.parentAuthor && c.parentAuthor.username) || "1" } : null, ch: (c.channel && c.channel.key) || "", art: 0, api: 1 };
}
const userOfApi = a => ({ u: a.username, n: a.displayName || "", p: (a.pfp && a.pfp.url) || "", ns: !!(a.profile && a.profile.networkSchool), at: Date.now() });
async function apiCast(h, sr) {
  const j = await fj(FC + "/v2/thread-casts?castHash=" + h + "&limit=1", sr, 7000);
  const c = j && j.result && (j.result.casts || []).find(x => String(x.hash).toLowerCase() === h);
  return c && c.author ? c : null;
}
function withMentions(t, mp, mf, users) {
  if (!mp.length) return t;
  const enc = new TextEncoder().encode(t); let out = []; let last = 0;
  const pairs = mp.map((p, i) => [p, mf[i]]).sort((a, b) => a[0] - b[0]);
  const dec = new TextDecoder();
  for (const [p, f] of pairs) { if (p < last || p > enc.length) continue; out.push(dec.decode(enc.slice(last, p))); const u = users[f]; out.push(u && u.u ? "@" + u.u : ""); last = p; }
  out.push(dec.decode(enc.slice(last)));
  return out.join("");
}
const EV_LINK = /(^|\/\/|\.)(luma\.com|lu\.ma|partiful\.com|eventbrite\.[a-z.]+|meetup\.com|cal\.com|calendly\.com)\//i;
const SHIP_LINK = /(^|\/\/|\.)(github\.com|gitlab\.com|vercel\.app|netlify\.app|apps\.apple\.com|play\.google\.com|chromewebstore\.google\.com|npmjs\.com|huggingface\.co|producthunt\.com)\/|farcaster\.xyz\/(miniapps|~\/mini-apps)\//i;
const EV_WORD = /\b(meetup|workshop|hackathon|demo day|office hours|ama|talk|panel|session|event|dinner|lunch|run club|class|lecture|screening|party|gathering)\b/i;
const EV_WHEN = /\b(tonight|tomorrow|this (morning|afternoon|evening|weekend)|(mon|tues|wednes|thurs|fri|satur|sun)day|\d{1,2}(:\d{2})?\s?(am|pm)|\d{1,2}:\d{2}|(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.? \d{1,2}(st|nd|rd|th)?)\b/i;
const EV_STRONG = /\b(rsvp|sign ?up|register|join us|starts at|doors open|kicks? off)\b/i;
const SHIP_WORD = /\b(shipped|shipping|launched|launching|just launched|released|releasing|introducing|now live|is live|are live|went live|are up|now available|just dropped|open[- ]sourced|deployed|built (a|an|this|my)|i built|we built|i made|we made|(i'm|i am|we're|we are|i've been|we've been) building|installed my|my (new )?(app|tool|mini ?app|project)|v\d+(\.\d+)+)\b/i;
export function classify(x) {
  const t = String(x.t || "").slice(0, 320), links = (x.ln || []).join(" ");
  if (EV_LINK.test(links) || EV_LINK.test(t) || EV_STRONG.test(t) || (EV_WORD.test(t) && EV_WHEN.test(t))) return "events";
  if (SHIP_LINK.test(links) || SHIP_LINK.test(t) || SHIP_WORD.test(t)) return "shipped";
  if ((x.im || []).length || (x.vd || []).length) return "photos";
  return "notes";
}
function itemOf(raw, rt, users) {
  const a = users[raw.f] || {};
  const x = { h: raw.h, f: raw.f, u: a.u || "", n: a.n || "", p: a.p || "", ns: a.ns === true ? 1 : a.ns === false ? 0 : null, ts: raw.ts, rt, t: withMentions(raw.t, raw.mp, raw.mf, users).slice(0, 2400), im: raw.im, vd: raw.vd, ln: raw.ln, art: raw.art, ch: raw.ch };
  if (raw.q) { const qu = users[raw.q.f]; x.q = { h: raw.q.h, u: raw.q.u || (qu && qu.u) || "" }; }
  if (raw.rp) { const ru = users[raw.rp.f]; x.rp = raw.rp.u || (ru && ru.u) || "1"; }
  x.s = classify(x);
  return x;
}

// @ns's own top-level casts (one hub page, refreshed like the recast list); stored as hub messages
async function ownRefresh(db, sr) {
  const st = (await get(db, "own")) || { l: [], at: 0 };
  if (Date.now() - st.at < RX_FRESH) return st;
  let j; try { j = await fj(HUB + "/v1/castsByFid?fid=" + NS_FID + "&pageSize=50&reverse=true", sr); } catch (e) { return st; }
  const l = (j.messages || []).filter(m => { const b = (m.data || {}).castAddBody; return b && !b.parentCastId && ((b.text || "").trim().length > 1 || (b.embeds || []).length); })
    .map(m => ({ hash: String(m.hash).toLowerCase(), data: { fid: m.data.fid, timestamp: m.data.timestamp, castAddBody: m.data.castAddBody } }))
    .filter(m => (m.data.timestamp + FE) * 1000 > Date.now() - (KEEP_DAYS + 2) * DAY);
  const out = { l, at: Date.now() }; await put(db, "own", out); return out;
}
// ---------- building one day ----------
// Returns the stored edition after spending at most sr.cap subrequests. Safe to call repeatedly.
export async function nsStep(db, d, sr, opt) {
  opt = opt || {};
  const now = Date.now(), s0 = startOf(d), s1 = s0 + DAY;
  let ed = (await get(db, "ed:" + d)) || { d, items: [], raw: {}, gone: [], at: 0, final: 0 };
  if (ed.final && !opt.force) return ed;
  const rx = await rxRefresh(db, sr, s0, opt.forceRx);
  const covered = rx.cov <= s0;
  const ent = rx.l.filter(x => x.rt >= s0 && x.rt < s1).sort((a, b) => b.rt - a.rt);
  const have = new Map(ed.items.map(x => [x.h, x])), gone = new Set(ed.gone || []);
  ed.raw = ed.raw || {};
  try { const own = await ownRefresh(db, sr); const hs = new Set(ent.map(e => e.h)); for (const m of own.l) { const ts = (m.data.timestamp + FE) * 1000; if (ts < s0 || ts >= s1 || hs.has(m.hash)) continue; ent.push({ f: NS_FID, h: m.hash, rt: ts, own: 1 }); if (!have.has(m.hash) && !ed.raw[m.hash]) ed.raw[m.hash] = rawOf(m); } ent.sort((a, b) => b.rt - a.rt); } catch (e) { if (e.budget) throw e; }
  // 1) casts we do not have yet
  const miss = ent.filter(e => !have.has(e.h) && !gone.has(e.h) && !ed.raw[e.h]);
  const room = Math.max(1, Math.floor((sr.cap - sr.n) * 0.6)); // keep the rest for author profiles
  await Promise.all(miss.slice(0, Math.min(room, 24)).map(async e => {
    try {
      const c = await fj(HUB + "/v1/castById?fid=" + e.f + "&hash=" + e.h, sr);
      if (c.data && c.data.castAddBody) { ed.raw[e.h] = rawOf(c); return; }
      if (!c.__nf) return;
      const a = await apiCast(e.h, sr); // not on the hub: ask the reference API (rate limited, so only for misses)
      if (!a) { gone.add(e.h); return; }
      ed.raw[e.h] = rawOfApi(a); await put(db, "u:" + a.author.fid, userOfApi(a));
    } catch (x) {}
  }));
  // 2) users needed by pending raws (authors, mentions, quoted and parent authors), from cache then network
  const need = new Set();
  for (const r of Object.values(ed.raw)) { need.add(r.f); r.mf.forEach(f => need.add(f)); if (r.q && !r.q.u && r.q.f) need.add(r.q.f); if (r.rp && !r.rp.u && r.rp.f) need.add(r.rp.f); }
  const cache = await getMany(db, [...need].map(f => "u:" + f));
  const users = {}; const stale = [];
  for (const f of need) { const c = cache["u:" + f]; if (c && c.u) { users[f] = c; if (now - (c.at || 0) > USER_TTL) stale.push(f); } }
  const fetchList = [...need].filter(f => !users[f]).concat(stale);
  await Promise.all(fetchList.slice(0, Math.max(0, sr.cap - sr.n)).map(async f => {
    try { const u = await fetchUser(f, sr); if (u && u.u) { if (u.ns == null && users[f] && users[f].ns != null) u.ns = users[f].ns; u.at = Date.now(); users[f] = u; await put(db, "u:" + f, u); } } catch (e) {}
  }));
  // 3) raws whose users are all known become items
  for (const [h, r] of Object.entries(ed.raw)) {
    const ok = users[r.f] && r.mf.every(f => users[f]) && (!r.q || r.q.u || !r.q.f || users[r.q.f]) && (!r.rp || r.rp.u || !r.rp.f || users[r.rp.f]);
    if (!ok) continue;
    const e = ent.find(x => x.h === h); if (!e) { delete ed.raw[h]; continue; }
    const it = itemOf(r, e.rt, users); if (e.own) it.own = 1; have.set(h, it); delete ed.raw[h];
  }
  // 4) keep only casts still recast in this window (an un-recast drops out), newest recast first
  const rtOf = new Map(ent.map(e => [e.h, e.rt]));
  ed.items = [...have.values()].filter(x => !covered || rtOf.has(x.h)).map(x => (rtOf.has(x.h) ? { ...x, rt: rtOf.get(x.h) } : x)).sort((a, b) => b.rt - a.rt);
  ed.gone = [...gone].slice(-200);
  const pending = ent.filter(e => !have.has(e.h) && !gone.has(e.h)).length;
  ed.n = ed.items.length; ed.pend = pending; ed.at = now; ed.cov = covered ? 1 : 0;
  ed.final = covered && pending === 0 && now > s1 + 2 * 3600e3 ? 1 : 0;
  await put(db, "ed:" + d, ed);
  if (ed.n) { const ix = (await get(db, "idx")) || {}; const top = ed.items[0]; ix[d] = { ...(ix[d] || {}), n: ed.n, t: top ? (top.t || "").replace(/\s+/g, " ").slice(0, 120) : "", u: top ? top.u : "" }; for (const k of Object.keys(ix)) if (k < dayOf(now - 120 * DAY)) delete ix[k]; await put(db, "idx", ix); }
  return ed;
}
// cron: today first, then finish yesterday, then backfill one missing day of the last week per run
export async function nsCron(env, cap) {
  if (!env || !env.DB) return null;
  const db = env.DB, sr = { n: 0, cap: cap || 24 }, now = Date.now(), today = dayOf(now);
  const out = {};
  try { out[today] = (await nsStep(db, today, sr)).n; } catch (e) { out.err = String(e && e.message || e); }
  try { out.mem = await memCron(db, sr); } catch (e) { out.memErr = String(e && e.message || e); } // members: at most M_SUB fetches of this run
  for (let k = 1; k <= 7 && sr.n < sr.cap - 4; k++) {
    const d = dayOf(now - k * DAY); const ed = await get(db, "ed:" + d);
    if (ed && ed.final) continue;
    try { out[d] = (await nsStep(db, d, sr)).n; } catch (e) {}
    if (!ed) break; // one new day per run
  }
  out.sub = sr.n;
  return out;
}
async function edition(env, d, ctx, opt) {
  const db = env.DB; let ed = await get(db, "ed:" + d);
  const today = dayOf(Date.now());
  if (d > today || d < dayOf(Date.now() - KEEP_DAYS * DAY)) return ed; // outside the window: only what is stored
  const stale = !ed || (!ed.final && Date.now() - (ed.at || 0) > ED_FRESH) || (ed && ed.pend > 0 && Date.now() - (ed.at || 0) > 60e3);
  if (!stale) return ed;
  const run = nsStep(db, d, { n: 0, cap: 40 }).catch(() => null);
  if (!ed || (opt && opt.wait)) { const r = await run; return r || ed; }
  try { ctx && ctx.waitUntil && ctx.waitUntil(run); } catch (e) {}
  return ed;
}
const pub = (ed, mem) => ed || (mem && mem.items.length) ? { d: (ed && ed.d) || "", n: (ed && ed.n) || 0, m: mem ? mem.items.length : 0, at: (ed && ed.at) || 0, live: ed && ed.final ? 0 : 1, pending: (ed && ed.pend) || 0, items: ((ed && ed.items) || []).map(x => ({ ...x, url: castUrl(x.u, x.h) })), members: ((mem && mem.items) || []).map(x => ({ ...x, url: castUrl(x.u, x.h) })) } : null;

// ---------- NS members: roster (own D1 table nsm) and their own top-level casts ----------
// Roster sources, cheapest first: authors of @ns recasts (free, from the stored list), all @ns recasts (weekly),
// accounts @ns follows (daily), newest followers of @ns (daily, deeper pages weekly), /nsl channel members (weekly).
// Only FIDs whose api.farcaster.xyz profile.networkSchool is true count as members. The reference API is rate limited,
// so each cron run verifies at most MV_API FIDs; the queue drains over days and rechecks rarely.
const SRC_RX = 0, SRC_FOL = 1, SRC_CH = 2, SRC_FLW = 3;
const MEM_SHOW = 18, MEM_PER_AUTHOR = 2, MEM_KEEP = 60, MEM_TOPN = 25;
const MV_API = 2, MP_API = 2, M_SEED_MAX = 3, M_LIKES = 4, M_MENT = 2, M_SUB = 20; // per cron run; M_LIKES counts fetches (2 per cast)
const RECHECK_YES = 14 * DAY, RECHECK_NO = 60 * DAY, MEM_FINAL = 8 * 3600e3;
let NSM_INIT = null;
function nsmInit(db) { if (!NSM_INIT) NSM_INIT = db.prepare("CREATE TABLE IF NOT EXISTS nsm (fid INTEGER PRIMARY KEY, ns INTEGER, src INTEGER, add_at INTEGER, chk INTEGER, poll INTEGER, last INTEGER, hub INTEGER)").run().catch(e => { NSM_INIT = null; throw e; }); return NSM_INIT; }
// one statement per call, whatever the row count (json_each), to stay far below the per-invocation D1 query limit
async function rosterAdd(db, fids, src) {
  const l = [...new Set(fids.map(Number).filter(f => f > 0 && f !== NS_FID))]; if (!l.length) return 0;
  await nsmInit(db);
  await db.prepare("INSERT INTO nsm (fid, ns, src, add_at, chk, poll, last, hub) SELECT value, NULL, ?, ?, 0, 0, 0, NULL FROM json_each(?) WHERE true ON CONFLICT(fid) DO UPDATE SET src = MIN(nsm.src, excluded.src)").bind(src, Date.now(), JSON.stringify(l)).run();
  return l.length;
}
async function rosterSave(db, rows) {
  if (!rows.length) return; await nsmInit(db);
  await db.prepare("INSERT INTO nsm (fid, ns, src, add_at, chk, poll, last, hub) SELECT json_extract(value, '$.fid'), json_extract(value, '$.ns'), json_extract(value, '$.src'), json_extract(value, '$.add_at'), json_extract(value, '$.chk'), json_extract(value, '$.poll'), json_extract(value, '$.last'), json_extract(value, '$.hub') FROM json_each(?) WHERE true ON CONFLICT(fid) DO UPDATE SET ns = excluded.ns, chk = excluded.chk, poll = excluded.poll, last = excluded.last, hub = excluded.hub").bind(JSON.stringify(rows)).run();
}
async function putMany(db, kv) {
  const l = Object.entries(kv).map(([k, v]) => [k, JSON.stringify(v)]); if (!l.length) return; await nsInit(db);
  await db.prepare("INSERT INTO nsd (k, v, at) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ? FROM json_each(?) WHERE true ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at").bind(Date.now(), JSON.stringify(l)).run();
}
export async function rosterStats(db) {
  await nsmInit(db);
  const r = await db.prepare("SELECT COUNT(*) AS n, SUM(ns = 1) AS yes, SUM(ns = 0) AS no, SUM(ns IS NULL) AS todo, SUM(ns = 1 AND hub = 0) AS hubless FROM nsm").first();
  const by = (await db.prepare("SELECT src, COUNT(*) AS n, SUM(ns = 1) AS yes FROM nsm GROUP BY src").all()).results || [];
  return { ...r, by: Object.fromEntries(by.map(x => [["rx", "following", "channel", "followers"][x.src] || x.src, { n: x.n, yes: x.yes || 0 }])) };
}
const ln1 = n => Math.log(1 + Math.max(0, n || 0));
const SPAM = /\b(airdrop|giveaway|free mint|claim (now|your)|whitelist|wl spots?|follow back|f4f|like and recast|drop your (address|wallet))\b/i;
// a member cast worth showing: top level, not a bare greeting, not shilling
export function memOk(r) {
  if (r.rp) return false;
  const t = String(r.t || "").replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
  const media = (r.im || []).length + (r.vd || []).length;
  if (t.length < 20 && !media) return false;
  if (/^(gm|gn|good (morning|night)|hi|hello)\b/i.test(t) && t.length < 40 && !media) return false;
  if ((r.mf || []).length > 5 || SPAM.test(t)) return false;
  return true;
}
const memScore = r => {
  const t = String(r.t || "").replace(/\s+/g, " ").trim();
  let s = Math.min(t.length, 320) / 160 + ((r.im || []).length || (r.vd || []).length ? 1.5 : 0) + ((r.ln || []).length || r.q ? 1 : 0);
  const k = classify(r); if (k === "events" || k === "shipped") s += 1;
  if (r.api) s += 3 * ln1(r.lk) + 4 * ln1(r.rc) + 2 * ln1(r.rpl);
  else if (r.lkAt) s += 3 * ln1(r.lk) + 4 * ln1(r.rc);
  return Math.round(s * 100) / 100;
};
const slim = r => { const o = { ...r }; o.t = String(o.t || "").slice(0, 1200); delete o.art; return o; };
async function memSeed(db, sr, st, out) {
  const now = Date.now(); let used = 0;
  const rx = await get(db, "rx");
  if (rx && rx.at && rx.at !== st.rxAt) { out.seed_rx = await rosterAdd(db, rx.l.map(x => x.f), SRC_RX); st.rxAt = rx.at; }
  const due = (k, every) => now - (st[k] || 0) > every;
  try {
    if (due("all", 7 * DAY)) { // every author @ns ever recast (the hub keeps the full list, about one page)
      let tok = "", fids = [];
      for (let p = 0; p < 3 && used < M_SEED_MAX; p++) { const j = await fj(HUB + "/v1/reactionsByFid?fid=" + NS_FID + "&reaction_type=Recast&pageSize=100&reverse=true" + (tok ? "&pageToken=" + encodeURIComponent(tok) : ""), sr); used++; for (const m of (j.messages || [])) { const t = ((m.data || {}).reactionBody || {}).targetCastId; if (t) fids.push(t.fid); } tok = j.nextPageToken || ""; if (!tok || !(j.messages || []).length) break; }
      out.seed_all = await rosterAdd(db, fids, SRC_RX); st.all = now; return;
    }
    if (due("fol", DAY)) { // accounts @ns follows
      const j = await fj(HUB + "/v1/linksByFid?fid=" + NS_FID + "&link_type=follow&pageSize=1000", sr); used++;
      out.seed_fol = await rosterAdd(db, (j.messages || []).map(m => ((m.data || {}).linkBody || {}).targetFid), SRC_FOL); st.fol = now; return;
    }
    if (due("flw", DAY)) { // followers of @ns, newest first; deeper pages once a week (the hub token loops after the end, so stop on no news)
      const deep = due("flwDeep", 7 * DAY); let tok = "", seen = new Set();
      for (let p = 0; p < (deep ? M_SEED_MAX : 1); p++) {
        const j = await fj(HUB + "/v1/linksByTargetFid?target_fid=" + NS_FID + "&link_type=follow&pageSize=1000&reverse=true" + (tok ? "&pageToken=" + encodeURIComponent(tok) : ""), sr); used++;
        const f = (j.messages || []).map(m => (m.data || {}).fid).filter(x => x && !seen.has(x)); f.forEach(x => seen.add(x));
        tok = j.nextPageToken || ""; if (!f.length || !tok) break;
      }
      out.seed_flw = await rosterAdd(db, [...seen], SRC_FLW); st.flw = now; if (deep) st.flwDeep = now; return;
    }
    if (due("ch", 7 * DAY) && !(st.apiBack > now)) { // members of the Network School Life channel (/nsl)
      const j = await fj(FC + "/fc/channel-members?channelId=nsl&limit=100", sr, 6000); used++; out.api = (out.api || 0) + 1;
      out.seed_ch = await rosterAdd(db, ((j.result || {}).members || []).map(m => m.fid), SRC_CH); st.ch = now;
    }
  } catch (e) { if (e.status === 429) st.apiBack = now + 15 * 60e3; if (e.budget) throw e; }
}
// per run: verify a few FIDs (cache first, then the reference API), poll due members, count likes for top candidates, resolve mentions
export async function memCron(db, sr) {
  const now = Date.now(), out = { api: 0 };
  const cap0 = sr.cap; sr.cap = Math.min(cap0, sr.n + M_SUB);
  try {
    await nsmInit(db);
    const st = (await get(db, "mseed")) || {};
    await memSeed(db, sr, st, out);
    const rows = (await db.prepare("SELECT * FROM nsm WHERE ns = 1 OR ns IS NULL OR chk < ?").bind(now - RECHECK_YES).all()).results || [];
    const dirty = new Map(), kv = {};
    // 1) verification queue: never checked first (recast authors, then follows, channel, followers; newest FID first), then rechecks
    const vq = rows.filter(r => r.ns == null || (r.ns === 1 && now - r.chk > RECHECK_YES) || (r.ns === 0 && now - r.chk > RECHECK_NO))
      .sort((a, b) => ((a.ns == null) === (b.ns == null) ? 0 : a.ns == null ? -1 : 1) || a.src - b.src || b.fid - a.fid).slice(0, 12);
    const uc = await getMany(db, vq.map(r => "u:" + r.fid));
    let apiLeft = st.apiBack > now ? 0 : MV_API;
    for (const r of vq) {
      const c = uc["u:" + r.fid];
      if (c && c.ns != null && now - (c.at || 0) < USER_TTL) { r.ns = c.ns ? 1 : 0; r.chk = now; dirty.set(r.fid, r); continue; }
      if (apiLeft <= 0 || sr.n >= sr.cap) continue;
      apiLeft--; out.api++;
      try {
        const j = await fj(FC + "/v2/user?fid=" + r.fid, sr, 6000); const u = j && j.result && j.result.user;
        if (j && j.__nf) { r.ns = 0; r.chk = now; dirty.set(r.fid, r); continue; }
        if (u && u.fid) { r.ns = u.profile && u.profile.networkSchool ? 1 : 0; r.chk = now; dirty.set(r.fid, r); if (u.username) kv["u:" + r.fid] = { u: u.username, n: u.displayName || "", p: (u.pfp && u.pfp.url) || "", ns: !!r.ns, at: now }; }
      } catch (e) { if (e.status === 429) { st.apiBack = now + 15 * 60e3; apiLeft = 0; } if (e.budget) break; }
    }
    out.verified = [...dirty.values()].length;
    // 2) poll members whose own casts are due (active ones hourly), store top-level candidates for today and yesterday
    const today = dayOf(now), yday = dayOf(now - DAY), since0 = startOf(yday);
    const docs = await getMany(db, ["mc:" + today, "mc:" + yday, "ed:" + today, "ed:" + yday, "idx"]);
    const doc = d => docs["mc:" + d] || (docs["mc:" + d] = { d, c: {}, at: 0, final: 0 });
    const ivl = r => (r.last > now - 3 * DAY ? 3600e3 : r.last > now - 14 * DAY ? 4 * 3600e3 : 24 * 3600e3) * (r.hub === 0 ? 2 : 1);
    const due = rows.filter(r => r.ns === 1 && now - (r.poll || 0) >= ivl(r)).sort((a, b) => (a.poll || 0) - (b.poll || 0));
    let mpApi = st.apiBack > now ? 0 : MP_API; const pl = [];
    for (const r of due) {
      const room = sr.cap - sr.n - pl.length - M_LIKES - M_MENT; if (room <= 0) break;
      if (r.hub === 0) { if (mpApi <= 0) continue; mpApi--; }
      pl.push(r);
    }
    const add = (raw, r) => {
      if (raw.ts < since0 || raw.ts > now + 60e3) return;
      const dd = dayOf(raw.ts); const D = doc(dd); if (D.final) return;
      if (!memOk(raw)) return;
      const prev = D.c[raw.h]; const x = slim(raw); if (prev) { x.lk = prev.api ? x.lk : prev.lk; x.lkAt = prev.lkAt; x.rc = prev.api ? x.rc : prev.rc; }
      D.c[raw.h] = x; D.dirty = 1;
    };
    await Promise.all(pl.map(async r => {
      const since = Math.max(since0, (r.poll || 0) - 15 * 60e3);
      try {
        if (r.hub === 0) {
          out.api++;
          const j = await fj(FC + "/v2/profile-casts?fid=" + r.fid + "&limit=30", sr, 7000);
          const cs = ((j && j.result && j.result.casts) || []).filter(c => c.author && c.author.fid === r.fid);
          for (const c of cs) { const x = rawOfApi(c); x.lk = (c.reactions || {}).count | 0; x.rc = (c.recasts || {}).count | 0; x.rpl = (c.replies || {}).count | 0; if (x.ts > r.last) r.last = x.ts; if (x.ts >= since0) add(x, r); }
        } else {
          let tok = "", got = 0;
          for (let p = 0; p < 2; p++) {
            if (p && sr.n >= sr.cap - M_LIKES) break;
            const j = await fj(HUB + "/v1/castsByFid?fid=" + r.fid + "&pageSize=50&reverse=true" + (tok ? "&pageToken=" + encodeURIComponent(tok) : ""), sr);
            const ms = j.messages || []; got += ms.length; let oldest = Infinity;
            for (const m of ms) { const ts = ((m.data || {}).timestamp + FE) * 1000; if (ts < oldest) oldest = ts; if (ts > r.last) r.last = ts; if (m.data && m.data.castAddBody) add(rawOf(m), r); }
            tok = j.nextPageToken || ""; if (!tok || ms.length < 50 || oldest < since) break;
          }
          if (!got && !r.poll) r.hub = 0; // nothing on the hub (new FIDs): read this member through the reference API from now on
          else if (got) r.hub = 1;
        }
        r.poll = now; dirty.set(r.fid, r);
      } catch (e) { if (e.status === 429) st.apiBack = now + 15 * 60e3; }
    }));
    out.polled = pl.length;
    // 3) likes for the strongest hub candidates (hub has no counts): once after 2 h, once more after the day ends
    const lq = [];
    for (const D of [doc(today), doc(yday)]) {
      if (D.final) continue; const e = startOf(D.d) + DAY;
      const top = Object.values(D.c).filter(x => !x.api).sort((a, b) => memScore(b) - memScore(a)).slice(0, MEM_TOPN);
      for (const x of top) if ((!x.lkAt && now - x.ts > 2 * 3600e3) || (x.lkAt && x.lkAt < e && now > e + 3600e3)) lq.push([D, x]);
    }
    await Promise.all(lq.slice(0, Math.floor(Math.min(M_LIKES, Math.max(0, sr.cap - sr.n - M_MENT)) / 2)).map(async ([D, x]) => {
      try {
        const [a, b] = await Promise.all(["Like", "Recast"].map(t => fj(HUB + "/v1/reactionsByCast?target_fid=" + x.f + "&target_hash=" + x.h + "&reaction_type=" + t + "&pageSize=100", sr)));
        x.lk = (a.messages || []).length; x.rc = (b.messages || []).length; x.lkAt = Date.now(); D.dirty = 1;
      } catch (e) {}
    }));
    // 4) mentioned and quoted users of the shown candidates, from the hub (no rate limit), a few per run
    const need = new Set();
    for (const D of [doc(today), doc(yday)]) for (const x of Object.values(D.c).sort((a, b) => memScore(b) - memScore(a)).slice(0, MEM_SHOW + 6)) { x.mf.forEach(f => need.add(f)); if (x.q && !x.q.u && x.q.f) need.add(x.q.f); }
    if (need.size) {
      const have = await getMany(db, [...need].map(f => "u:" + f));
      const miss = [...need].filter(f => !have["u:" + f] && !kv["u:" + f]).slice(0, Math.max(0, Math.min(M_MENT, sr.cap - sr.n)));
      await Promise.all(miss.map(async f => { try { const u = await hubUser(f, sr); if (u.u) kv["u:" + f] = { ...u, at: now }; } catch (e) {} }));
    }
    // 5) save: trim each day to the strongest MEM_KEEP candidates, close days 8 h after they end
    for (const D of [doc(today), doc(yday)]) {
      const e = startOf(D.d) + DAY;
      if (!D.final && now > e + MEM_FINAL) { D.final = 1; D.dirty = 1; }
      if (!D.dirty) continue; delete D.dirty;
      const l = Object.values(D.c).sort((a, b) => memScore(b) - memScore(a)).slice(0, MEM_KEEP); D.c = Object.fromEntries(l.map(x => [x.h, x])); D.at = now;
      kv["mc:" + D.d] = D; out["m:" + D.d] = l.length;
      const ix = docs.idx || (docs.idx = {}); const m = memSelect(D, docs["ed:" + D.d]).sel.length;
      if (m && (!ix[D.d] || ix[D.d].m !== m)) { ix[D.d] = { n: 0, t: "", u: "", ...(ix[D.d] || {}), m }; kv.idx = ix; }
    }
    st.at = now; kv.mseed = st;
    await rosterSave(db, [...dirty.values()]);
    await putMany(db, kv);
  } finally { out.sub = sr.n; sr.cap = cap0; }
  return out;
}
// members' strongest casts for a day, without the ones @ns already picked; max MEM_PER_AUTHOR each
export function memSelect(D, ed) {
  if (!D || !D.c) return { sel: [], pool: 0 };
  const picked = new Set(((ed && ed.items) || []).map(x => x.h)); const ph = new Set(Object.keys((ed && ed.raw) || {}));
  const l = Object.values(D.c).filter(x => !picked.has(x.h) && !ph.has(x.h)).map(x => ({ x, s: memScore(x) })).sort((a, b) => b.s - a.s || b.x.ts - a.x.ts);
  const per = {}, sel = [];
  for (const o of l) { if (sel.length >= MEM_SHOW) break; if ((per[o.x.f] = (per[o.x.f] || 0) + 1) > MEM_PER_AUTHOR) continue; sel.push(o); }
  const inSel = new Set(sel.map(o => o.x.h)); const fam = l.filter(o => !inSel.has(o.x.h) && famHit(o.x.t || "")).slice(0, 6).map(o => ({ ...o, fx: 1 }));
  return { sel: sel.concat(fam), pool: l.length };
}
export async function memberItems(db, d, ed) {
  const D = await get(db, "mc:" + d); const { sel, pool } = memSelect(D, ed); if (!sel.length) return { items: [], pool };
  const need = new Set(); for (const { x } of sel) { need.add(x.f); x.mf.forEach(f => need.add(f)); if (x.q && x.q.f) need.add(x.q.f); }
  const cache = await getMany(db, [...need].map(f => "u:" + f)); const users = {}; for (const f of need) if (cache["u:" + f]) users[f] = cache["u:" + f];
  const items = sel.filter(o => users[o.x.f] && users[o.x.f].u).map(o => { const it = itemOf(o.x, o.x.ts, users); it.ns = 1; it.m = 1; it.sc = o.s; if (o.fx) it.fx = 1; if (o.x.lk != null && (o.x.api || o.x.lkAt)) { it.lk = o.x.lk; it.rc = o.x.rc || 0; } return it; });
  return { items, pool, final: D.final ? 1 : 0, at: D.at };
}

// ---------- QR (byte mode, ECC M, v1-10); self-contained so the screen page can embed its source ----------
export function qrMatrix(text) {
  const data = Array.from(new TextEncoder().encode(String(text)));
  const ECC = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26], BLK = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
  const raw = v => { let r = (16 * v + 128) * v + 64; if (v >= 2) { const a = Math.floor(v / 7) + 2; r -= (25 * a - 10) * a - 55; if (v >= 7) r -= 36; } return r; };
  const cap = v => Math.floor(raw(v) / 8) - ECC[v] * BLK[v];
  let ver = 1; for (; ver <= 10; ver++) { const bits = 4 + (ver < 10 ? 8 : 16) + data.length * 8; if (Math.ceil(bits / 8) <= cap(ver)) break; }
  if (ver > 10) throw new Error("qr: text too long");
  const bb = []; const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bb.push((v >>> i) & 1); };
  put(4, 4); put(data.length, ver < 10 ? 8 : 16); for (const b of data) put(b, 8);
  const dc = cap(ver); put(0, Math.min(4, dc * 8 - bb.length)); put(0, (8 - bb.length % 8) % 8);
  for (let p = 0xEC; bb.length < dc * 8; p ^= 0xEC ^ 0x11) put(p, 8);
  const cw = []; for (let i = 0; i < bb.length; i += 8) { let v = 0; for (let j = 0; j < 8; j++) v = v << 1 | bb[i + j]; cw.push(v); }
  const mul = (x, y) => { let z = 0; for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((y >>> i) & 1) * x; } return z & 255; };
  const deg = ECC[ver]; const gen = new Array(deg).fill(0); gen[deg - 1] = 1; let root = 1;
  for (let i = 0; i < deg; i++) { for (let j = 0; j < deg; j++) { gen[j] = mul(gen[j], root); if (j + 1 < deg) gen[j] ^= gen[j + 1]; } root = mul(root, 2); }
  const rem = d => { const r = new Array(deg).fill(0); for (const b of d) { const f = b ^ r.shift(); r.push(0); for (let i = 0; i < deg; i++) r[i] ^= mul(gen[i], f); } return r; };
  const nb = BLK[ver], tot = Math.floor(raw(ver) / 8), nShort = nb - tot % nb, shortLen = Math.floor(tot / nb);
  const blocks = []; for (let i = 0, k = 0; i < nb; i++) { const dl = shortLen - deg + (i < nShort ? 0 : 1); const d = cw.slice(k, k + dl); k += dl; const e = rem(d); if (i < nShort) d.push(0); blocks.push(d.concat(e)); }
  const fin = []; for (let i = 0; i < blocks[0].length; i++) for (let j = 0; j < nb; j++) if (i !== shortLen - deg || j >= nShort) fin.push(blocks[j][i]);
  const N = ver * 4 + 17; const M = [], F = []; for (let i = 0; i < N; i++) { M.push(new Array(N).fill(false)); F.push(new Array(N).fill(false)); }
  const set = (x, y, d) => { M[y][x] = d; F[y][x] = true; };
  for (let i = 0; i < N; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const finder = (cx, cy) => { for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) { const d = Math.max(Math.abs(dx), Math.abs(dy)), x = cx + dx, y = cy + dy; if (x >= 0 && x < N && y >= 0 && y < N) set(x, y, d !== 2 && d !== 4); } };
  finder(3, 3); finder(N - 4, 3); finder(3, N - 4);
  const al = []; if (ver > 1) { const n = Math.floor(ver / 7) + 2, step = Math.floor((ver * 8 + n * 3 + 5) / (n * 4 - 4)) * 2; al.push(6); for (let p = N - 7, k = 0; k < n - 1; k++, p -= step) al.splice(1, 0, p); }
  for (let i = 0; i < al.length; i++) for (let j = 0; j < al.length; j++) { if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) continue; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(al[i] + dx, al[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1); }
  const fmt = mask => { const d = mask; let r = d; for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537); const b = ((d << 10) | r) ^ 0x5412; const g = i => ((b >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) set(8, i, g(i)); set(8, 7, g(6)); set(8, 8, g(7)); set(7, 8, g(8)); for (let i = 9; i < 15; i++) set(14 - i, 8, g(i));
    for (let i = 0; i < 8; i++) set(N - 1 - i, 8, g(i)); for (let i = 8; i < 15; i++) set(8, N - 15 + i, g(i)); set(8, N - 8, true); };
  fmt(0);
  if (ver >= 7) { let r = ver; for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >>> 11) * 0x1F25); const b = (ver << 12) | r; for (let i = 0; i < 18; i++) { const bt = ((b >>> i) & 1) !== 0, a = N - 11 + i % 3, c = Math.floor(i / 3); set(a, c, bt); set(c, a, bt); } }
  let i = 0; for (let right = N - 1; right >= 1; right -= 2) { if (right === 6) right = 5; for (let vert = 0; vert < N; vert++) for (let j = 0; j < 2; j++) { const x = right - j, up = ((right + 1) & 2) === 0, y = up ? N - 1 - vert : vert; if (!F[y][x] && i < fin.length * 8) { M[y][x] = ((fin[i >>> 3] >>> (7 - (i & 7))) & 1) !== 0; i++; } } }
  const MF = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x, y) => x % 3 === 0, (x, y) => (x + y) % 3 === 0, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => x * y % 2 + x * y % 3 === 0, (x, y) => (x * y % 2 + x * y % 3) % 2 === 0, (x, y) => ((x + y) % 2 + x * y % 3) % 2 === 0];
  const apply = m => { for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) if (!F[y][x] && MF[m](x, y)) M[y][x] = !M[y][x]; };
  const pen = () => { let p = 0;
    for (let k = 0; k < 2; k++) for (let a = 0; a < N; a++) { let run = 1; const at = b => k ? M[b][a] : M[a][b]; for (let b = 1; b <= N; b++) { if (b < N && at(b) === at(b - 1)) run++; else { if (run >= 5) p += run - 2; run = 1; } } }
    for (let y = 0; y < N - 1; y++) for (let x = 0; x < N - 1; x++) { const c = M[y][x]; if (c === M[y][x + 1] && c === M[y + 1][x] && c === M[y + 1][x + 1]) p += 3; }
    const pat = [true, false, true, true, true, false, true];
    for (let k = 0; k < 2; k++) for (let a = 0; a < N; a++) for (let b = 0; b + 7 <= N; b++) { let m = true; for (let q = 0; q < 7; q++) if ((k ? M[b + q][a] : M[a][b + q]) !== pat[q]) { m = false; break; } if (!m) continue; const light = (s, e) => { for (let q = s; q < e; q++) { if (q < 0 || q >= N) continue; if (k ? M[q][a] : M[a][q]) return false; } return true; }; if (light(b - 4, b) || light(b + 7, b + 11)) p += 40; }
    let dark = 0; for (const r of M) for (const c of r) if (c) dark++; p += Math.floor(Math.abs(dark * 20 - N * N * 10) / (N * N)) * 10; return p; };
  let best = 0, bp = Infinity; for (let m = 0; m < 8; m++) { apply(m); fmt(m); const p = pen(); if (p < bp) { bp = p; best = m; } apply(m); }
  apply(best); fmt(best);
  return M;
}

// ---------- pages ----------
const FLAG = '<svg class="nsf" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect width="24" height="24" rx="6" fill="#673CFD"/><path d="M4.8 7.2c2.4-.75 4.8-.75 7.2 0s4.8.75 7.2 0v9.4c-2.4.75-4.8.75-7.2 0s-4.8-.75-7.2 0z" fill="#fff"/><path d="M12 9.1v5.6M9.2 11.9h5.6" stroke="#673CFD" stroke-width="1.8" stroke-linecap="round"/></svg>';
const FLAG_M = FLAG.replace('aria-hidden="true"', 'role="img" aria-label="Network School member"');
const THEME = `<script>(function(){var t=null;try{t=localStorage.getItem("folio.theme")}catch(e){}if(t)t=String(t).replace(/"/g,"");if(t!=="dark"&&t!=="light")t=window.matchMedia&&matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";document.documentElement.dataset.theme=t})()</script>`;
const CSS = `*{box-sizing:border-box}:root{--paper:#F4EFE6;--card:#FBF8F2;--ink:#1B1A17;--mute:#6E675C;--line:#E2D9C9;--acc:#A8341C;--ns:#673CFD;--sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;--serif:Georgia,"Iowan Old Style","Times New Roman",serif}
html[data-theme=dark]{--paper:#17150F;--card:#1F1C16;--ink:#ECE5D8;--mute:#B8AFA1;--line:#302B23;--acc:#E07A5F;--ns:#A994FF;color-scheme:dark}
html,body{margin:0;overflow-x:clip;background:var(--paper);color:var(--ink);font:16px/1.5 var(--sans)}a{color:inherit}main{max-width:640px;margin:0 auto;padding:12px 16px 48px}
.top{display:flex;justify-content:space-between;align-items:center;font-size:14px;margin:0 0 14px}.top a{color:var(--acc);text-decoration:none}
.mh{text-align:center;border-bottom:3px double var(--ink);padding:0 0 10px;margin:0 0 12px}.k{font-size:11.5px;letter-spacing:.12em;text-transform:uppercase;color:var(--mute);margin:0}
.mh h1{font:700 40px/1.05 var(--serif);margin:6px 0 6px;letter-spacing:-.01em}.dl{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;border-top:1px solid var(--ink);padding:6px 0 0;font-size:12.5px;color:var(--mute)}.dl b{color:var(--ink);font-weight:600}
.sub{font-size:14px;color:var(--mute);margin:0 0 12px;overflow-wrap:anywhere}
.nav{position:sticky;top:0;z-index:5;display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:6px;margin:0 -16px 8px;padding:8px 16px 9px;background:var(--paper);border-bottom:1px solid transparent;transition:border-color .2s}.nav.st{border-bottom-color:var(--line)}.nav a{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;min-width:0;padding:10px 4px 9px;border:1px solid rgba(103,60,253,.45);border-radius:16px;background:linear-gradient(160deg,rgba(103,60,253,.18),rgba(103,60,253,.04) 70%),var(--card);text-decoration:none;font:600 10px/1.1 var(--sans);letter-spacing:.08em;text-transform:uppercase;color:#b9a6ff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;-webkit-tap-highlight-color:transparent;box-shadow:inset 0 1px 0 rgba(255,255,255,.06),0 4px 14px -10px rgba(103,60,253,.9);transition:background .2s,color .2s,border-color .2s,transform .1s,box-shadow .2s}.nav a:active{transform:scale(.96)}.nav a svg,.nav>.z svg{width:22px;height:22px;display:block;color:var(--ns)}.nav a b,.nav>.z b{font-weight:600}.nav a.on svg{color:#fff}.nav a.on svg rect{fill:#fff}.nav a.on svg path[fill="#fff"]{fill:#673CFD}.nav a.on svg path[stroke="#673CFD"]{stroke:#fff}.nav>.z svg{color:var(--mute)}.nav>.z svg rect{fill:var(--mute)}.nav>.z{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;min-width:0;padding:10px 4px 9px;border:1px dashed color-mix(in srgb,var(--ns) 30%,var(--line));border-radius:16px;background:transparent;font:600 10px/1.1 var(--sans);letter-spacing:.08em;text-transform:uppercase;color:var(--mute);opacity:.55;white-space:nowrap;overflow:hidden}.nav>.z span{order:-1;font:700 18px/1 var(--serif);letter-spacing:0;color:var(--mute)}.nav a span{order:-1;font:700 18px/1 var(--serif);letter-spacing:0;color:var(--ink);font-variant-numeric:tabular-nums}.nav a.on{background:linear-gradient(160deg,#8460ff,#673CFD 60%,#5a2fe6);border-color:#8f70ff;color:rgba(255,255,255,.92);box-shadow:0 8px 20px -8px rgba(103,60,253,.95)}.nav a.on span{color:#fff}section,.grp{scroll-margin-top:64px}.vd{position:relative;margin:12px 0 4px;border-radius:14px;overflow:hidden;background:#000;aspect-ratio:16/9}.vd video{display:block;width:100%;height:100%;object-fit:contain;background:#000}.vd .vp{position:absolute;inset:0;margin:auto;width:60px;height:60px;border:0;border-radius:50%;background:rgba(103,60,253,.92);display:flex;align-items:center;justify-content:center;box-shadow:0 8px 24px -6px rgba(0,0,0,.6);cursor:pointer}.vd.pl .vp{display:none}.k .lg{display:inline-block;vertical-align:-3px;margin-right:6px;width:15px;height:15px;border-radius:4px}.nav a span{color:var(--ink)}
h2{font:700 13px/1 var(--sans);letter-spacing:.12em;text-transform:uppercase;margin:26px 0 0;padding:0 0 8px;border-bottom:1px solid var(--ink)}
.c{display:block;padding:14px 0;border-bottom:1px solid var(--line);min-width:0}.c:last-child{border-bottom:0}
.hd{display:grid;grid-template-columns:32px minmax(0,1fr) auto;gap:9px;align-items:center}.hd img,.hd .pf{width:32px;height:32px;border-radius:50%;object-fit:cover;background:var(--line)}.hd .pf{display:flex;align-items:center;justify-content:center;font:600 14px/1 var(--sans);color:var(--mute)}
.who{min-width:0;line-height:1.2}.who b{font-weight:600;font-size:14.5px;display:inline-flex;align-items:center;gap:5px;max-width:100%;overflow:hidden;white-space:nowrap;color:var(--ink)}.who .nm{overflow:hidden;text-overflow:ellipsis}.who>span{display:block;font-size:12.5px;color:var(--mute);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nsf{flex:none;border-radius:4px}.tm{font-size:12px;color:var(--mute);font-variant-numeric:tabular-nums}
.tx{margin:8px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font:16px/1.5 var(--sans)}.tx.cl{display:-webkit-box;-webkit-line-clamp:9;-webkit-box-orient:vertical;overflow:hidden}.tx a{color:var(--acc);text-decoration:none}
.more{background:none;border:0;padding:4px 0 0;color:var(--acc);font:600 13px var(--sans);cursor:pointer}
.im{display:grid;grid-template-columns:repeat(var(--n,1),minmax(0,1fr));gap:4px;margin:10px 0 0}.im img{width:100%;max-height:460px;aspect-ratio:var(--ar,4/3);object-fit:cover;border-radius:10px;background:var(--line);display:block}
.ch{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0 0}.ch a,.ch span{font-size:12.5px;text-decoration:none;border:1px solid var(--line);border-radius:8px;padding:4px 8px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--mute)}
.ft{display:flex;gap:14px;margin:10px 0 0;font-size:13px}.ft a{color:var(--acc);text-decoration:none;font-weight:600}.rp{font-size:12.5px;color:var(--mute);margin:6px 0 0}
.emp{padding:30px 0;color:var(--mute);text-align:center}.fm{border:1px solid color-mix(in srgb,var(--ns) 30%,var(--line));border-radius:22px;overflow:hidden;margin:14px 0 0;background:linear-gradient(180deg,color-mix(in srgb,var(--ns) 10%,var(--card)),var(--card) 60%);box-shadow:0 12px 30px -18px rgba(0,0,0,.6)}.fm-ph{display:grid;grid-template-columns:2fr 1fr 1fr;grid-template-rows:96px 96px;gap:3px}.fm-ph img{width:100%;height:100%;object-fit:cover;display:block;background:var(--line)}.fm-ph img.big{grid-row:span 2}.fm-ph img:nth-child(4){grid-column:span 2}.fm-bd{padding:16px}.fm-bd h3{margin:0;font:700 20px/1.25 var(--serif);color:var(--ink)}.fm-bd>p{margin:8px 0 0;font-size:14.5px;line-height:1.5;color:var(--ink);opacity:.86}.fm-k{margin:16px 0 8px!important;font:700 11px/1 var(--sans)!important;letter-spacing:.12em;text-transform:uppercase;color:var(--ns)!important;opacity:1!important}.fm-day{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:6px}.fm-day li{display:flex;flex-direction:column;gap:3px;padding:8px 10px;border-radius:12px;background:color-mix(in srgb,var(--ns) 10%,transparent);border:1px solid color-mix(in srgb,var(--ns) 22%,transparent)}.fm-day b{font:700 12px/1 var(--sans);color:var(--ns)}.fm-day span{font-size:12.5px;color:var(--ink)}.fm-tags{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 0}.fm-tags span{font-size:12px;padding:5px 10px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ns) 30%,var(--line));color:var(--ink)}.fm blockquote{margin:14px 0 0;padding:12px 14px;border-left:3px solid var(--ns);border-radius:0 12px 12px 0;background:color-mix(in srgb,var(--ns) 7%,transparent);font:italic 14.5px/1.5 var(--serif);color:var(--ink)}.fm cite{display:block;margin-top:6px;font:600 12px var(--sans);font-style:normal;color:var(--mute)}.fm-cta{display:flex;flex-wrap:wrap;gap:8px;margin:14px 0 0}.fm-cta a{padding:9px 15px;border-radius:999px;background:#673CFD;color:#fff;text-decoration:none;font:600 13px var(--sans);box-shadow:0 6px 14px -8px #673CFD}.fm-cta a+a{background:transparent;color:var(--ns);box-shadow:inset 0 0 0 1px var(--ns)}.nav a b,.nav>.z b{letter-spacing:.04em}.c{position:relative;margin:14px 0 0;padding:16px 16px 14px;border:1px solid color-mix(in srgb,var(--ns) 22%,var(--line));border-radius:20px;background:linear-gradient(180deg,color-mix(in srgb,var(--ns) 7%,var(--card)),var(--card) 140px);box-shadow:0 1px 0 rgba(255,255,255,.04) inset,0 10px 28px -18px rgba(0,0,0,.55)}.c:last-child{border-bottom:1px solid color-mix(in srgb,var(--ns) 22%,var(--line))}.c .hd img,.c .hd .pf{width:38px;height:38px;box-shadow:0 0 0 2px var(--card),0 0 0 3.5px color-mix(in srgb,var(--ns) 55%,transparent)}.c .hd{grid-template-columns:38px minmax(0,1fr) auto;gap:11px}.c .tm{font-size:11.5px;padding:4px 8px;border-radius:999px;background:color-mix(in srgb,var(--ns) 12%,transparent);color:var(--mute)}.c .tx{margin-top:11px;font-size:15.5px;line-height:1.55}.c .tx a{color:var(--ns);overflow-wrap:anywhere;word-break:break-all}.c .im{margin:12px -4px 0}.c .im img{border-radius:14px}.c .vd{margin:12px -4px 4px}.c .ch a,.c .ch span{border-color:color-mix(in srgb,var(--ns) 30%,var(--line));background:color-mix(in srgb,var(--ns) 8%,transparent);color:var(--ink);border-radius:999px;padding:5px 11px}.c .ft{align-items:center;flex-wrap:wrap;gap:8px 12px;margin:14px -16px -14px;padding:11px 16px;border-top:1px solid color-mix(in srgb,var(--ns) 14%,var(--line));border-radius:0 0 20px 20px;background:color-mix(in srgb,var(--ns) 5%,transparent)}.c .ft a{display:inline-flex;align-items:center;gap:6px;padding:7px 13px;border-radius:999px;background:#673CFD;color:#fff;font-size:12.5px;box-shadow:0 6px 14px -8px #673CFD}.c .ft a+a{background:transparent;color:var(--ns);box-shadow:inset 0 0 0 1px var(--ns)}.c .ft .cnt{margin-right:auto;color:var(--mute);font-size:12.5px}section h2{border-bottom:0;padding-bottom:2px;color:var(--ink)}
.pg{display:flex;justify-content:space-between;gap:10px;margin:28px 0 0;font-size:14px}.pg a{color:var(--acc);text-decoration:none}
.sh{font:600 14px/1 var(--sans);color:var(--acc);background:transparent;border:1px solid var(--acc);border-radius:999px;padding:8px 14px;cursor:pointer}
.bar{display:flex;justify-content:space-between;align-items:center;gap:10px;margin:22px 0 0;flex-wrap:wrap}.src{font-size:12.5px;color:var(--mute);margin:18px 0 0;overflow-wrap:anywhere}
.grp{font:700 12px/1 var(--sans);letter-spacing:.14em;text-transform:uppercase;color:var(--ns);margin:56px 0 4px;padding:18px 0 0;border-top:3px solid var(--ns)}#from-ns{margin-top:30px;border-top:0;padding-top:0}.grp small{display:block;margin-top:8px;font:400 13px/1.4 var(--sans);letter-spacing:0;text-transform:none;color:var(--mute,#9a9a9a)}.gs{font-size:13.5px;color:var(--mute);margin:8px 0 0}.sub b{color:var(--ink);font-weight:600}.cnt{font-size:12.5px;color:var(--mute);font-variant-numeric:tabular-nums}
.ar a{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 12px;padding:13px 0;border-bottom:1px solid var(--line);text-decoration:none}.ar b{font-weight:600}.ar .n{color:var(--mute);font-size:13px;text-align:right}.ar .t{grid-column:1/-1;font-size:13.5px;color:var(--mute);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`;
const SDK = `let sdk=null,inApp=false;try{({sdk}=await Promise.race([import("https://esm.sh/@farcaster/miniapp-sdk@0.4.0"),new Promise((_,j)=>setTimeout(()=>j(1),4000))]));sdk.actions.ready();try{inApp=!!(await Promise.race([sdk.context,new Promise(r=>setTimeout(()=>r(null),1500))]))}catch(e){}}catch(e){}
document.addEventListener("click",async e=>{const a=e.target.closest("a[target=_blank]");if(!a||!sdk||!inApp)return;e.preventDefault();try{if(a.dataset.h){await sdk.actions.viewCast({hash:a.dataset.h});return}await sdk.actions.openUrl(a.href)}catch(x){location.href=a.href}},true);`;
function linkify(t) {
  const md = []; t = String(t || "").replace(/\[([^\]\n]{1,120})\]\((https?:\/\/[^\s)]+)\)/g, (m, l, u) => "\u0000" + (md.push([l, u]) - 1) + "\u0000");
  const h = esc(t).replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])|(^|[\s(])@([a-z0-9][a-z0-9_.-]{0,30}[a-z0-9]|[a-z0-9])/gi, (m, url, pre, u) => url ? `<a href="${url}" target="_blank" rel="noopener">${url.replace(/^https?:\/\//, "").slice(0, 60)}</a>` : `${pre}<a href="https://farcaster.xyz/${u}" target="_blank" rel="noopener">@${u}</a>`).replace(/\u0000(\d+)\u0000/g, (m, i) => `<a href="${esc(md[i][1])}" target="_blank" rel="noopener">${esc(md[i][0])}</a>`);
  const ks = []; return emph(h.replace(/<a [^>]*>[^<]*<\/a>/g, a => "\u0001" + (ks.push(a) - 1) + "\u0001")).replace(/\u0001(\d+)\u0001/g, (m, k) => ks[k]);
}
// markdown emphasis in plain text parts: **bold**, *italic*, _italic_ (never inside words or links)
const emph = p => p.replace(/(^|[\s(\[])\*\*(?=\S)([^*\n]{1,200}?\S)\*\*(?=$|[\s).,!?;:\]])/g, "$1<strong>$2</strong>").replace(/(^|[\s(\[])([*_])(?=\S)([^*_\n]{1,300}?\S)\2(?=$|[\s).,!?;:\]])/g, "$1<em>$3</em>");
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (e) { return u.slice(0, 40); } };
const px = (u, w) => !u ? "" : /^https:\/\/imagedelivery\.net\/[^/]+\/[^/]+\/original$/.test(u) ? u.replace(/\/original$/, "/w=" + w) : /^https:\/\/imagedelivery\.net\//.test(u) || !/^https:/.test(u) ? u : "/im?u=" + encodeURIComponent(u) + (/imgur\.com/i.test(u) ? "&r=2" : "");
// post photo: Cloudflare Images variant when available, otherwise a resized webp from wsrv (original is often 0.5 MB+)
const pi = (u, w) => !u ? "" : /^https:\/\/imagedelivery\.net\//.test(u) ? px(u, w) : /^https:/.test(u) ? "https://wsrv.nl/?url=" + encodeURIComponent(u) + "&w=" + w + "&we&q=78&output=webp" : u;
function card(x) {
  const ini = esc(((x.n || x.u || "?").trim()[0] || "?").toUpperCase());
  const pf = x.p ? `<img src="${esc(px(x.p, 96))}" alt="" loading="lazy" referrerpolicy="no-referrer" data-i="${ini}" data-o="${esc(x.p)}">` : `<span class="pf">${ini}</span>`;
  const nm = esc((x.n || x.u || "").trim() || x.u);
  const im = (x.im || []).length ? `<a class="im" style="--n:${Math.min(2, x.im.length)};--ar:${x.im.length === 1 ? "auto" : "1/1"}" href="${esc(castUrl(x.u, x.h))}" target="_blank" rel="noopener" data-h="${esc(x.h)}">${x.im.slice(0, 4).map(u => `<img src="${esc(pi(u, x.im.length === 1 ? 900 : 480))}" alt="Image from @${esc(x.u)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-o="${esc(u)}">`).join("")}</a>` : "";
  const vds = (x.vd || []).filter(u => /^https:/.test(u)).slice(0, 2).map(u => { const fc = /^https:\/\/stream\.farcaster\.xyz\/v1\/video\/[0-9a-f-]+\.m3u8$/i.test(u); return `<div class="vd"><video playsinline preload="none" aria-hidden="true" tabindex="-1" ${fc ? `poster="/vt?u=${esc(encodeURIComponent(u))}" ` : ""}data-src="${esc(u)}"></video><button class="vp" type="button" aria-label="Play video"><svg viewBox="0 0 24 24" width="26" height="26"><path d="M8 5v14l11-7z" fill="#fff"/></svg></button></div>`; }).join("");
  const chips = [...(x.ln || []).map(u => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(host(u))}</a>`), ...(x.q ? [`<a href="${esc(castUrl(x.q.u, x.q.h))}" target="_blank" rel="noopener" data-h="${esc(x.q.h)}">Quoting ${x.q.u ? "@" + esc(x.q.u) : "a cast"}</a>`] : []), ...(x.ch ? [`<span>/${esc(x.ch)}</span>`] : [])];
  const long = (x.t || "").length > 520 || (x.t || "").split("\n").length > 10;
  return `<article class="c" id="c-${esc(short(x.h))}"><div class="hd">${pf}<div class="who"><b><span class="nm">${nm}</span>${x.ns ? FLAG_M : ""}</b><span>@${esc(x.u)}${x.rp ? " \u00b7 reply" : ""}</span></div><span class="tm${x.yd ? " yd" : ""}" title="Astana time">${x.yd ? esc(fmtDay(dayOf(x.ts), { month: "short", day: "numeric" })) + " \u00b7 " : ""}${hhmm(x.ts)}</span></div>${x.t ? `<p class="tx${long ? " cl" : ""}" dir="auto">${linkify(x.t)}</p>${long ? `<button class="more" type="button">Read more</button>` : ""}` : ""}${im}${vds}${chips.length ? `<div class="ch">${chips.join("")}</div>` : ""}<div class="ft">${x.lk != null ? `<span class="cnt">${x.lk >= 100 ? "100+" : x.lk} ${x.lk === 1 ? "like" : "likes"}${x.rc ? " \u00b7 " + (x.rc >= 100 ? "100+" : x.rc) + (x.rc === 1 ? " recast" : " recasts") : ""}</span>` : ""}<a href="${esc(castUrl(x.u, x.h))}" target="_blank" rel="noopener" data-h="${esc(x.h)}">Open on Farcaster</a>${x.art ? `<a href="/?a=${esc(x.h)}">Read in Folio</a>` : ""}</div></article>`;
}
function shell(o, title, head, body, script) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>${head || ""}<meta name="theme-color" content="#F4EFE6">${THEME}<style>${CSS}</style></head><body>${body}<script type="module">${SDK}${script || ""}</script></body></html>`;
}
// latest @ns post before day d, shown when @ns has not posted that day yet (never empty "From @ns")
async function ownLatest(db, d) {
  try {
    const st = await get(db, "own"); if (!st || !st.l || !st.l.length) return null;
    const s0 = startOf(d);
    const m = st.l.filter(x => (x.data.timestamp + FE) * 1000 < s0).sort((a, b) => b.data.timestamp - a.data.timestamp)[0];
    if (!m) return null;
    const r = rawOf(m), ts = r.ts;
    const need = [NS_FID, ...r.mf, ...(r.q && r.q.f ? [r.q.f] : [])];
    const cache = await getMany(db, need.map(f => "u:" + f)); const users = {};
    for (const f of need) if (cache["u:" + f]) users[f] = cache["u:" + f];
    if (!users[NS_FID]) users[NS_FID] = { u: "ns", n: "Network School", p: "", ns: null };
    const x = itemOf(r, ts, users); x.own = 1; x.prev = 1; return x;
  } catch (e) { return null; }
}
// Families filter (2026-12-13): family/kids life must be the subject, not a passing mention.
// Strip community-as-family phrasing, "Network School", product uses ("kids' clothes") and travel mentions ("back to my children"),
// then need 2 distinct strong terms, or 1 strong term plus a family-life context term or in the first 120 chars, or 2 distinct weak terms.
const FAM_RE = /\b(kids?|child(ren)?|famil(y|ies)|parenting|bab(y|ies)|toddlers?|pregnan\w*|childcare|kindergarten|school[- ]age)\b/gi;
const FAM_WEAK = /\b(sons?|daughters?|moms?|mums?|mothers?|dads?|fathers?|parents?|wife|husband)\b/gi;
const FAM_NOT = /\b(one big|(feels |is |are )?like (a |one )?|(ns|network school|farcaster|crypto|web3|community|startup|builder) )famil(y|ies)\b|\bnetwork school\b|\bkids?['’]?s?\s+(clothes|clothing|toys?|shoes|wear|stuff|products?|market\w*|brands?)\b|\b(back|home|flight|fly\w*|return\w*) to (my|our) (kids|children|family)\b/gi;
const FAM_CTX = /\b(fertility|school|kids?['’]? (programme|program|class(es)?|club)|playground|parents?|parenting|raising|childcare|daycare|nanny|ns for families|bring(ing)? (my|our|your) (family|kids|children)|with (my|our) (family|kids|children|toddlers?|bab(y|ies)))\b/i;
const famKey = w => w.toLowerCase().replace(/^(kid|child|famil|bab|toddler|pregnan|son|daughter|mom|mum|mother|dad|father|parent).*/, "$1");
export const famHit = t => {
  const c = t.replace(FAM_NOT, " "), m = [...c.matchAll(FAM_RE)], strong = new Set(m.map(x => famKey(x[0])));
  const weak = new Set((c.match(FAM_WEAK) || []).map(famKey));
  return strong.size >= 2 || (strong.size === 1 && (FAM_CTX.test(c) || m[0].index < 120)) || weak.size >= 2;
};
const FAM_IMG = ["smilingfam", "robotbuild", "chessgirls", "swings"].map(n => "https://assets.ns.com/static/families/hero/" + n + ".jpg");
function familiesBlock(posts, isToday) {
  const day = [["9:00", "Reading"], ["10:00", "Foundational skills"], ["11:00", "Languages"], ["12:00", "Lunch"], ["13:00", "Math"], ["14:00", "Chess"], ["15:00", "Recess"]];
  return `<p class="grp" id="families">Families<small>Life at NS Astana with kids, from ns.com/families</small></p><section id="fam"><div class="fm">`
    + `<div class="fm-ph">${FAM_IMG.map((u, i) => `<img src="${esc(px(u, 600))}" alt="Families at Network School" loading="lazy" referrerpolicy="no-referrer"${i ? "" : ' class="big"'}>`).join("")}</div>`
    + `<div class="fm-bd"><h3>Bring your family to Network School</h3><p>Live and work at NS Astana with your family: coworking, gym, daily meals, a weekday kids programme and family events.</p>`
    + `<p class="fm-k">A kid's day at NS</p><ol class="fm-day">${day.map(([t, l]) => `<li><b>${t}</b><span>${l}</span></li>`).join("")}</ol>`
    + `<div class="fm-tags">${["English clubs", "City excursions", "Cultural experiences", "Sport clubs", "Robotics", "Ice skating"].map(t => `<span>${t}</span>`).join("")}</div>`
    + `<blockquote>\u201cThe closeness of the community is very helpful for shared childcare, since it takes a village to raise a kid.\u201d<cite>Simon &amp; Ariel, NS parents</cite></blockquote>`
    + `<div class="fm-cta"><a href="https://ns.com/families" target="_blank" rel="noopener">Explore NS for Families</a><a href="https://farcaster.xyz/balajis.eth/0x3590b36e" target="_blank" rel="noopener">Balaji on families</a></div></div></div>`
    + (posts.length ? `<h2>${isToday ? "Recent family posts" : "Family posts that day"}</h2>${posts.map(card).join("")}` : "") + `</section>`;
}
function editionPage(o, d, ed, mem, ownPrev, famX) {
  const today = dayOf(Date.now()), isToday = d === today;
  const items = (ed && ed.items) || [], miAll = (mem && mem.items) || [], mi = miAll.filter(x => !x.fx);
  const own0 = items.filter(x => x.own), np = items.length - own0.length;
  const own = own0.length ? own0 : (ownPrev ? [ownPrev] : []);
  const by = {}; for (const [k] of SECS) by[k] = items.filter(x => x.s === k && !x.own && x.f !== NS_FID && !own.some(o => o.h === x.h));
  const prev = dayOf(startOf(d) - DAY / 2), next = dayOf(startOf(d) + DAY * 1.5);
  const url = o + "/ns/" + d;
  const embed = { version: "1", imageUrl: o + "/ns/" + d + ".png", button: { title: "Read the edition", action: { type: "launch_miniapp", name: "Folio", url, splashImageUrl: o + "/img/splash.png", splashBackgroundColor: "#F4EFE6" } } };
  const _yb = Math.max(0, ...items.concat(mi).map(x => +x.yd || 0));
  const CY = ed && ed.carry && _yb ? esc(fmtDay(dayOf(Date.now() - _yb * DAY), { month: "short", day: "numeric" })) : "";
  const desc = items.length || mi.length ? `${items.length} recast by @ns and ${mi.length} from members on ${fmtDay(d, { month: "long", day: "numeric" })}` : "What @ns recast and what Network School members posted";
  const head = `<meta property="og:title" content="NS Daily, ${esc(fmtDay(d, { month: "long", day: "numeric", year: "numeric" }))}"><meta property="og:description" content="${esc(desc)}"><meta property="og:image" content="${esc(embed.imageUrl)}"><meta name="fc:miniapp" content="${esc(JSON.stringify(embed))}"><link rel="canonical" href="${esc(url)}">`;
  const upd = ed && ed.at ? Math.max(0, Math.round((Date.now() - ed.at) / 60e3)) : null;
  const status = isToday ? `Updated through the day${upd != null ? " \u00b7 last check " + (upd < 1 ? "just now" : upd + " min ago") : ""}` : (ed && !ed.final ? "Still collecting" : "Final edition");
  const IC = { ns: '<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="6" fill="#673CFD"/><path d="M6.5 7.5c2.2-1.1 3.9-1.1 5.5 0s3.3 1.1 5.5 0v8c-2.2 1.1-3.9 1.1-5.5 0s-3.3-1.1-5.5 0z" fill="#fff"/><path d="M12 9.6v4.4M9.8 11.8h4.4" stroke="#673CFD" stroke-width="1.6" stroke-linecap="round"/></svg>',
    shipped: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 15c-1.5 1.3-2 5-2 5s3.7-.5 5-2c.7-.8.7-2.1-.1-2.9-.8-.8-2.1-.8-2.9-.1z"/><path d="M12 15l-3-3c.9-2.4 2-4.6 3.5-6.4A9.5 9.5 0 0 1 21 3c0 2.7-.8 6-2.6 8.5C16.6 13 14.4 14.1 12 15z"/><path d="M9 12H4s.6-3 2-4c1.6-1.1 5 0 5 0M12 15v5s3-.6 4-2c1.1-1.6 0-5 0-5"/></svg>',
    events: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M8 3v4M16 3v4M3 10h18"/></svg>',
    photos: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/></svg>',
    notes: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
    families: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="7" cy="6" r="2.5"/><circle cx="17" cy="6" r="2.5"/><circle cx="12" cy="12.5" r="2"/><path d="M3.5 20v-5a3.5 3.5 0 0 1 7 0M13.5 15a3.5 3.5 0 0 1 7 0v5M9.5 20.5a2.5 2.5 0 0 1 5 0"/></svg>',
    recast: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2l4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>',
    members: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.4 3.2-5.5 6.5-5.5s5.9 2.1 6.5 5.5"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18.5 14.8c1.6.8 2.7 2.6 3 5.2"/></svg>' };
  const tl = (k, l, n, href) => n ? `<a href="#${href}" aria-label="${l}">${IC[k]}<b>${l}</b></a>` : `<span class="z" aria-disabled="true">${IC[k]}<b>${l}</b></span>`;
  const nPick = SECS.reduce((s, [k]) => s + by[k].length, 0);
  const nav = tl("ns", "@ns", own.length, "from-ns") + tl("recast", "Recast", nPick, "picks") + tl("members", "Members", mi.length, "members-k") + tl("families", "Families", 1, "families");
  const picks = SECS.filter(([k]) => by[k].length).map(([k, l]) => `<section id="${k}"><h2>${l}</h2>${by[k].map(card).join("")}</section>`).join("");
  const famP = items.concat(miAll, famX || []).filter(x => famHit(x.t || "")).filter((x, i, a) => a.findIndex(y => y.h === x.h) === i).slice(0, 6);
  const secs = (own.length ? `<p class="grp" id="from-ns">From @ns<small>Posted by the Network School account itself</small></p><section id="ns-own"><h2>${own0.length ? "Posted by Network School" : "Latest from Network School"}</h2>${own0.length ? "" : `<p class="gs">No new post from @ns ${isToday ? "yet today" : "that day"}. This is their most recent one, from ${esc(fmtDay(dayOf(own[0].ts), { weekday: "short", month: "short", day: "numeric" }))}.</p>`}${own.map(card).join("")}</section>` : "") + (picks ? `<p class="grp" id="picks">Recast by @ns<small>Posts by others that @ns shared</small></p>${picks}` : "") + (mi.length ? `<p class="grp" id="members-k">More from members<small>Top member posts @ns did not recast</small></p><section id="members"><h2>Top posts by members</h2><p class="gs">The ${mi.length} strongest top-level casts by Network School members${isToday ? " today" : " that day"}, ranked by likes, recasts, media and length. Replies, very short casts and anything @ns already picked are left out.</p>${mi.map(card).join("")}</section>` : "") + familiesBlock(famP, isToday);
  const body = `<main><div class="top"><a href="/">\u2190 Folio</a><a href="/ns/archive">Past editions</a></div>
<header class="mh"><p class="k"><svg class="lg" viewBox="0 0 24 24" aria-hidden="true"><rect width="24" height="24" rx="6" fill="#673CFD"/><path d="M4.8 7.2c2.4-.75 4.8-.75 7.2 0s4.8.75 7.2 0v9.4c-2.4.75-4.8.75-7.2 0s-4.8-.75-7.2 0z" fill="#fff"/><path d="M12 9.1v5.6M9.2 11.9h5.6" stroke="#673CFD" stroke-width="1.8" stroke-linecap="round"/></svg>Network School \u00b7 Astana</p><h1>NS Daily</h1><div class="dl"><b>${esc(fmtDay(d))}</b><span>${own0.length ? own0.length + " from @ns \u00b7 " : ""}${nPick} recast by @ns \u00b7 ${mi.length} from members${CY ? " \u00b7 since " + CY : ""}</span></div></header>
<p class="sub">Astana time \u00b7 ${esc(status)}</p>${nav ? `<nav class="nav">${nav}</nav>` : ""}
${secs || `<p class="emp">${isToday ? "Nothing yet today. The edition fills in as @ns recasts and members post." : "Nothing collected for this day."}${isToday ? ` <a href="/ns/${prev}">Read yesterday</a>` : ""}</p>`}
<div class="bar"><button class="sh" id="sh" type="button">Share edition</button><a href="/ns/screen" style="font-size:13px;color:var(--mute)">Screen mode</a></div>
<div class="pg"><a href="/ns/${prev}">\u2190 ${esc(fmtDay(prev, { weekday: "short", month: "short", day: "numeric" }))}</a>${d < today ? `<a href="/ns/${next}">${esc(fmtDay(next, { weekday: "short", month: "short", day: "numeric" }))} \u2192</a>` : ""}</div>
<p class="src">Compiled from public casts recast by <a href="https://farcaster.xyz/ns" target="_blank" rel="noopener">@ns</a> and public casts by accounts with the Network School badge, read from the Farcaster protocol. Sections are sorted by simple rules. Times are Astana time.</p></main>`;
  const SH = JSON.stringify({ text: "NS Daily, " + fmtDay(d, { weekday: "long", month: "long", day: "numeric" }) + ": recast by @ns and from Network School members", url }).replace(/</g, "\\u003c");
  const script = `const SH=${SH};const b=document.getElementById("sh");b.onclick=async()=>{if(sdk&&inApp){try{await sdk.actions.composeCast({text:SH.text,embeds:[SH.url]});return}catch(e){}}if(navigator.share){try{await navigator.share({text:SH.text,url:SH.url});return}catch(e){if(e&&e.name==="AbortError")return}}try{await navigator.clipboard.writeText(SH.text+" "+SH.url);b.textContent="Link copied"}catch(e){}};
document.querySelectorAll(".more").forEach(m=>m.onclick=()=>{const t=m.previousElementSibling,open=t.classList.toggle("cl");m.textContent=open?"Read more":"Read less";m.setAttribute("aria-expanded",String(!open));if(open){const y=t.getBoundingClientRect().top;if(y<0)window.scrollBy(0,y-90)}});
document.querySelectorAll(".tx.cl").forEach(t=>{if(t.scrollHeight<=t.clientHeight+2){t.classList.remove("cl");const m=t.nextElementSibling;if(m&&m.classList.contains("more"))m.remove()}});
const NV=document.querySelector(".nav");if(NV){const LS=[...NV.querySelectorAll('a[href^="#"]')];const TG=a=>document.getElementById(a.getAttribute("href").slice(1));let lock=0;const mark=a=>{LS.forEach(x=>x.classList.toggle("on",x===a));if(a){const l=a.offsetLeft-16,r=a.offsetLeft+a.offsetWidth-NV.clientWidth+16;if(NV.scrollLeft>l)NV.scrollTo({left:l,behavior:"smooth"});else if(NV.scrollLeft<r)NV.scrollTo({left:r,behavior:"smooth"})}};NV.addEventListener("click",e=>{const a=e.target.closest('a[href^="#"]');if(!a)return;e.preventDefault();const t=TG(a);if(!t)return;mark(a);lock=Date.now()+1500;const want=()=>t.getBoundingClientRect().top-NV.offsetHeight-6;let stop=0;const quit=()=>{stop=1};addEventListener("touchstart",quit,{once:true,passive:true});addEventListener("wheel",quit,{once:true,passive:true});const t0=performance.now(),dur=Math.min(700,260+Math.abs(want())/12);const s0=window.scrollY;const step=now=>{if(stop)return;const p=Math.min(1,(now-t0)/dur),e=1-Math.pow(1-p,3);const goal=window.scrollY+want();window.scrollTo(0,Math.round(s0+(goal-s0)*e));lock=Date.now()+300;if(p<1)requestAnimationFrame(step);else{let n=0;const fix=()=>{if(stop||++n>20)return;const d=want();if(Math.abs(d)>2){window.scrollTo(0,window.scrollY+d);lock=Date.now()+300}setTimeout(fix,150)};setTimeout(fix,120)}};requestAnimationFrame(step);try{history.replaceState(null,"",a.getAttribute("href"))}catch(x){}});const spy=()=>{NV.classList.toggle("st",NV.getBoundingClientRect().top<=0.5&&window.scrollY>0);if(Date.now()<lock)return;let cur=null;const off=NV.offsetHeight+24;for(const a of LS){const t=TG(a);if(t&&t.getBoundingClientRect().top<=off)cur=a}if(!LS.some(x=>x===cur&&x.classList.contains("on")))mark(cur)};let rq=0;addEventListener("scroll",()=>{if(!rq){rq=1;requestAnimationFrame(()=>{rq=0;spy()})}},{passive:true});spy();if(location.hash){const a=LS.find(x=>x.getAttribute("href")===location.hash);if(a)setTimeout(()=>a.click(),60)}}
const AV=i=>{const o=i.dataset.o||"",k=+(i.dataset.k||0);const alt=[o,"/im?u="+encodeURIComponent(o)+"&r=2","https://wsrv.nl/?url="+encodeURIComponent(o)+"&w=96&h=96&fit=cover","https://images.weserv.nl/?url="+encodeURIComponent(o)+"&w=96&h=96&fit=cover"].filter(u=>o&&u!==i.getAttribute("src"));if(k<alt.length){i.dataset.k=k+1;i.src=alt[k];return}const s=document.createElement("span");s.className="pf";s.textContent=i.dataset.i||"";i.replaceWith(s)};const VPL=async w=>{const v=w.querySelector("video"),s=v.dataset.src;w.classList.add("pl");v.controls=true;v.removeAttribute("aria-hidden");v.removeAttribute("tabindex");if(!v.src&&!v._h){if(/\.m3u8/i.test(s)&&!v.canPlayType("application/vnd.apple.mpegurl")){try{const H=(await import("https://esm.sh/hls.js@1.5.17")).default;if(H.isSupported()){const h=new H();h.loadSource(s);h.attachMedia(v);v._h=h}else v.src=s}catch(e){v.src=s}}else v.src=s}v.play().catch(()=>{})};document.querySelectorAll(".vd").forEach(w=>{w.querySelector(".vp").addEventListener("click",()=>VPL(w));w.querySelector("video").addEventListener("play",()=>{if(!w.classList.contains("pl"))VPL(w)})}); document.querySelectorAll(".hd img").forEach(i=>{i.addEventListener("error",()=>AV(i));if(i.complete&&!i.naturalWidth)AV(i)});
const IMF=i=>{const o=i.dataset.o||"",k=+(i.dataset.k||0);const alt=["/im?u="+encodeURIComponent(o)+(/imgur\.com/i.test(o)?"&r=2":""),o,"https://images.weserv.nl/?url="+encodeURIComponent(o)+"&w=900&we"].filter(u=>o&&u!==i.getAttribute("src"));if(k<alt.length){i.dataset.k=k+1;i.src=alt[k];return}i.style.display="none";const a=i.closest(".im");if(a&&![...a.querySelectorAll("img")].some(x=>x.style.display!=="none"))a.style.display="none"};document.querySelectorAll(".im img").forEach(i=>{i.addEventListener("error",()=>IMF(i));if(i.complete&&!i.naturalWidth&&i.getAttribute("src"))IMF(i)});`;
  return shell(o, "NS Daily, " + fmtDay(d, { month: "long", day: "numeric", year: "numeric" }), head, body, script);
}
function archivePage(o, ix) {
  const today = dayOf(Date.now());
  const ds = Object.keys(ix || {}).filter(d => d <= today).sort().reverse();
  const li = ds.map(d => `<a href="/ns/${d}"><b>${esc(fmtDay(d, { weekday: "long", month: "long", day: "numeric" }))}${d === today ? " \u00b7 today" : ""}</b><span class="n">${ix[d].n | 0} picked${ix[d].m ? " \u00b7 " + ix[d].m + " from members" : ""}</span><span class="t" dir="auto">${ix[d].u ? "@" + esc(ix[d].u) + ": " : ""}${esc(ix[d].t || "")}</span></a>`).join("");
  const body = `<main><div class="top"><a href="/ns">\u2190 Today's edition</a><a href="/">Folio</a></div><header class="mh"><p class="k">Network School \u00b7 Astana</p><h1>NS Daily</h1><div class="dl"><b>Past editions</b><span>${ds.length}</span></div></header><div class="ar">${li || `<p class="emp">No editions yet.</p>`}</div></main>`;
  return shell(o, "NS Daily, past editions", `<meta property="og:title" content="NS Daily, past editions">`, body, "");
}
function screenPage(o, d) {
  // 1080x1920 portrait canvas, scaled to fit any screen. Rotates pages of casts; each cast has a QR code to farcaster.xyz.
  const css = `*{box-sizing:border-box}html,body{margin:0;height:100%;background:#0E0D0B;overflow:hidden}#cv{position:absolute;left:0;top:0;width:1080px;height:1920px;transform-origin:0 0;background:#F4EFE6;color:#1B1A17;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;display:flex;flex-direction:column;padding:56px 60px 44px}
.mh{text-align:center;border-bottom:5px double #1B1A17;padding-bottom:18px}.mh .k{font-size:24px;letter-spacing:.16em;text-transform:uppercase;color:#6E675C;margin:0}.mh h1{font:700 112px/1 Georgia,"Times New Roman",serif;margin:12px 0 14px;letter-spacing:-.01em}
.dl{display:flex;justify-content:space-between;border-top:2px solid #1B1A17;padding-top:12px;font-size:28px;color:#4A453D}.dl b{color:#1B1A17}
#list{flex:1;display:flex;flex-direction:column;justify-content:flex-start;gap:0;padding-top:8px;overflow:hidden}
.c{display:grid;grid-template-columns:minmax(0,1fr) 216px;gap:28px;padding:26px 0;border-bottom:2px solid #E2D9C9;align-items:start}.c:last-child{border-bottom:0}
.c.wi{grid-template-columns:200px minmax(0,1fr) 216px}.ph{width:200px;height:200px;border-radius:16px;object-fit:cover;background:#E2D9C9}
.sec.m{color:#5A3FC8}.sec{font-size:20px;letter-spacing:.14em;text-transform:uppercase;color:#A8341C;font-weight:700;margin:0 0 8px}.hd{display:flex;align-items:center;gap:14px;min-width:0}.hd img{width:56px;height:56px;border-radius:50%;object-fit:cover;flex:none;background:#E2D9C9}
.who{min-width:0}.who b{display:flex;align-items:center;gap:8px;font-size:30px;line-height:1.15;white-space:nowrap;overflow:hidden;color:#1B1A17}.who .nm{overflow:hidden;text-overflow:ellipsis}.who>span{display:block;font-size:24px;color:#6E675C;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.nsf{color:#6B4FD8;flex:none}
.tx{font-size:32px;line-height:1.36;margin:14px 0 0;display:-webkit-box;-webkit-line-clamp:5;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;white-space:pre-line}
.qr{display:flex;flex-direction:column;align-items:center;gap:8px}.qr svg{width:216px;height:216px;display:block;border-radius:8px}.qr span{font-size:19px;color:#6E675C;text-align:center;line-height:1.2}
.ft{display:flex;justify-content:space-between;align-items:center;border-top:2px solid #1B1A17;padding-top:16px;font-size:24px;color:#4A453D}.dots{display:flex;gap:10px}.dots i{width:14px;height:14px;border-radius:50%;background:#D9CFBD}.dots i.on{background:#1B1A17}
.emp{font-size:36px;color:#6E675C;text-align:center;margin-top:300px;line-height:1.4}`;
  const body = `<div id="cv"><header class="mh"><p class="k">Network School \u00b7 Astana</p><h1>NS Daily</h1><div class="dl"><b id="dt"></b><span id="ck"></span></div></header><div id="list"></div><footer class="ft"><span>Recast by @ns, then posts from members. Scan to open a cast.</span><span class="dots" id="dots"></span></footer></div>`;
  const script = `${qrMatrix.toString()}
const FLAG=${JSON.stringify(FLAG.replace('width="14" height="14"', 'width="26" height="26"'))};const D0=${JSON.stringify(d || "")};const ROT=Math.max(8,Math.min(60,+(new URLSearchParams(location.search).get("s")||15)));
const cv=document.getElementById("cv");const fit=()=>{const s=Math.min(innerWidth/1080,innerHeight/1920);cv.style.transform="scale("+s+")";cv.style.left=((innerWidth-1080*s)/2)+"px";cv.style.top=((innerHeight-1920*s)/2)+"px"};addEventListener("resize",fit);fit();
const E=s=>String(s==null?"":s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const qr=t=>{const M=qrMatrix(t),N=M.length,W=N+4;let p="";for(let y=0;y<N;y++)for(let x=0;x<N;x++)if(M[y][x])p+="M"+(x+2)+" "+(y+2)+"h1v1h-1z";return '<svg viewBox="0 0 '+W+' '+W+'" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="'+W+'" height="'+W+'" fill="#fff"/><path d="'+p+'" fill="#000"/></svg>'};
const RS=(u,w)=>/^https:\/\/imagedelivery\.net\//.test(u)||!/^https:/.test(u)?u:"https://wsrv.nl/?url="+encodeURIComponent(u)+"&w="+w+"&h="+w+"&fit=cover&output=webp";
window.SF=i=>{const o=i.dataset.o||"",k=+(i.dataset.k||0);const alt=["/im?u="+encodeURIComponent(o)+(/imgur\.com/i.test(o)?"&r=2":""),o,"https://images.weserv.nl/?url="+encodeURIComponent(o)+"&w=200"].filter(u=>o&&u!==i.getAttribute("src"));if(k<alt.length){i.dataset.k=k+1;i.src=alt[k];return}i.onerror=null;i.style.visibility="hidden"};
const SEC={shipped:"Shipped",events:"Events",photos:"Photos",notes:"Notes"};const astana=()=>new Date(Date.now()+5*3600e3);
const day=()=>D0||astana().toISOString().slice(0,10);const fmt=d=>new Date(d+"T12:00:00Z").toLocaleDateString("en-US",{timeZone:"UTC",weekday:"long",month:"long",day:"numeric",year:"numeric"});
let items=[],pages=[],pi=0,label="";
const tick=()=>{document.getElementById("ck").textContent=astana().toISOString().slice(11,16)+" Astana"};setInterval(tick,10000);tick();
async function load(){try{const d=day();let r=await (await fetch("/api/ns?d="+d)).json();let L=((r&&r.items)||[]).concat(((r&&r.members)||[]).map(x=>({...x,_m:1})));label=fmt(d);
 if(L.length<6&&!D0){const y=new Date(Date.parse(d+"T12:00:00Z")-864e5).toISOString().slice(0,10);try{const r2=await (await fetch("/api/ns?d="+y)).json();L=L.concat(((r2&&r2.items)||[]).map(x=>({...x,_y:1})),((r2&&r2.members)||[]).map(x=>({...x,_y:1,_m:1})))}catch(e){}}
 items=L;const P=[];let cur=[],h=0;for(const x of items){const w=(x.im&&x.im.length?330:290);if(cur.length&&(h+w>1330||cur.length>=4)){P.push(cur);cur=[];h=0}cur.push(x);h+=w}if(cur.length)P.push(cur);pages=P;if(pi>=pages.length)pi=0;draw()}catch(e){}}
function draw(){document.getElementById("dt").textContent=label;const L=document.getElementById("list");
 if(!pages.length){L.innerHTML='<p class="emp">Nothing yet today.<br>The board fills in as @ns recasts and members post.</p>';document.getElementById("dots").innerHTML="";return}
 const P=pages[pi]||[];L.innerHTML=P.map(x=>{const ph=x.im&&x.im[0];const nm=E((x.n||x.u||"").trim()||x.u);return '<div class="c'+(ph?" wi":"")+'">'+(ph?'<img class="ph" src="'+E(RS(ph,400))+'" data-o="'+E(ph)+'" onerror="SF(this)" alt="" referrerpolicy="no-referrer">':"")+'<div style="min-width:0"><p class="sec'+(x._m?" m":"")+'">'+(x._y?"Yesterday \u00b7 ":"")+(x._m?"From members":"Recast by @ns \u00b7 "+SEC[x.s])+'</p><div class="hd">'+(x.p?'<img src="'+E(RS(x.p,112))+'" data-o="'+E(x.p)+'" onerror="SF(this)" alt="" referrerpolicy="no-referrer">':"")+'<div class="who"><b><span class="nm">'+nm+'</span>'+(x.ns?FLAG:"")+'</b><span>@'+E(x.u)+'</span></div></div>'+(x.t?'<p class="tx" dir="auto">'+E(String(x.t).replace(/\\s*\\n\\s*/g,"\\n").trim())+'</p>':"")+'</div><div class="qr">'+qr(x.url)+'<span>Open on phone</span></div></div>'}).join("");
 document.getElementById("dots").innerHTML=pages.length>1?pages.map((_,i)=>'<i class="'+(i===pi?"on":"")+'"></i>').join(""):""}
setInterval(()=>{if(pages.length>1){pi=(pi+1)%pages.length;draw()}},ROT*1000);setInterval(load,5*60e3);load();`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NS Daily, screen</title><meta name="robots" content="noindex"><style>${css}</style></head><body>${body}<script>${script}</script></body></html>`;
}

// ---------- share image (1200x800, same fonts and renderer as Folio's cards) ----------
const clean = s => String(s || "").replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200D\uFE0F\u20E3]/gu, "").replace(/[^\u0000-\u052F\u1E00-\u1FFF\u2000-\u206F\u20AC]/g, "").replace(/\s+/g, " ").trim();
export function svgEdition(d, ed, mem) {
  const mi = ((mem && mem.items) || []).filter(x => !x.fx);
  const items = ((ed && ed.items) || []).concat(mi).filter(x => clean(x.t)).slice(0, 4);
  const n = (ed && ed.n) || 0, m = mi.length;
  const cnt = {}; for (const x of (ed && ed.items) || []) cnt[x.s] = (cnt[x.s] || 0) + 1;
  const secLine = SECS.filter(([k]) => cnt[k]).map(([k, l]) => l + " " + cnt[k]).concat(m ? ["From members " + m] : []).join("  \u00b7  ");
  const fit = (t, max) => { t = clean(t); return t.length > max ? t.slice(0, max - 1).replace(/[\s,;:.]+\S*$/, "") + "\u2026" : t; };
  const rows = items.map((x, i) => { const y = 400 + i * 78; return `<text x="60" y="${y}" font-family="Noto Sans" font-weight="700" font-size="24" fill="#A8341C">@${esc(fit(x.u, 24))}</text><text x="60" y="${y + 34}" font-family="Noto Serif" font-weight="700" font-size="28" fill="#1B1A17">${esc(fit(x.t, 68))}</text>`; }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800"><rect width="1200" height="800" fill="#F4EFE6"/>
<text x="600" y="74" text-anchor="middle" font-family="Noto Sans" font-size="20" letter-spacing="4" fill="#6E675C">NETWORK SCHOOL \u00b7 ASTANA</text>
<text x="600" y="176" text-anchor="middle" font-family="Noto Serif" font-weight="700" font-size="104" fill="#1B1A17">NS Daily</text>
<rect x="60" y="206" width="1080" height="2" fill="#1B1A17"/><rect x="60" y="212" width="1080" height="2" fill="#1B1A17"/>
<text x="60" y="256" font-family="Noto Sans" font-weight="700" font-size="26" fill="#1B1A17">${esc(fmtDay(d))}</text>
<text x="1140" y="256" text-anchor="end" font-family="Noto Sans" font-size="26" fill="#6E675C">${n} picked by @ns \u00b7 ${m} from members</text>
${secLine ? `<text x="60" y="318" font-family="Noto Sans" font-weight="700" font-size="20" letter-spacing="3" fill="#6E675C">${esc(secLine.toUpperCase())}</text>` : ""}
<rect x="60" y="342" width="1080" height="1.5" fill="#E2D9C9"/>${rows || `<text x="60" y="440" font-family="Noto Serif" font-size="34" fill="#6E675C">The edition fills in through the day.</text>`}
<rect x="60" y="730" width="1080" height="1.5" fill="#E2D9C9"/><text x="60" y="768" font-family="Noto Sans" font-size="20" fill="#6E675C">What Network School shared on Farcaster</text></svg>`;
}
async function ogImage(env, d, deps, ctx, req) {
  const ck = new Request(new URL(req.url).origin + "/ns/" + d + ".png");
  try { const hit = await caches.default.match(ck); if (hit) return hit; } catch (e) {}
  const pk = "png:" + d, pm = memoGet(pk); if (pm) return new Response(pm.b, { headers: { "content-type": "image/png", "cache-control": "public, max-age=" + pm.a } });
  const ed = await get(env.DB, "ed:" + d); const mem = await memberItems(env.DB, d, ed).catch(() => null);
  await cardInit(deps.wasm); const fonts = await deps.fonts();
  const png = new Resvg(svgEdition(d, ed, mem), { fitTo: { mode: "width", value: 1200 }, font: { fontBuffers: fonts, loadSystemFonts: false, defaultFontFamily: "Noto Sans", serifFamily: "Noto Serif" } }).render().asPng();
  memoPut(pk, { b: png, a: ed && ed.final ? 86400 : 900 }, ed && ed.final ? 6 * 3600e3 : 600e3);
  const res = new Response(png, { headers: { "content-type": "image/png", "cache-control": "public, max-age=" + (ed && ed.final ? 86400 : 900) } });
  try { ctx && ctx.waitUntil && ctx.waitUntil(caches.default.put(ck, res.clone())); } catch (e) {}
  return res;
}

// ---------- per-isolate memo (Cache API is a no-op on workers.dev) ----------
const MEMO = new Map();
const memoGet = k => { const e = MEMO.get(k); if (!e) return null; if (e.x < Date.now()) { MEMO.delete(k); return null; } return e.v; };
const memoPut = (k, v, ttl) => { if (MEMO.size > 60) MEMO.delete(MEMO.keys().next().value); MEMO.set(k, { v, x: Date.now() + ttl }); };

// ---------- router ----------
export async function handleNS(req, env, url, ctx, deps) {
  const p = url.pathname, o = url.origin;
  if (!(p === "/api/ns" || p === "/ns" || p.startsWith("/ns/"))) return null;
  if (!env.DB) return J({ error: "unavailable" }, 503);
  const nf = () => new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
  const today = dayOf(Date.now());
  const html = (s, age) => new Response(s, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=" + (age || 60) } });
  if (p === "/api/ns") {
    if (url.searchParams.get("brief")) { // Today card: today's edition, or yesterday's while today is still empty
      let ed = await edition(env, today, ctx); let d = today; let mem = await memberItems(env.DB, today, ed).catch(() => null);
      const tot = (e, m) => ((e && e.n) || 0) + ((m && m.items.length) || 0);
      if (!tot(ed, mem)) { const y = dayOf(Date.now() - DAY); const e2 = await get(env.DB, "ed:" + y); const m2 = await memberItems(env.DB, y, e2).catch(() => null); if (tot(e2, m2)) { ed = e2; mem = m2; d = y; } }
      return J({ d, n: tot(ed, mem), p: (ed && ed.n) || 0, m: (mem && mem.items.length) || 0, today: d === today ? 1 : 0, label: fmtDay(d, { weekday: "short", month: "short", day: "numeric" }) }, 200, { "cache-control": "public, max-age=120" });
    }
    const d = url.searchParams.get("d") || today; if (!DRE.test(d)) return J({ error: "bad" }, 400);
    const ak = "api:" + d; const ah = memoGet(ak); if (ah) return J(ah.v, 200, { "cache-control": "public, max-age=" + (ah.f ? 3600 : 60) });
    const ed = await edition(env, d, ctx); const mem = await memberItems(env.DB, d, ed).catch(() => null);
    const v = pub(ed, mem) || { d, n: 0, m: 0, items: [], members: [], live: d === today ? 1 : 0 }; const f = !!(ed && ed.final);
    memoPut(ak, { v, f }, f ? 600e3 : 30e3);
    return J(v, 200, { "cache-control": "public, max-age=" + (f ? 3600 : 60) });
  }
  if (p === "/ns" || p === "/ns/" || p === "/ns/" + today || p === "/ns/" + today + "/") {
    const mk = "ns:" + today; const hit = memoGet(mk); if (hit) return html(hit, 60);
    const ed = await edition(env, today, ctx); let mem = await memberItems(env.DB, today, ed).catch(() => null);
    let ed2 = ed;
    const n0 = ((ed && ed.items) || []).length + ((mem && mem.items) || []).length;
    const opP = ed && (ed.items || []).some(x => x.own) ? Promise.resolve(null) : ownLatest(env.DB, today);
    let famX = [];
    {
      // the two previous editions: carried whole early in the Astana day, and always for their family posts (fetched in parallel)
      const seen = new Set(((ed && ed.items) || []).concat((mem && mem.items) || []).map(x => x.h));
      const days = await Promise.all([1, 2].map(async back => { const yd = dayOf(Date.now() - back * DAY); const ye = await edition(env, yd, ctx).catch(() => null); const ym = ye ? await memberItems(env.DB, yd, ye).catch(() => null) : null; return { back, ye, ym }; }));
      let ci = [], cm = [];
      for (const { back, ye, ym } of days) {
        const tag = a => (a || []).filter(x => !seen.has(x.h) && (seen.add(x.h), true)).map(x => ({ ...x, yd: back }));
        ci = ci.concat(tag(ye && ye.items)); cm = cm.concat(tag(ym && ym.items));
      }
      if (n0 < 25) {
        ed2 = { ...(ed || {}), items: ((ed && ed.items) || []).concat(ci), carry: 1 };
        mem = { ...(mem || {}), items: ((mem && mem.items) || []).concat(cm) };
      } else famX = ci.concat(cm).filter(x => famHit(x.t || ""));
    }
    const op = ed2 && (ed2.items || []).some(x => x.own) ? null : await opP;
    const out = editionPage(o, today, ed2, mem, op, famX); memoPut(mk, out, 45e3);
    return html(out, 60);
  }
  if (p === "/ns/archive") return html(archivePage(o, (await get(env.DB, "idx")) || {}), 120);
  if (p === "/ns/screen") { const d = url.searchParams.get("d"); return html(screenPage(o, d && DRE.test(d) ? d : ""), 300); }
  let m = p.match(/^\/ns\/(\d{4}-\d{2}-\d{2})\.png$/);
  if (m) { if (m[1] > today) return nf(); try { return await ogImage(env, m[1], deps, ctx, req); } catch (e) { return Response.redirect(o + "/img/embed.png", 302); } }
  m = p.match(/^\/ns\/(\d{4}-\d{2}-\d{2})\/?$/);
  if (m) { const d = m[1]; if (d > today || isNaN(Date.parse(d))) return nf(); const ed = await edition(env, d, ctx); if (!ed && d < dayOf(Date.now() - KEEP_DAYS * DAY)) return nf(); const mem = await memberItems(env.DB, d, ed).catch(() => null); const op = ed && (ed.items || []).some(x => x.own) ? null : await ownLatest(env.DB, d); return html(editionPage(o, d, ed, mem, op), ed && ed.final ? 3600 : 60); }
  return nf();
}
