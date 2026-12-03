// Hub fallback (2026-11-28, Farcaster Frontier): if api.farcaster.xyz stops answering, read the same data
// from a public protocol hub. Farcaster Articles live on the protocol as a chain of casts: the head cast
// (chain.index 0, chain.count N) then N-1 parts, each a reply by the author to the previous part, with
// chain.root = the head. Images in a part are [$n] placeholders for its embeds; mentions are byte offsets.
export const HUB = "https://haatz.quilibrium.com";
const FC_EPOCH = 1609459200000;
const UC = globalThis.__hubU || (globalThis.__hubU = new Map());
const IMG = u => /imagedelivery\.net|\.(png|jpe?g|gif|webp|avif)(\?|$)/i.test(u || "");

async function hj(path, sr) {
  if (sr) { if (sr.n >= sr.cap) throw new Error("subrequest cap"); sr.n++; }
  const r = await fetch(HUB + path, { headers: { accept: "application/json", "user-agent": "folio-reader/1.0" } });
  if (!r.ok) { const e = new Error("hub " + r.status + " " + path); if (r.status === 404 || r.status === 400) e.nf = 1; throw e; }
  return r.json();
}

export async function hubUser(fid, sr) {
  fid = +fid; if (UC.has(fid)) return UC.get(fid);
  const d = await hj("/v1/userDataByFid?fid=" + fid, sr);
  const u = { fid, username: "", displayName: "", pfp: { url: "" }, followerCount: 0, _eth: "" };
  for (const m of d.messages || []) {
    const b = m.data && m.data.userDataBody; if (!b) continue;
    if (b.type === "USER_DATA_TYPE_USERNAME") u.username = b.value;
    else if (b.type === "USER_DATA_TYPE_DISPLAY") u.displayName = b.value;
    else if (b.type === "USER_DATA_TYPE_PFP") u.pfp = { url: b.value };
    else if (b.type === "USER_DATA_PRIMARY_ADDRESS_ETHEREUM") u._eth = b.value;
  }
  if (!u.username) u.username = "!" + fid;
  if (!u.displayName) u.displayName = u.username;
  UC.set(fid, u); return u;
}

export async function hubEthAddrs(fid, sr) {
  const out = [];
  try { const u = await hubUser(fid, sr); if (/^0x[0-9a-fA-F]{40}$/.test(u._eth)) out.push(u._eth.toLowerCase()); } catch (e) {}
  try {
    const d = await hj("/v1/verificationsByFid?fid=" + (+fid), sr);
    for (const m of d.messages || []) { const b = m.data && m.data.verificationAddAddressBody; if (b && b.protocol === "PROTOCOL_ETHEREUM" && /^0x[0-9a-fA-F]{40}$/.test(b.address)) out.push(b.address.toLowerCase()); }
  } catch (e) {}
  return [...new Set(out)];
}

async function render(b, fid, sr) {
  let t = b.text || "";
  const ms = b.mentions || [], ps = b.mentionsPositions || [];
  if (ms.length && ms.length === ps.length) {
    const uniq = [...new Set(ms)].slice(0, 25), nm = {};
    await Promise.all(uniq.map(f => hubUser(f, sr).then(u => { nm[f] = u.username; }).catch(() => { nm[f] = "!" + f; })));
    const enc = new TextEncoder(); let by = enc.encode(t);
    for (let i = ms.length - 1; i >= 0; i--) {
      const p = ps[i]; if (!(p >= 0) || p > by.length) continue;
      const ins = enc.encode("@" + String(nm[ms[i]] || "!" + ms[i]).replace(/_/g, "\\_"));
      const nb = new Uint8Array(by.length + ins.length); nb.set(by.subarray(0, p)); nb.set(ins, p); nb.set(by.subarray(p), p + ins.length); by = nb;
    }
    t = new TextDecoder().decode(by);
  }
  const em = (b.embeds || []).map(e => e && e.url).filter(Boolean);
  return t.replace(/\[\$(\d+)\]/g, (m, n) => { const u = em[+n - 1]; return u ? (IMG(u) ? "![](" + u + ")" : u) : ""; });
}

export async function hubArticle(h, fid, sr) {
  if (!(fid > 0)) { const e = new Error("hub: no fid for " + h); e.nf = 1; throw e; }
  h = String(h).toLowerCase();
  const head = await hj("/v1/castById?fid=" + fid + "&hash=" + h, sr);
  const hb = head && head.data && head.data.castAddBody;
  if (!hb || !hb.chain || hb.chain.index !== 0) { const e = new Error("hub: not an article"); e.nf = 1; throw e; }
  const count = Math.min(+hb.chain.count || 1, 40);
  const ht = await render(hb, fid, sr);
  const nl = ht.indexOf("\n");
  const title = (nl < 0 ? ht : ht.slice(0, nl)).replace(/^#+\s*/, "").trim();
  const parts = [nl < 0 ? "" : ht.slice(nl + 1)];
  let prev = h;
  for (let i = 1; i < count; i++) {
    let next = null, tok = "";
    for (let pg = 0; pg < 3 && !next; pg++) {
      const d = await hj("/v1/castsByParent?fid=" + fid + "&hash=" + prev + "&pageSize=100" + (tok ? "&pageToken=" + encodeURIComponent(tok) : ""), sr);
      next = (d.messages || []).find(m => m.data && m.data.fid === fid && m.data.castAddBody && m.data.castAddBody.chain && m.data.castAddBody.chain.root && String(m.data.castAddBody.chain.root.hash).toLowerCase() === h);
      tok = d.nextPageToken || ""; if (!tok) break;
    }
    if (!next) break;
    parts.push(await render(next.data.castAddBody, fid, sr));
    prev = next.hash;
  }
  const body = parts.join("\n").trim();
  const cov = (hb.embeds || []).map(e => e && e.url).find(IMG);
  const author = await hubUser(fid, sr).catch(() => ({ fid, username: "!" + fid, displayName: "", pfp: { url: "" } }));
  return { result: {
    article: { title, body, previewText: body.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/[#*_>`]/g, "").replace(/\s+/g, " ").trim().slice(0, 220), cover: cov ? { url: cov } : null, publishedAt: new Date(head.data.timestamp * 1000 + FC_EPOCH).toISOString(), castHash: h, _hub: 1 },
    author: { fid: author.fid, username: author.username, displayName: author.displayName, pfp: author.pfp, followerCount: 0 }
  } };
}

function castOf(m, au) {
  const b = m.data.castAddBody, em = (b.embeds || []);
  const c = {
    hash: m.hash, timestamp: m.data.timestamp * 1000 + FC_EPOCH, text: b.text || "",
    author: { fid: au.fid, username: au.username, displayName: au.displayName, pfp: au.pfp, followerCount: 0 },
    embeds: { images: em.filter(e => e.url && IMG(e.url)).map(e => ({ url: e.url })), urls: em.filter(e => e.url && !IMG(e.url)).map(e => ({ openGraph: { url: e.url } })), casts: [] },
    _hub: 1
  };
  if (b.parentCastId && b.parentCastId.hash) c.parentHash = b.parentCastId.hash;
  if (b.chain) { c.chain = { index: b.chain.index, count: b.chain.count }; if (b.chain.index !== 0 && b.chain.root) c.threadHash = b.chain.root.hash; }
  return c;
}

export async function hubCasts(fid, limit, sr) {
  const d = await hj("/v1/castsByFid?fid=" + (+fid) + "&pageSize=" + Math.min(+limit || 50, 100) + "&reverse=true", sr);
  const au = await hubUser(fid, sr);
  return { result: { casts: (d.messages || []).filter(m => m.data && m.data.type === "MESSAGE_TYPE_CAST_ADD" && m.data.castAddBody).map(m => castOf(m, au)) } };
}

// Map an api.farcaster.xyz GET path to its hub equivalent; null when there is none.
export async function hubFor(path, sr, fidOf) {
  let m;
  if ((m = path.match(/^\/v2\/user-article\?castHash=(0x[0-9a-fA-F]+)/))) return hubArticle(m[1], fidOf(m[1].toLowerCase()), sr);
  if ((m = path.match(/^\/v2\/casts\?fid=(\d+)(?:&limit=(\d+))?/))) return hubCasts(+m[1], +(m[2] || 50), sr);
  if ((m = path.match(/^\/v2\/user\?fid=(\d+)/))) { const u = await hubUser(+m[1], sr); return { result: { user: { fid: u.fid, username: u.username, displayName: u.displayName, pfp: u.pfp, followerCount: 0 } } }; }
  return null;
}
