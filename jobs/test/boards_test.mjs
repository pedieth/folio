// Unit test for the extra board adapters (Recruitee, Workable, Breezy, BambooHR, Teamtailor, Personio,
// Phenom, JOIN): ids, titles, real posting dates, own-board links, locations Folio's Outside US filter reads right.
import { readFileSync } from "fs";
const src = readFileSync(new URL("../index.mjs", import.meta.url), "utf8").replace(/^import .*$/mg, "").replace(/export class Ticker extends DurableObject[\s\S]*?\n}\n/, "").replace(/^export default \{[\s\S]*$/m, "").replace(/export function/g, "function");
const F = new Function("CFG", src + "; return {parseText, mergeCities, bambooList, bambooDetail, bambooJobs, joinPages, decide, boardUrl, urlOk, datedOnly};")({ fresh_days: 14, companies: [] });
const X = f => readFileSync(new URL("./fixtures/" + f, import.meta.url), "utf8");
const C = JSON.parse(readFileSync(new URL("../companies.mjs", import.meta.url), "utf8").replace(/^\/\/.*\n/, "").replace(/^export default /, "").replace(/;\s*$/, "")).companies, by = id => C.find(c => c.id === id);
let bad = 0; const ok = (b, m) => { console.log((b ? "PASS " : "FAIL ") + m); if (!b) bad++; };
const D = s => Date.parse(s);
// Folio's Outside US test (copied from the client, p19 jobs_client.js) so locations are checked the way the app reads them
const US=/^(united states( \(us\))?|usa|us|u\.s\.?|america|new york( city)?|nyc|ny|san francisco|san jose|chicago|miami|scottsdale|washington d\.?c\.?|california|arizona|illinois|fl|ca|il|east coast( time zone)?|north america|remote|hybrid|remote roles|onsite|on-site|in office)$/; const GLOBAL=/^(remote|anywhere|global|worldwide|remote - global|fully remote)$/; function outUS(l){l=String(l||"").toLowerCase().replace(/\(([^)]*)\)/g,",$1,").trim();if(!l)return false;  const raw=l.replace(/[,;]/g," ").replace(/\s+/g," ").trim();if(GLOBAL.test(raw))return true;  const tk=l.split(/[;,/]| - | or |&|\band\b/).map(s=>s.replace(/\b(remote|hybrid|remote roles)\b/g,"").replace(/[-\s]+/g," ").trim()).filter(Boolean);  return tk.some(t=>!US.test(t))}
const all = (c, L) => L.every(j => j.i && j.t && F.urlOk(j.u, c));
const NOW = D("2026-12-07T19:00:00Z");

// every new company: an own-board feed url
for (const id of ["tether", "bitfinex", "hextrust", "zero-hash", "wirex", "cexio", "uphold", "mercuryo", "crystalintelligence", "bitrefill", "coinshares", "gnosis", "circle", "taurusgroup"]) {
  const c = by(id); ok(!!c && /^https:\/\//.test(F.boardUrl(c)), "feed url " + id + " -> " + (c && F.boardUrl(c)));
}
// Recruitee (Tether)
let c = by("tether"), L = F.parseText(c, X("recruitee.json"));
ok(L.length === 2, "recruitee: unpublished offer skipped (" + L.length + ")");
ok(L[0].i === "2859118" && L[0].p === D("2026-12-07T13:44:02Z") && L[0].r === 1, "recruitee: id, published_at (UTC), remote");
ok(L[0].u === "https://tether.recruitee.com/o/blockchain-defi-partnerships-manager-rwas-100-remote" && all(c, L), "recruitee: links to Tether's own board");
ok(L[0].l === "Remote, Tbilisi, Georgia" && outUS(L[0].l), "recruitee: location " + L[0].l + " counts as Outside US");
ok(L[1].s === "$90k-120k" && !L[0].s, "recruitee: pay only from the structured salary field");
// Workable (Hex Trust)
c = by("hextrust"); L = F.parseText(c, X("workable.json"));
ok(L.length === 3 && new Set(L.map(j => j.i)).size === 3, "workable: a role listed once per city becomes one role");
ok(L[0].l === "Hong Kong; Singapore" && outUS(L[0].l), "workable: places merged: " + L[0].l);
ok(L[1].p === D("2026-11-17") && L[1].r === 1 && L[1].u === "https://apply.workable.com/j/1A3C76B48C" && all(c, L), "workable: published_on date, telecommuting, own board link");
// Breezy (Zero Hash)
c = by("zero-hash"); L = F.parseText(c, X("breezy.json"));
ok(L.length === 5 && all(c, L) && L.every(j => j.p > 0), "breezy: 5 dated roles on zero-hash.breezy.hr");
ok(L[0].l === "Remote, United States" && !outUS(L[0].l), "breezy: US remote stays out of Outside US (" + L[0].l + ")");
ok(L[2].l === "Remote, Chicago, IL, United States" && !outUS(L[2].l), "breezy: Chicago, IL read as US (" + L[2].l + ")");
ok(L[3].l === "Remote, United Kingdom; Netherlands" && outUS(L[3].l), "breezy: EMEA role is Outside US (" + L[3].l + ")");
// Teamtailor RSS (Bitrefill)
c = by("bitrefill"); L = F.parseText(c, X("teamtailor.rss"));
ok(L.length === 8 && all(c, L), "teamtailor: all RSS items parsed, links on careers.bitrefill.com");
ok(L[0].i === "8833729" && L[0].t === "Senior Recruiter" && L[0].p === D("2026-12-02T19:20:55Z") && L[0].r === 1, "teamtailor: id from link, pubDate with offset, remoteStatus fully");
ok(L[0].l === "Remote, Stockholm, Sweden" && outUS(L[0].l), "teamtailor: location " + L[0].l);
let dec = F.decide(c, F.datedOnly(L, NOW), {}, NOW, true);
ok(dec.drop.generic === 1 && dec.jobs.every(j => NOW - j.p <= 14 * 864e5), "teamtailor: Open Application dropped, only 14-day roles kept (" + dec.jobs.length + ")");
// Personio XML (Gnosis): stray non-Gnosis post filtered
c = by("gnosis"); L = F.parseText(c, X("personio.xml"));
ok(L.length === 3 && !L.some(j => /hiir|kiez/i.test(j.t)), "personio: 'Kiez Scout bei hiir.world' filtered out");
ok(L[0].i === "2920480" && L[0].u === "https://gnosis.jobs.personio.com/job/2920480" && L[0].p > 0 && all(c, L), "personio: id, createdAt, own board link");
ok(L[0].r === 1 && outUS(L[0].l), "personio: remote from Europe is Outside US (" + L[0].l + ")");
// Phenom (Circle's own careers site)
c = by("circle"); L = F.parseText(c, X("phenom.json"));
ok(L.length === 5 && all(c, L), "phenom: roles link to careers.circle.com");
ok(L[0].i === "JR101236" && L[0].p === D("2026-12-04T00:00:00Z") && L[0].u === "https://careers.circle.com/us/en/job/JR101236/Director-Web-and-Digital-Experiences", "phenom: id, postedDate, job page url");
ok(L[0].l === "San Francisco, California, United States" && !outUS(L[0].l), "phenom: US multi-city role is US only (" + L[0].l + ")");
ok(outUS(L.find(j => j.i === "JR100370").l) && outUS(L.find(j => j.i === "JR101222").l), "phenom: Toronto / Bangalore roles count as Outside US");
let bad1 = false; try { F.parseText(c, '{"refineSearch":{}}'); } catch (e) { bad1 = true; }
ok(bad1, "phenom: a page without a job list is an error (board unknown, nothing marked closed)");
// JOIN (Taurus)
c = by("taurusgroup"); L = F.parseText(c, X("join.html"));
ok(L.length === 4 && all(c, L) && F.joinPages(X("join.html")) === 1, "join: 4 roles, one page, links on join.com/companies/taurusgroup");
ok(L[3].i === "16962790" && L[3].u === "https://join.com/companies/taurusgroup/16962790-senior-project-manager" && L[3].p > 0 && L[3].l === "Geneva, Switzerland", "join: id, createdAt, link, location");
let bad2 = false; try { F.parseText(c, "<html>blocked</html>"); } catch (e) { bad2 = true; }
ok(bad2, "join: page without data is an error, not an empty board");
// BambooHR (Wirex): list without dates + detail datePosted
c = by("wirex"); const list = F.bambooList(c, JSON.parse(X("bamboo_list.json")));
const det = F.bambooDetail(JSON.parse(X("bamboo_detail.json")));
ok(det.p === D("2026-09-21") && det.l === "Nicosia, Cyprus", "bamboohr: detail datePosted and country");
L = F.bambooJobs(c, list, { "187": det });
ok(L.length === 7 && all(c, L) && L[0].u === "https://wirex.bamboohr.com/careers/187", "bamboohr: list roles link to wirex.bamboohr.com");
const dd = F.datedOnly(L, NOW);
ok(dd.length === 1 && dd[0].i === "187", "bamboohr: roles without a fetched date are skipped (" + dd.length + " dated of " + L.length + ")");
ok(F.bambooDetail({ result: { jobOpening: { jobOpeningStatus: "Closed", datePosted: "2026-12-01" } } }).p === 0, "bamboohr: a closed detail gives no date");
// generic rule: no date = skip, future date = skip
ok(F.datedOnly([{ i: "a", t: "x", p: 0 }, { i: "b", t: "y", p: NOW + 3 * 864e5 }, { i: "c", t: "z", p: NOW - 864e5 }], NOW).map(j => j.i).join() === "c", "no date or a future date: skipped");
// one role posted once per city (Tether, Bitfinex) becomes one role: earliest id/link/date, all places
const H = 3600e3, M = F.mergeCities([
  { i: "3", t: "Analyst", l: "Remote, Madrid, Spain", r: 1, p: NOW - 2 * H, u: "u3" },
  { i: "1", t: "Analyst", l: "Remote, London, United Kingdom", r: 1, p: NOW - 3 * H, u: "u1" },
  { i: "2", t: "Analyst (Remote)", l: "Remote, United States", r: 1, p: NOW - 2.5 * H, u: "u2" },
  { i: "9", t: "Analyst", l: "Remote, Dubai, United Arab Emirates", r: 1, p: NOW - 10 * 864e5, u: "u9" },
  { i: "5", t: "Engineer", l: "Lisbon, Portugal", r: 0, p: NOW - H, u: "u5" },
]);
ok(M.length === 3 && M.find(j => j.i === "1").x.join() === "2,3", "merge: same title within 3 days merged, 10 days apart kept apart (" + M.map(j => j.i) + ")");
const m1 = M.find(j => j.i === "1");
ok(m1 && m1.u === "u1" && m1.p === NOW - 3 * H && m1.l === "Remote, United States; London, United Kingdom; Madrid, Spain" && outUS(m1.l), "merge: earliest posting kept with all places (" + (m1 && m1.l) + ")");
ok(M.find(j => j.i === "5").l === "Lisbon, Portugal" && M.findIndex(j => j.i === "5") === 2, "merge: other roles untouched, order kept");
process.exit(bad ? 1 : 0);
