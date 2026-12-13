// 2026-12-13: Families "Recent family posts" showed posts that only mention family in passing (a startup diary that says
// "back to my children", "kids' clothes WhatsApp group", "one big family" about the community). famHit now needs family
// life to be the subject. Fails on the pre-change famHit (FOLIO_SRC=<old src>).
import test from "node:test"; import assert from "node:assert/strict"; import path from "node:path"; import { pathToFileURL, fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = process.env.FOLIO_SRC || path.join(HERE, "..", "src");
const { famHit } = await import(pathToFileURL(path.join(SRC, "ns.mjs")).href);

const SUZA5 = "Building in public @ns Day 5\nPresident of the Swiss Startup Association offers his wife as a beta tester. 🎉\nI can’t deny feeling the pressure now as I board the plane back to my children in Switzerland. \n@harshitb01 and I built till midnight. No regrets. We gave it all we got and we got where we needed to be, with leads on the waitlist - now this has to work remotely. I’ll be close to our customer base, Harshit close to the builders at ns.";
const SUZA4 = "Building in public at @ns : Day 4\n\nFirst person, first conversion. 🎉\nI posted one short line in a local second-hand kids' clothes WhatsApp group: \"Looking for beta testers for our startup idea: an AI assistant for mums in Switzerland.\" 22 minutes later: \"I'd be interested, where can I sign up?\"\nNo ads, no funnel. Just showing up where mums already are.";
const INFOFATHER = "It feels so good to be part of a community that feels like home. A place where you can be yourself, surrounded by people who make you feel welcome and understood. It truly feels like one big family. Thank you all for making it so special. ❤️";
const DYLAN = "Kazakhstan has one of the higher fertility rates among developed countries which means you see a lot of kids laughing and having fun";

const YES = [
  ["Dylan, fertility + kids", DYLAN],
  ["kids programme", "Our kids started the NS kids programme this week, they love the chess class"],
  ["moved with family", "Moved to Astana with my family and two toddlers"],
  ["school + child, late in post", "Long week of shipping the new dashboard, fixing auth bugs and onboarding three customers to the beta. Highlight though: our daughter's first day at the local school, and the child came home speaking Kazakh."],
  ["bring your family", "If you're thinking about NS but worried about the kids, bring your family. There's a playground, a kids programme and lots of parents around."],
  ["two weak terms", "My wife and our son just landed in Astana for the winter cohort!"],
];
const NO = [
  ["Su Day 5, travel mention", SUZA5],
  ["Su Day 4, kids' clothes + mums", SUZA4],
  ["infofather, one big family", INFOFATHER],
  ["ns family", "Great dinner with the NS family tonight, thanks everyone"],
  ["like a family", "This community is like a family to me. Grateful for every builder here in Astana, see you at demo day."],
  ["kids' toys product", "Shipped the checkout flow for our kids' toys marketplace today, conversions up 12% week over week."],
  ["passing mention late", "Spent the whole day refactoring the indexer, moving the queue to D1 and writing tests for the edge cases nobody thinks about until production breaks. Flying home to my family tomorrow."],
  ["no family words", "Network School demo day was incredible, so many great startups"],
];
test("families filter keeps posts about family life", () => { for (const [n, t] of YES) assert.equal(famHit(t), true, n); });
test("families filter drops passing mentions and community-as-family", () => { for (const [n, t] of NO) assert.equal(famHit(t), false, n); });
