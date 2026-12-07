// folio-jobs: crawls vetted web3 companies' own public job boards (Greenhouse, Lever, Ashby, Recruitee,
// Workable, Breezy, BambooHR, Teamtailor, Personio, Phenom careers sites, JOIN)
// plus trusted Farcaster hiring casts, and serves a small JSON API for Folio's Jobs view.
// Isolated from Folio: its own worker, its own fj_* tables. A failure here never touches Folio.
// Free tier: each run crawls a small batch of companies (oldest first), so every invocation
// stays well under 50 subrequests and a few ms of CPU.
import CFG from "./companies.mjs";
import { DurableObject } from "cloudflare:workers";

const DAY = 864e5;
const FRESH = (CFG.fresh_days || 14) * DAY;
const BATCH_BYTES = 3.2e6;      // stop a batch once this much JSON was parsed
const BATCH_MAX = 9;            // and never more than this many companies per run
const RUN_EVERY = 25 * 60e3;    // request-triggered fallback: at most one run per 25 min
const FC_EVERY = 3 * 3600e3;    // Farcaster pass every 3 h
const STALE_DROP = 36 * 3600e3; // a board failing for 36 h: its jobs are dropped (unknown = not shown)
const SEEN_KEEP = 120 * DAY;    // remember a title for 120 days after it was last seen (repost check)
const FC = "https://api.farcaster.xyz";
const HUB = "https://haatz.quilibrium.com";
const FC_EPOCH = 1609459200000;
const UA = { "user-agent": "folio-jobs/1.0 (+https://folio.pedieth.workers.dev)", accept: "application/json" };
const CHANNELS = ["chain://eip155:8453/erc721:0x5fcd7a54fdf08c8dbcb969bc1f021ae87affafa8", "https://warpcast.com/~/channel/hiring"]; // /jobs, /hiring
const AI_DAY = 12;
const FC_QUERIES = ["we're hiring", "we are hiring", "is hiring", "job opening", "open roles", "hiring engineer"];

const J = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", ...h } });

// ---------- normalizing ----------
const GENERIC = /general application|general interest|don.?t see|talent (network|pool|community)|keep me in mind|open application|propose your|future builders|wildcard|join our (community|talent)|spontaneous|apply here|expression of interest|^talent application/i;
const SCAMMY = /earn\s*\$|\$\s?\d+[\d,]*\s*(\/|per|a)\s*(day|daily)|\bdaily pay\b|registration fee|application fee|pay(ment)? to (apply|join|start)|deposit required|no experience.{0,20}(earn|\$)|work from phone|crypto task/i;
const norm = s => String(s || "").toLowerCase().replace(/\(.*?\)/g, " ").replace(/[^a-z0-9]+/g, " ").trim();

function cat(title, dept) {
  const tt = title.toLowerCase(), t = tt + " " + String(dept || "").toLowerCase();
  if (/product marketing/.test(tt)) return "mkt";
  if (/product (manager|lead|owner|director|designer|design|management)|\bpm\b|head of product|head of [a-z ]*product|director of product|vp,? product|designer|\bux\b|\bui\b|user research/.test(tt)) return "prd";
  if (/engineer|developer|devops|\bsre\b|reliability|smart contract|solidity|\brust\b|data (scientist|analyst|engineer)|scientist|researcher|research engineer|architect|\bqa\b|machine learning|\bml\b|cryptograph|backend|frontend|full.?stack|\bios\b|android|\bbi analyst/.test(tt)) return "eng";
  if (/compliance|legal|counsel|paralegal|accountant|accounting|audit|\brisk\b|\baml\b|kyc|tax|treasury|finance|controller|payroll|people|talent acquisition|recruit|\bhr\b|human resources|office|executive assistant|surveillance|investigat|dispute/.test(tt)) return "ops";
  if (/marketing|marketer|growth|community|content|social media|brand|communications|\bpr\b|copywriter|editor|writer|events?\b|influencer|affiliate|creative|seo\b|campaign/.test(tt)) return "mkt";
  if (/sales|account (executive|manager)|business development|\bbd\b|partnership|customer success|client|relationship|institutional|trader|trading|investment|deal|solutions|capital|listings|ecosystem|markets/.test(tt)) return "biz";
  if (/engineering|security/.test(t)) return "eng";
  return "ops";
}

// ---------- pay (only when the board states it explicitly; never estimated) ----------
// unit: "y" yearly (no suffix), "m" monthly, "h" hourly. Returns "" when anything is unclear.
const SANE_Y = { USD: 1e4, EUR: 1e4, GBP: 1e4, CAD: 1e4, AUD: 1e4, SGD: 1e4, CHF: 1e4, NZD: 1e4, AED: 3e4, HKD: 5e4 };
function kfmt(v) {
  if (v >= 1e6) return (Math.round(v / 1e5) / 10).toString().replace(/\.0$/, "") + "M";
  if (v >= 1e3) return (Math.round(v / 100) / 10).toString().replace(/\.0$/, "") + "k";
  return String(Math.round(v * 100) / 100);
}
export function payStr(min, max, cur, unit) {
  min = Number(min); max = Number(max); cur = String(cur || "").toUpperCase().trim();
  if (!/^[A-Z]{3}$/.test(cur) || !(min > 0) || !(max > 0) || max < min || !"ymh".includes(unit || "x")) return "";
  if (unit === "y" && (min < (SANE_Y[cur] || 1e3) || (SANE_Y[cur] && max > 5e6))) return "";   // an "annual" figure this small is a data-entry slip: show nothing
  if (unit === "h" && SANE_Y[cur] && max > 2000) return "";
  if (max > min * 6) return "";                                                      // implausibly wide: not a real range
  const f = unit === "h" ? v => String(Math.round(v * 100) / 100) : kfmt;
  const a = f(min), b = f(max), sfx = unit === "h" ? "/hr" : unit === "m" ? "/mo" : "";
  const pre = cur === "USD" ? "$" : cur + " ";
  return pre + (a === b ? a : a + "-" + b) + sfx;
}
function ghPay(x) {
  const R = (x.pay_input_ranges || []).filter(r => r && r.currency_type && r.min_cents > 0 && r.max_cents > 0);
  if (!R.length) return "";
  const unitOf = t => /hour/i.test(t) ? "h" : /month/i.test(t) ? "m" : /annual|year|salary/i.test(t) ? "y" : "";
  const u = unitOf(R[0].title || ""), cur = R[0].currency_type;
  const S = R.filter(r => r.currency_type === cur && unitOf(r.title || "") === u);   // several location ranges: span them
  return payStr(Math.min(...S.map(r => r.min_cents)) / 100, Math.max(...S.map(r => r.max_cents)) / 100, cur, u);
}
function leverPay(x) {
  const r = x.salaryRange; if (!r) return "";
  const u = { "per-year-salary": "y", "per-month-salary": "m", "per-hour-wage": "h" }[r.interval] || "";
  return payStr(r.min, r.max, r.currency, u);
}
function ashbyPay(x) {
  const C = ((x.compensation || {}).summaryComponents || []).filter(k => k && k.compensationType === "Salary");
  if (C.length !== 1) return "";
  const k = C[0], u = { "1 YEAR": "y", "1 MONTH": "m", "1 HOUR": "h" }[k.interval] || "";
  return payStr(k.minValue, k.maxValue, k.currencyCode, u);
}

const ATS_HOST = /(^|\.)greenhouse\.io$|^jobs\.lever\.co$|^jobs\.ashbyhq\.com$|^[a-z0-9-]+\.recruitee\.com$|^apply\.workable\.com$|^[a-z0-9-]+\.breezy\.hr$|^[a-z0-9-]+\.bamboohr\.com$|^[a-z0-9-]+\.teamtailor\.com$|^[a-z0-9-]+\.jobs\.personio\.(com|de)$|^join\.com$/;
function urlOk(u, c) {
  try { const h = new URL(u).hostname.toLowerCase(); return ATS_HOST.test(h) || h === c.domain || h.endsWith("." + c.domain); } catch (e) { return false; }
}

function parseBoard(c, d) {
  const out = [];
  if (c.ats === "greenhouse") for (const x of (d.jobs || [])) {
    const loc = (x.location && x.location.name) || "";
    const p = Date.parse(x.first_published || "") || 0;
    out.push({ i: String(x.id), t: String(x.title || "").trim(), l: loc, r: /remote|anywhere/i.test(loc) ? 1 : 0, d: (x.departments && x.departments[0] && x.departments[0].name) || "", p, u: x.absolute_url, s: ghPay(x) });
  }
  if (c.ats === "lever") for (const x of (Array.isArray(d) ? d : [])) {
    const k = x.categories || {}, loc = k.location || (k.allLocations || []).join(", ") || "";
    out.push({ i: x.id, t: String(x.text || "").trim(), l: loc, r: x.workplaceType === "remote" || /remote/i.test(loc) ? 1 : 0, d: k.team || k.department || "", p: +x.createdAt || 0, u: x.hostedUrl, s: leverPay(x) });
  }
  if (c.ats === "ashby") for (const x of (d.jobs || [])) {
    if (x.isListed === false) continue;
    const loc = x.location || "";
    out.push({ i: x.id, t: String(x.title || "").trim(), l: loc, r: x.isRemote || x.workplaceType === "Remote" || /remote/i.test(loc) ? 1 : 0, d: x.department || x.team || "", p: Date.parse(x.publishedAt || "") || 0, u: x.jobUrl || x.applyUrl, s: ashbyPay(x) });
  }
  return out;
}

export function boardUrl(c) {
  if (c.feed) return c.feed;
  if (c.ats === "greenhouse") return `https://boards-api.greenhouse.io/v1/boards/${c.slug}/jobs?pay_transparency=true`;
  if (c.ats === "lever") return `https://api.lever.co/v0/postings/${c.slug}?mode=json`;
  if (c.ats === "recruitee") return `https://${c.slug}.recruitee.com/api/offers/`;
  if (c.ats === "workable") return `https://apply.workable.com/api/v1/widget/accounts/${c.slug}`;
  if (c.ats === "breezy") return `https://${c.slug}.breezy.hr/json`;
  if (c.ats === "bamboohr") return `https://${c.slug}.bamboohr.com/careers/list`;
  if (c.ats === "teamtailor") return `https://${c.slug}.teamtailor.com/jobs.rss`;
  if (c.ats === "personio") return `https://${c.slug}.jobs.personio.com/xml`;
  if (c.ats === "join") return `https://join.com/companies/${c.slug}`;
  return `https://api.ashbyhq.com/posting-api/job-board/${c.slug}?includeCompensation=true`;
}

// ---------- more boards (dated public feeds only; a role with no posting date is skipped) ----------
// Location strings are written so Folio's "Outside US" filter reads them right: US places become
// "<city/state Folio knows>, United States" (or just "United States"), other places "City, Country".
const US_TOKEN = /^(new york( city)?|nyc|ny|san francisco|san jose|chicago|miami|scottsdale|washington d\.?c\.?|california|arizona|illinois|fl|ca|il)$/i;
const IS_US = /^(united states( of america)?|usa|us|u\.s\.?a?\.?)$/i;
const clean = s => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
function placeStr(city, state, country) {
  city = clean(city); state = clean(state); country = clean(country);
  if (IS_US.test(country)) return [city, state].filter(x => x && US_TOKEN.test(x)).concat("United States").filter((x, i, a) => a.indexOf(x) === i).join(", ");
  return [city, country && country.toLowerCase() !== city.toLowerCase() ? country : ""].filter(Boolean).join(", ");
}
// one string from several places: the first US place, then up to 3 places outside the US
function locStr(places, remote) {
  const P = [...new Set(places.map(clean).filter(Boolean))];
  const us = P.filter(x => /(^|, )United States$/.test(x)), other = P.filter(x => !/(^|, )United States$/.test(x));
  const L = (us.length ? [us[0]] : []).concat(other.slice(0, 3));
  if (!L.length) return remote ? "Remote" : "";
  return (remote ? "Remote, " : "") + L.join("; ");
}
// a "City, State, Country" string as many boards print it
function splitPlace(s) {
  const a = clean(s).split(",").map(x => x.trim()).filter(Boolean);
  if (a.length >= 3) return placeStr(a[0], a[1], a[a.length - 1]);
  if (a.length === 2) return IS_US.test(a[1]) ? placeStr(a[0], "", a[1]) : (/^[A-Z]{2}$/.test(a[1]) && a[0] ? placeStr(a[0], a[1], "United States") : a.join(", "));
  return IS_US.test(a[0] || "") ? "United States" : (a[0] || "");
}
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const unXml = s => clean(String(s || "").replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : +e.slice(1)) : (ENT[e.toLowerCase()] ?? m)));
const tag = (s, t) => { const m = s.match(new RegExp("<" + t + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + t + ">")); return m ? unXml(m[1]) : ""; };
const tags = (s, t) => [...s.matchAll(new RegExp("<" + t + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + t + ">", "g"))].map(m => m[1]);
const isoP = s => { if (!s) return 0; const v = Date.parse(String(s).trim().replace(/ UTC$/, "Z").replace(/^(\d{4}-\d\d-\d\d) (\d)/, "$1T$2").replace(/([+-]\d\d)(\d\d)$/, "$1:$2")); return v > 0 ? v : 0; };
function recruiteePay(x) {
  const s = x.salary || {}; const per = String(s.period || "");
  const u = /year|annual/i.test(per) ? "y" : /month/i.test(per) ? "m" : /hour/i.test(per) ? "h" : "";
  return payStr(s.min, s.max, s.currency, u);
}
const slugify = s => clean(s).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

// text -> raw jobs, for every board that answers with one document
export function parseText(c, txt) {
  const ex = c.exclude ? new RegExp(c.exclude, "i") : null;
  let out = parseText0(c, txt);
  if (ex) out = out.filter(j => !ex.test(j.t));
  return ["greenhouse", "lever", "ashby"].includes(c.ats) ? out : mergeCities(out);
}
// Some boards post one role once per city within minutes (Tether, Bitfinex, Crystal). Same title posted
// within 3 days = one role: the earliest posting (its id, link and date) with all the places.
export function mergeCities(out) {
  const by = new Map(), res = [];
  const idx = new Map(out.map((j, n) => [j, n]));
  for (const j of [...out].sort((a, b) => (a.p || 9e15) - (b.p || 9e15))) {
    const k = norm(j.t), g = by.get(k);
    if (g && j.p && g.p && j.p - g.p <= 3 * DAY) { g.L.push(j.l); g.r = g.r || j.r; g.x.push(j.i); continue; }   // x: the merged postings' ids (still live, for the Closed check)
    const o = { ...j, L: [j.l], n: idx.get(j), x: [] }; by.set(k, o); res.push(o);
  }
  return res.sort((a, b) => a.n - b.n).map(o => {
    const { L, n, ...j } = o;
    if (L.length > 1) { const rem = L.some(x => /^Remote(, |$)/.test(x)); j.l = locStr(L.flatMap(x => x.replace(/^Remote(, |$)/, "").split("; ")), rem); }
    return j;
  });
}
function parseText0(c, txt) {
  const out = [];
  if (["greenhouse", "lever", "ashby"].includes(c.ats)) return parseBoard(c, JSON.parse(txt));
  if (c.ats === "recruitee") for (const x of (JSON.parse(txt).offers || [])) {
    if (x.status && x.status !== "published") continue;
    const L = (x.locations || []).map(l => placeStr(l.city, l.state, l.country));
    if (!L.length) L.push(placeStr(x.city, x.state_name, x.country));
    out.push({ i: String(x.id), t: clean(x.title), l: locStr(L, !!x.remote), r: x.remote ? 1 : 0, d: x.department || "", p: isoP(x.published_at), u: x.careers_url, s: recruiteePay(x) });
  }
  if (c.ats === "workable") {
    const by = new Map();   // the widget lists a multi-city role once per city: one role, its places merged
    for (const x of (JSON.parse(txt).jobs || [])) {
      const L = (x.locations || []).filter(l => !l.hidden).map(l => placeStr(l.city, l.region, l.country));
      if (!L.length) L.push(placeStr(x.city, x.state, x.country));
      const k = String(x.shortcode), o = by.get(k);
      if (o) { o.L.push(...L); o.rem = o.rem || !!x.telecommuting; continue; }
      by.set(k, { x, L, rem: !!x.telecommuting });
    }
    for (const [k, { x, L, rem }] of by) out.push({ i: k, t: clean(x.title), l: locStr(L, rem), r: rem ? 1 : 0, d: x.department || "", p: isoP(x.published_on), u: x.url || x.shortlink, s: "" });
  }
  if (c.ats === "breezy") for (const x of (JSON.parse(txt) || [])) {
    const LL = x.locations && x.locations.length ? x.locations : [x.location || {}];
    const L = LL.map(l => { const co = (l.country && l.country.name) || ""; const nm = clean(l.name); return nm && nm !== co ? splitPlace(nm.includes(",") ? nm : nm + ", " + co) : placeStr(l.city, (l.state && l.state.name) || "", co); });
    const rem = LL.some(l => l.is_remote) || /remote/i.test(x.name || "");
    out.push({ i: String(x.id), t: clean(x.name), l: locStr(L, rem), r: rem ? 1 : 0, d: x.department || "", p: isoP(x.published_date), u: x.url, s: "" });
  }
  if (c.ats === "teamtailor") for (const it of tags(txt, "item")) {
    const link = tag(it, "link"), id = (link.match(/\/jobs\/(\d+)/) || [])[1];
    const L = tags(it, "tt:location").map(l => { const nm = tag(l, "tt:name"); return placeStr(tag(l, "tt:city") || (/remote/i.test(nm) ? "" : nm), "", tag(l, "tt:country")); });
    const rs = tag(it, "remoteStatus"), rem = /fully/i.test(rs);
    out.push({ i: id || "", t: tag(it, "title"), l: locStr(L, rem), r: rem ? 1 : 0, d: tag(it, "tt:department"), p: isoP(tag(it, "pubDate")), u: link, s: "" });
  }
  if (c.ats === "personio") for (const it of tags(txt, "position")) {
    const offices = [tag(it, "office")].concat(tags(tags(it, "additionalOffices")[0] || "", "office").map(unXml)).filter(Boolean);
    const rem = offices.some(o => /remote/i.test(o));
    const L = offices.map(o => { const m = o.match(/^(.*?)\s*\((.*?)\)$/); if (!m) return /^remote$/i.test(o) ? "" : splitPlace(o); return /remote/i.test(m[2]) ? placeStr("", "", m[1]) : placeStr(m[2], "", m[1]); });
    const id = tag(it, "id");
    out.push({ i: id, t: tag(it, "name"), l: locStr(L, rem), r: rem ? 1 : 0, d: tag(it, "department"), p: isoP(tag(it, "createdAt")), u: `https://${c.slug}.jobs.personio.com/job/${id}`, s: "" });
  }
  if (c.ats === "phenom") {
    const d = JSON.parse(txt), J = ((d.refineSearch || {}).data || {}).jobs;
    if (!Array.isArray(J)) throw new Error("phenom: no job list");
    for (const x of J) {
      const L = (x.multi_location && x.multi_location.length ? x.multi_location : [x.location]).map(splitPlace);
      const rem = /remote/i.test((x.location || "") + " " + (x.title || ""));
      out.push({ i: String(x.jobId || x.reqId || ""), t: clean(x.title), l: locStr(L, rem), r: rem ? 1 : 0, d: x.category || "", p: isoP(x.postedDate), u: `${c.site}/job/${encodeURIComponent(x.jobId)}/${slugify(x.title)}`, s: "" });
    }
  }
  if (c.ats === "join") {
    const m = txt.match(/<script type="application\/json" id="island-page-data">([\s\S]*?)<\/script>/);
    if (!m) throw new Error("join: no page data");
    const jobs = ((JSON.parse(m[1]).pageData || {}).jobs || {});
    if (!Array.isArray(jobs.items)) throw new Error("join: no job list");
    for (const x of jobs.items) {
      const city = x.city || {}, rem = /remote/i.test(String(x.workplaceType || "") + " " + String(x.remoteType || ""));
      out.push({ i: String(x.idParam || "").split("-")[0], t: clean(x.title), l: locStr([placeStr(city.cityName, "", city.countryName)], rem), r: rem ? 1 : 0, d: (x.category && x.category.name) || "", p: isoP(x.createdAt), u: `https://join.com/companies/${c.slug}/${x.idParam}`, s: "" });
    }
  }
  return out;
}
// JOIN pages hold 5 roles; how many pages there are
export function joinPages(txt) { const m = txt.match(/"pageCount":(\d+)/); return m ? Math.min(+m[1], 4) : 1; }

// BambooHR: the list has no date, so each role's own detail page gives datePosted (cached in fj_co.dc,
// fetched once per new id, at most DETAIL_MAX per run across boards).
export function bambooList(c, d) {
  return (d.result || []).map(x => ({ i: String(x.id), t: clean(x.jobOpeningName), lt: String(x.locationType || ""), loc: x.location || {}, al: x.atsLocation || {}, d: x.departmentLabel || "" }));
}
export function bambooDetail(d) {
  const j = (d.result || {}).jobOpening || {};
  if (j.jobOpeningStatus && j.jobOpeningStatus !== "Open") return { p: 0, closed: 1 };
  const L = j.location || {}, A = j.atsLocation || {};
  return { p: isoP(j.datePosted), l: placeStr(L.city || A.city, L.state || A.state, L.addressCountry || A.country), u: j.jobOpeningShareUrl || "" };
}
export function bambooJobs(c, list, dc) {
  return list.map(x => {
    const k = dc[x.i] || {}, rem = x.lt === "1";
    const place = k.l || placeStr(x.loc.city || x.al.city, x.loc.state || x.al.state, x.al.country);
    return { i: x.i, t: x.t, l: locStr([place], rem), r: rem ? 1 : 0, d: x.d, p: k.closed ? 0 : (k.p || 0), u: `https://${c.slug}.bamboohr.com/careers/${x.i}`, s: "" };
  });
}


// Decide what to show for one company. seen: { key: {i: id, f: first posted/seen, l: last seen} }
export function decide(c, raw, seen, now, boot) {
  const drop = { generic: 0, scam: 0, url: 0, old: 0, repost: 0, nodate: 0 };
  const jobs = [];
  const live = raw.filter(j => {
    if (!j.t || !j.i) return false;
    if (GENERIC.test(j.t)) { drop.generic++; return false; }
    if (SCAMMY.test(j.t)) { drop.scam++; return false; }
    if (!urlOk(j.u, c)) { drop.url++; return false; }
    return true;
  });
  const key = j => norm(j.t) + "|" + norm(j.l);
  // group same title + location: the earliest one is the canonical posting
  const groups = new Map();
  for (const j of live) { const k = key(j); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(j); }
  for (const [k, g] of groups) {
    g.sort((a, b) => (a.p || 9e15) - (b.p || 9e15));
    let rec = seen[k];
    if (!rec) rec = seen[k] = { i: g[0].i, f: g[0].p || (boot ? 0 : now) };
    rec.l = now;
    for (const j of g) {
      if (j.i !== rec.i) { drop.repost++; continue; }            // same title came back with a new id, or a duplicate of an older one
      const posted = j.p || rec.f;
      if (!posted) { drop.nodate++; continue; }
      if (now - posted > FRESH) { drop.old++; continue; }
      if (rec.f && posted - rec.f > DAY) { drop.repost++; continue; }  // id kept but date bumped after we first saw it
      const o = { i: j.i, t: j.t.slice(0, 140), l: String(j.l || "").slice(0, 80), r: j.r, c: cat(j.t, j.d), p: posted, u: j.u };
      if (j.s) o.s = String(j.s).slice(0, 24);
      jobs.push(o);
    }
  }
  for (const k of Object.keys(seen)) if (now - (seen[k].l || 0) > SEEN_KEEP) delete seen[k];
  jobs.sort((a, b) => b.p - a.p);
  return { jobs, drop, live: raw.length };
}

// ---------- storage (D1, fj_* tables only) ----------
let inited = false;
async function init(db) {
  if (inited) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS fj_co (id TEXT PRIMARY KEY, ok INTEGER, err INTEGER, msg TEXT, jobs TEXT, seen TEXT, live INTEGER, drop_ TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS fj_state (k TEXT PRIMARY KEY, v TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS fj_fc (h TEXT PRIMARY KEY, ts INTEGER, ok INTEGER, why TEXT, data TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS fj_fu (fid INTEGER PRIMARY KEY, at INTEGER, trust INTEGER, data TEXT)"),
  ]);
  try { await db.prepare("ALTER TABLE fj_co ADD COLUMN ids TEXT").run(); } catch (e) {}   // every id live on the board at the last good crawl (saved-job Closed check)
  try { await db.prepare("ALTER TABLE fj_co ADD COLUMN dc TEXT").run(); } catch (e) {}    // per-role details fetched once (BambooHR posting dates)
  inited = true;
}
const getS = async (db, k) => { const r = await db.prepare("SELECT v FROM fj_state WHERE k = ?").bind(k).first(); return r ? r.v : null; };
const putS = (db, k, v) => db.prepare("INSERT INTO fj_state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(k, String(v)).run();

const DETAIL_MAX = 20;           // BambooHR detail calls per run, all boards together (only for ids not cached yet)
const PAGE_HTML = { "user-agent": "Mozilla/5.0 (compatible; folio-jobs/1.0; +https://folio.pedieth.workers.dev)", accept: "text/html,application/xhtml+xml" };

async function getText(u, opt, sr) {
  sr.n++;
  const r = await fetch(u, { cf: { cacheTtl: 0 }, ...opt });
  if (!r.ok) throw new Error("http " + r.status);
  return r.text();
}
// One board -> { raw, bytes, dc }. raw holds every live role (dated or not); undated ones are skipped later.
async function fetchBoard(c, prevDc, sr) {
  if (c.ats === "bamboohr") {
    const txt = await getText(boardUrl(c), { headers: UA }, sr);
    const list = bambooList(c, JSON.parse(txt));
    const dc = {}, live = new Set(list.map(x => x.i));
    for (const k of Object.keys(prevDc || {})) if (live.has(k)) dc[k] = prevDc[k];
    for (const x of list) {
      if (dc[x.i] || sr.detail >= DETAIL_MAX) continue;
      sr.detail++;
      try { dc[x.i] = bambooDetail(JSON.parse(await getText(`https://${c.slug}.bamboohr.com/careers/${x.i}/detail`, { headers: UA }, sr))); } catch (e) {}
    }
    return { raw: bambooJobs(c, list, dc), bytes: txt.length, dc };
  }
  if (c.ats === "phenom") {
    const body = { lang: c.lang || "en_us", deviceType: "desktop", country: c.country || "us", pageName: "search-results", ddoKey: "refineSearch", sortBy: "Most recent", subsearch: "", from: 0, jobs: true, counts: true, all_fields: ["category", "country", "city"], size: 100, clearAll: false, jdsource: "facets", isSliderEnable: false, pageId: "page11", siteType: "external", keywords: "", global: true, selected_fields: {}, locationData: {} };
    const txt = await getText(boardUrl(c), { method: "POST", headers: { ...UA, "content-type": "application/json" }, body: JSON.stringify(body) }, sr);
    const raw = parseText(c, txt), tot = ((JSON.parse(txt).refineSearch) || {}).totalHits;
    if (tot > raw.length) throw new Error("phenom: list cut at " + raw.length + "/" + tot);   // never treat a partial list as the whole board
    return { raw, bytes: txt.length };
  }
  if (c.ats === "join") {
    const txt = await getText(boardUrl(c), { headers: PAGE_HTML }, sr);
    let raw = parseText(c, txt), bytes = txt.length;
    for (let pg = 2; pg <= joinPages(txt); pg++) { const t2 = await getText(boardUrl(c) + "?page=" + pg, { headers: PAGE_HTML }, sr); bytes += t2.length; raw = raw.concat(parseText(c, t2)); }
    return { raw, bytes };
  }
  const xml = ["teamtailor", "personio"].includes(c.ats);
  const txt = await getText(boardUrl(c), { headers: xml ? { ...UA, accept: "application/rss+xml, application/xml, text/xml" } : UA }, sr);
  return { raw: parseText(c, txt), bytes: txt.length };
}

export function datedOnly(raw, now) { return raw.filter(j => j.p > 0 && j.p < now + DAY); }

async function crawlCompanies(env, now, log) {
  const db = env.DB;
  const rows = (await db.prepare("SELECT id, ok, err FROM fj_co").all()).results || [];
  const st = new Map(rows.map(r => [r.id, r]));
  const due = CFG.companies.map(c => ({ c, t: Math.max((st.get(c.id) || {}).ok || 0, (st.get(c.id) || {}).err || 0) })).sort((a, b) => a.t - b.t);
  let bytes = 0, n = 0;
  const sr = { n: 0, detail: 0 };
  for (const { c } of due) {
    if (n >= BATCH_MAX || bytes >= BATCH_BYTES || sr.n >= 30) break;
    n++;
    const prev = await db.prepare("SELECT seen, dc FROM fj_co WHERE id = ?").bind(c.id).first();
    try {
      const got = await fetchBoard(c, prev && prev.dc ? JSON.parse(prev.dc) : {}, sr);
      bytes += got.bytes;
      const raw = got.raw.filter(j => j.i && j.t);
      const dated = datedOnly(raw, now);   // no real posting date from the board: skipped
      const boot = !prev || !prev.seen;
      const seen = boot ? {} : JSON.parse(prev.seen);
      const res = decide(c, dated, seen, now, boot);
      res.drop.nodate += raw.length - dated.length;
      const ids = [...new Set(raw.flatMap(j => [j.i].concat(j.x || [])).map(String).filter(Boolean))];
      await db.prepare("INSERT INTO fj_co (id, ok, err, msg, jobs, seen, live, drop_, ids, dc) VALUES (?, ?, 0, '', ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET ok = excluded.ok, err = 0, msg = '', jobs = excluded.jobs, seen = excluded.seen, live = excluded.live, drop_ = excluded.drop_, ids = excluded.ids, dc = excluded.dc")
        .bind(c.id, now, JSON.stringify(res.jobs), JSON.stringify(seen), ids.length, JSON.stringify(res.drop), JSON.stringify(ids), got.dc ? JSON.stringify(got.dc) : null).run();
      log.push(c.id + ":" + res.jobs.length + "/" + raw.length);
    } catch (e) {
      await db.prepare("INSERT INTO fj_co (id, ok, err, msg) VALUES (?, 0, ?, ?) ON CONFLICT(id) DO UPDATE SET err = excluded.err, msg = excluded.msg").bind(c.id, now, String(e.message || e).slice(0, 200)).run();
      log.push(c.id + ":ERR " + String(e.message || e).slice(0, 60));
    }
  }
  log.push("req " + sr.n + ", detail " + sr.detail);
}

// ---------- Farcaster hiring casts ----------
const HIRING = /\b(we('| a)?re hiring|is hiring|are hiring|now hiring|hiring (a|an|for|our|senior|junior|\w+ engineers?)|job opening|open roles?|open positions?|join our team|looking for (a|an) (senior |junior |lead |staff |full.?time |part.?time )?[a-z]+ ?(engineer|developer|designer|manager|lead|writer|marketer|researcher|intern|analyst|dev))\b/i;
const AD = /airdrop|presale|whitelist|\bmint\b|giveaway|100x|pump|dm me to earn|earn \$|per day|guaranteed/i;

async function fcJson(u, sr) { if (sr.n >= 44) throw new Error("cap"); sr.n++; const r = await fetch(u, { headers: UA }); if (!r.ok) throw new Error("fc " + r.status); return r.json(); }

async function userTrust(env, fid, sr, now) {
  const db = env.DB;
  const c = await db.prepare("SELECT at, trust, data FROM fj_fu WHERE fid = ?").bind(fid).first();
  if (c && now - c.at < 7 * DAY) return { trust: c.trust, u: JSON.parse(c.data) };
  const off = (CFG.official_fc || {})[String(fid)];
  const uj = await fcJson(`${FC}/v2/user?fid=${fid}`, sr);
  const usr = uj.result.user, ex = uj.result.extras || {};
  let ver = 0;
  try { const vj = await fcJson(`${FC}/fc/account-verifications?fid=${fid}&limit=5`, sr); ver = ((vj.result || {}).verifications || []).length; } catch (e) {}
  const spamOk = /^2\b/.test(String(ex.publicSpamLabel || ""));
  const fol = +usr.followerCount || 0;
  const trust = off ? 2 : (spamOk && fol >= 1000 && fid < 1000000 && ver >= 1 ? 1 : 0);
  const u = { fid, u: usr.username, n: usr.displayName || usr.username, p: (usr.pfp && usr.pfp.url) || "", fol, ver, spam: ex.publicSpamLabel || "", co: off || "" };
  await db.prepare("INSERT INTO fj_fu (fid, at, trust, data) VALUES (?, ?, ?, ?) ON CONFLICT(fid) DO UPDATE SET at = excluded.at, trust = excluded.trust, data = excluded.data").bind(fid, now, trust, JSON.stringify(u)).run();
  return { trust, u };
}

const SYS = `You check Farcaster casts for a job board. Decide if the cast is a REAL job post: it must name a concrete role, name the hiring company or project, and give a way to apply (a link, an email, "DM", or "reply"). Reject: airdrops, token or NFT promos, "DM me to earn", paid courses or bootcamps, people looking for work, vague "we are always hiring" posts without a role, jokes, news about hiring, and anything asking the applicant to pay. Answer with JSON only: {"job":true|false,"role":"short role title","company":"company or project name","remote":true|false,"why":"few words"}`;

async function classify(env, text, model) {
  const r = await env.AI.run(model || env.JOBS_MODEL || "@cf/mistralai/mistral-small-3.1-24b-instruct", { messages: [{ role: "system", content: SYS }, { role: "user", content: text.slice(0, 1200) }], max_tokens: 120, temperature: 0 });
  if (r && r.response && typeof r.response === "object") return r.response;
  const s = String((r && (r.response || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content))) || ""); const m = s.match(/\{[\s\S]*\}/);
  if (!m) return { job: false, why: "no json" };
  try { return JSON.parse(m[0]); } catch (e) { return { job: false, why: "bad json" }; }
}

async function crawlFarcaster(env, now, log) {
  const db = env.DB, sr = { n: 0 }, cand = new Map();
  for (const q of FC_QUERIES) {
    try { const d = await fcJson(`${FC}/v2/search-casts?q=${encodeURIComponent(q)}&limit=50`, sr);
      for (const c of (d.result && d.result.casts) || []) if (now - c.timestamp < FRESH) cand.set(c.hash, { h: c.hash, fid: c.author.fid, ts: c.timestamp, t: c.text || "" });
    } catch (e) { log.push("fcq " + q + " " + e.message); }
  }
  for (const ch of CHANNELS) {
    try { const d = await fcJson(`${HUB}/v1/castsByParent?url=${encodeURIComponent(ch)}&pageSize=100&reverse=true`, sr);
      for (const m of d.messages || []) { const x = m.data, ts = x.timestamp * 1000 + FC_EPOCH; if (now - ts < FRESH && x.castAddBody) cand.set(m.hash, { h: m.hash, fid: x.fid, ts, t: x.castAddBody.text || "", ch: 1 }); }
    } catch (e) { log.push("hub " + e.message); }
  }
  const list = [...cand.values()].filter(c => c.t.length >= 40 && HIRING.test(c.t) && !AD.test(c.t));
  if (!list.length) { log.push("fc: 0 candidates"); return; }
  const done = new Set();
  for (let i = 0; i < list.length; i += 50) {
    const part = list.slice(i, i + 50);
    const r = await db.prepare(`SELECT h FROM fj_fc WHERE h IN (${part.map(() => "?").join(",")})`).bind(...part.map(x => x.h)).all();
    for (const x of r.results || []) done.add(x.h);
  }
  const todo = list.filter(c => !done.has(c.h)).sort((a, b) => b.ts - a.ts);
  // Workers AI is shared with Folio, which budgets 9,500 of the account's free 10,000 neurons a day.
  // Jobs gets at most AI_DAY calls a day (~25 neurons each, so ~300), counted in fj_state.
  const day = new Date(now).toISOString().slice(0, 10), used0 = String((await getS(db, "ai_day")) || "");
  let usedToday = used0.startsWith(day + ":") ? +used0.split(":")[1] : 0;
  let ai = 0, kept = 0;
  for (const c of todo) {
    if (sr.n >= 40 || ai >= 6 || usedToday >= AI_DAY) break;
    let tr;
    try { tr = await userTrust(env, c.fid, sr, now); } catch (e) { break; }
    if (!tr.trust) { await db.prepare("INSERT OR REPLACE INTO fj_fc (h, ts, ok, why, data) VALUES (?, ?, 0, 'untrusted', '')").bind(c.h, c.ts).run(); continue; }
    let v; try { ai++; usedToday++; await putS(db, "ai_day", day + ":" + usedToday); v = await classify(env, c.t); } catch (e) { log.push("ai " + e.message); break; }
    const ok = !!(v && v.job === true && v.role && v.company && !AD.test(c.t)) ? 1 : 0;
    const data = ok ? JSON.stringify({ h: c.h, ts: c.ts, role: String(v.role).slice(0, 80), co: String(v.company).slice(0, 60), r: v.remote ? 1 : 0, u: tr.u.u, n: tr.u.n, p: tr.u.p, fid: c.fid, t: c.t.slice(0, 280) }) : "";
    await db.prepare("INSERT OR REPLACE INTO fj_fc (h, ts, ok, why, data) VALUES (?, ?, ?, ?, ?)").bind(c.h, c.ts, ok, String((v && v.why) || "").slice(0, 80), data).run();
    kept += ok;
  }
  await db.prepare("DELETE FROM fj_fc WHERE ts < ?").bind(now - 30 * DAY).run();
  log.push(`fc: ${list.length} cand, ${todo.length} new, ${ai} ai, ${kept} kept, ${sr.n} req`);
}

// ---------- aggregate ----------
async function buildAgg(env, now) {
  const db = env.DB, byId = new Map(CFG.companies.map(c => [c.id, c]));
  const rows = (await db.prepare("SELECT id, ok, err, jobs FROM fj_co").all()).results || [];
  const jobs = [], cos = [];
  let live = 0;
  for (const r of rows) {
    const c = byId.get(r.id); if (!c || !r.jobs) continue;
    if (!r.ok || now - r.ok > STALE_DROP) continue;   // board unreachable for too long: show nothing rather than maybe-closed jobs
    live++;
    const L = JSON.parse(r.jobs).filter(j => now - j.p <= FRESH);
    if (L.length) cos.push({ id: c.id, n: c.name, d: c.domain });
    for (const j of L) jobs.push({ ...j, co: c.id });
  }
  jobs.sort((a, b) => b.p - a.p);
  const fr = (await db.prepare("SELECT data FROM fj_fc WHERE ok = 1 AND ts > ? ORDER BY ts DESC LIMIT 20").bind(now - FRESH).all()).results || [];
  const fc = fr.map(r => { try { return JSON.parse(r.data); } catch (e) { return null; } }).filter(Boolean);
  return { v: 1, at: now, fresh_days: FRESH / DAY, boards: CFG.companies.length, boards_live: live, companies: cos, jobs, fc };
}

async function runOnce(env, why) {
  const db = env.DB; await init(db);
  const now = Date.now();
  const lock = +(await getS(db, "lock")) || 0;
  if (now - lock < 4 * 60e3) return { skipped: "locked" };
  await putS(db, "lock", now);
  const log = [why];
  try {
    const fcAt = +(await getS(db, "fc_at")) || 0;
    if (env.AI && now - fcAt > FC_EVERY) { await putS(db, "fc_at", now); await crawlFarcaster(env, now, log); }
    else await crawlCompanies(env, now, log);
    const agg = await buildAgg(env, now);
    await putS(db, "agg", JSON.stringify(agg));
    await putS(db, "run_at", now);
    await putS(db, "last_log", JSON.stringify(log).slice(0, 4000));
    return { ok: true, log, jobs: agg.jobs.length, fc: agg.fc.length };
  } catch (e) {
    log.push("ERR " + (e.stack || e.message || e));
    await putS(db, "last_log", JSON.stringify(log).slice(0, 4000)).catch(() => {});
    return { ok: false, log };
  } finally { await putS(db, "lock", 0).catch(() => {}); }
}

// ---------- API ----------
function filterAgg(agg, url) {
  const q = norm(url.searchParams.get("q") || ""), rem = url.searchParams.get("remote") === "1", c = url.searchParams.get("cat") || "";
  if (!q && !rem && !c) return agg;
  const names = new Map(agg.companies.map(x => [x.id, norm(x.n)]));
  const jobs = agg.jobs.filter(j => (!rem || j.r) && (!c || j.c === c) && (!q || (norm(j.t) + " " + names.get(j.co) + " " + norm(j.l)).includes(q)));
  return { ...agg, jobs };
}

// Timer: the account has no free cron slot left (5/5 used), so a Durable Object alarm wakes the
// crawler every 30 min. It re-arms itself; /api/jobs re-arms it if it ever stopped (self-heal).
const TICK = 30 * 60e3;
export class Ticker extends DurableObject {
  async alarm() {
    try { await runOnce(this.env, "alarm"); } finally { await this.ctx.storage.setAlarm(Date.now() + TICK); }
  }
  async fetch(req) {
    const a = await this.ctx.storage.getAlarm();
    if (!a || a < Date.now() - 5 * 60e3) await this.ctx.storage.setAlarm(Date.now() + 5000);
    return new Response(JSON.stringify({ alarm: a || null }), { headers: { "content-type": "application/json" } });
  }
}
const arm = env => env.TICK ? env.TICK.get(env.TICK.idFromName("main")).fetch("https://tick/arm") : null;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname;
    if (req.method === "OPTIONS") return new Response(null, { headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET", "access-control-allow-headers": "content-type" } });
    try {
      if (p === "/api/jobs") {
        const db = env.DB; await init(db);
        const raw = await getS(db, "agg"), runAt = +(await getS(db, "run_at")) || 0;
        if (Date.now() - runAt > RUN_EVERY) ctx.waitUntil((async () => { try { await arm(env); } catch (e) {} if (Date.now() - runAt > 2 * TICK) await runOnce(env, "request"); })().catch(() => {}));
        const agg = raw ? JSON.parse(raw) : { v: 1, at: 0, boards: CFG.companies.length, boards_live: 0, companies: [], jobs: [], fc: [] };
        return J(filterAgg(agg, url), 200, { "cache-control": "public, max-age=300" });
      }
      if (p === "/api/jobs/live") {
        // Saved-job check: k = "co:id" list. 1 = still on the company board, 0 = gone from it.
        // A board we could not read in the last 36 h (or not yet re-crawled) is left out: unknown, never "closed".
        const db = env.DB; await init(db);
        const ks = String(url.searchParams.get("k") || "").split(",").map(x => x.trim()).filter(x => /^[a-z0-9._-]{1,60}:[A-Za-z0-9._-]{1,80}$/.test(x)).slice(0, 100);
        const cos = [...new Set(ks.map(k => k.split(":")[0]))].filter(id => CFG.companies.some(c => c.id === id));
        const live = {}, now = Date.now();
        if (cos.length) {
          const rows = (await db.prepare(`SELECT id, ok, ids FROM fj_co WHERE id IN (${cos.map(() => "?").join(",")})`).bind(...cos).all()).results || [];
          const m = new Map(rows.filter(r => r.ids && r.ok && now - r.ok <= STALE_DROP).map(r => [r.id, new Set(JSON.parse(r.ids))]));
          for (const k of ks) { const i = k.indexOf(":"), set = m.get(k.slice(0, i)); if (set) live[k] = set.has(k.slice(i + 1)) ? 1 : 0; }
        }
        return J({ at: now, live }, 200, { "cache-control": "public, max-age=300" });
      }
      if (p === "/api/jobs/status") {
        const db = env.DB; await init(db);
        const rows = (await db.prepare("SELECT id, ok, err, msg, live, drop_, length(jobs) jl FROM fj_co").all()).results || [];
        const fcs = (await db.prepare("SELECT ok, why, count(*) n FROM fj_fc GROUP BY ok, why ORDER BY n DESC LIMIT 30").all()).results || [];
        const fus = (await db.prepare("SELECT trust, count(*) n FROM fj_fu GROUP BY trust").all()).results || [];
        return J({ fc: fcs, fc_users: fus, run_at: +(await getS(db, "run_at")) || 0, last_log: JSON.parse((await getS(db, "last_log")) || "[]"), boards: CFG.companies.length, rows: rows.map(r => ({ ...r, drop_: r.drop_ ? JSON.parse(r.drop_) : null })) }, 200, { "cache-control": "no-store" });
      }
      if (p === "/api/jobs/companies") return J(CFG.companies.map(c => ({ id: c.id, name: c.name, domain: c.domain, sector: c.sector, ats: c.ats, careers: c.careers })), 200, { "cache-control": "public, max-age=3600" });
      if (p === "/admin/run") {
        if (!env.ADMIN_KEY || url.searchParams.get("key") !== env.ADMIN_KEY) return J({ error: "forbidden" }, 403);
        if (url.searchParams.get("t")) { try { return J(await classify(env, url.searchParams.get("t"), url.searchParams.get("m"))); } catch (e) { return J({ error: String(e.message || e) }, 500); } }
        if (url.searchParams.get("arm") === "1") return J({ armed: await (await arm(env)).json() });
        if (url.searchParams.get("fc") === "1") { await init(env.DB); await putS(env.DB, "fc_at", 0); }
        if (url.searchParams.get("fc") === "0") { await init(env.DB); await putS(env.DB, "fc_at", Date.now()); }
        return J(await runOnce(env, "admin"), 200, { "cache-control": "no-store" });
      }
      const m = p.match(/^\/logo\/([a-z0-9.-]{3,60})$/);
      if (m) {
        const d = m[1]; if (!CFG.companies.some(c => c.domain === d)) return new Response("not found", { status: 404 });
        const cache = caches.default, key = new Request("https://folio-jobs.cache/logo/" + d);
        let r = await cache.match(key); if (r) return r;
        const up = await fetch(`https://www.google.com/s2/favicons?domain=${d}&sz=64`);
        if (!up.ok) return new Response("not found", { status: 404, headers: { "access-control-allow-origin": "*" } });
        r = new Response(await up.arrayBuffer(), { headers: { "content-type": up.headers.get("content-type") || "image/png", "cache-control": "public, max-age=604800", "access-control-allow-origin": "*" } });
        ctx.waitUntil(cache.put(key, r.clone())); return r;
      }
      if (p === "/") return J({ name: "folio-jobs", api: ["/api/jobs?q=&remote=1&cat=eng|prd|mkt|biz|ops", "/api/jobs/live?k=co:id,co:id", "/api/jobs/status", "/api/jobs/companies"] });
      return J({ error: "not found" }, 404);
    } catch (e) { return J({ error: "server error" }, 500); }
  },
  async scheduled(ev, env, ctx) { ctx.waitUntil(runOnce(env, "cron")); },
};
