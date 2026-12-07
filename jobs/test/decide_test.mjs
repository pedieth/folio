// Unit test for folio-jobs decide(): fresh window, reposts, generic/scam titles, foreign URLs.
import { readFileSync } from "fs";
const src = readFileSync(new URL("../index.mjs", import.meta.url), "utf8").replace(/^import .*$/mg, "").replace(/export class Ticker extends DurableObject[\s\S]*?\n}\n/, "").replace(/^export default \{[\s\S]*$/m, "").replace(/export function/g, "function");
const CFG = { fresh_days: 14, companies: [] };
const decide = new Function("CFG", src + "; return decide;")(CFG);
const DAY = 864e5, now = Date.parse("2026-12-07T12:00:00Z");
const c = { id: "x", domain: "example.com" };
const U = id => "https://jobs.ashbyhq.com/x/" + id;
let bad = 0; const ok = (b, m) => { console.log((b ? "PASS " : "FAIL ") + m); if (!b) bad++; };
// boot crawl
let seen = {};
let r = decide(c, [
  { i: "a", t: "Backend Engineer", l: "Remote", p: now - 2 * DAY, u: U("a") },
  { i: "b", t: "Designer", l: "NYC", p: now - 20 * DAY, u: U("b") },
  { i: "c", t: "General Application", l: "", p: now - 1 * DAY, u: U("c") },
  { i: "d", t: "Earn $300 daily from home", l: "", p: now - 1 * DAY, u: U("d") },
  { i: "e", t: "Growth Lead", l: "", p: now - 1 * DAY, u: "https://bit.ly/x" },
  { i: "f", t: "Analyst", l: "London", p: now - 30 * DAY, u: U("f") },
  { i: "g", t: "Analyst", l: "London", p: now - 1 * DAY, u: U("g") },
  { i: "h", t: "Careers page job", l: "", p: now - 3 * DAY, u: "https://careers.example.com/h" },
], seen, now, true);
const ids = r.jobs.map(j => j.i).sort().join(",");
ok(ids === "a,h", "boot: only fresh, non-generic, non-scam, own-domain/ATS, non-duplicate roles shown (" + ids + ")");
ok(r.drop.old === 2 && r.drop.generic === 1 && r.drop.scam === 1 && r.drop.url === 1 && r.drop.repost === 1, "boot: drop counts " + JSON.stringify(r.drop));
// next crawl: "a" closed and reposted with a new id; new role "n" appears
r = decide(c, [
  { i: "a2", t: "Backend Engineer", l: "Remote", p: now, u: U("a2") },
  { i: "n", t: "Protocol Researcher", l: "Remote", p: now - 3600e3, u: U("n") },
  { i: "h", t: "Careers page job", l: "", p: now - 3 * DAY, u: "https://careers.example.com/h" },
], seen, now + 3600e3, false);
ok(r.jobs.map(j => j.i).sort().join(",") === "h,n", "repost of a closed role (same title+place, new id) is hidden; new role shown; closed role gone");
// same id with bumped date (ghost refresh)
r = decide(c, [{ i: "h", t: "Careers page job", l: "", p: now + 5 * DAY, u: "https://careers.example.com/h" }], seen, now + 6 * DAY, false);
ok(r.jobs.length === 0 && r.drop.repost === 1, "same id with a bumped posted date is hidden");
// role ages out
r = decide(c, [{ i: "n", t: "Protocol Researcher", l: "Remote", p: now - 3600e3, u: U("n") }], seen, now + 15 * DAY, false);
ok(r.jobs.length === 0 && r.drop.old === 1, "role older than 14 days is hidden");
process.exit(bad ? 1 : 0);
