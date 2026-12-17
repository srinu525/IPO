import express from "express";
import * as cheerio from "cheerio";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";

app.use(express.static(path.join(__dirname, "public"), { maxAge: "1h", etag: true }));

const cache = { data: null, ts: 0 };
const TTL = 60 * 1000;
const subscriptionCache = new Map();
const SUBSCRIPTION_TTL = 3 * 60 * 1000;

function clean(s) { return (s || "").replace(/\s+/g, " ").trim(); }
function num(s) {
  if (!s) return null;
  const m = String(s).replace(/,/g, "").match(/-?\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}
function parseMoneyCr(s) {
  const n = num(s);
  return n == null ? null : n;
}

function statusFromName(name) {
  const n = name;
  if (/\bU\b/.test(n) || /Upcoming/i.test(n)) return "upcoming";
  if (/\bO\b/.test(n) && !/Closed/i.test(n)) return "open";
  if (/\bCT\b/.test(n)) return "closing-today";
  if (/\bC\b/.test(n)) return "closed";
  if (/@/.test(n) || /Listed/i.test(n)) return "listed";
  return "unknown";
}

function normalizeName(raw) {
  const rawClean = clean(raw);
  let status = "unknown";
  if (/\[email\s*protected\]|@|Listed/i.test(rawClean)) status = "listed";
  else if (/\bIPO\s*U\b/i.test(rawClean) || /\sU$/.test(rawClean) || /SME\s*U\b/i.test(rawClean) || /\bInvIT\s*U\b/i.test(rawClean)) status = "upcoming";
  else if (/\bIPO\s*O\b/i.test(rawClean) || /\sO$/.test(rawClean) || /SME\s*O\b/i.test(rawClean) || /\bInvIT\s*O\b/i.test(rawClean)) status = "open";
  else if (/Closing Today|\bCT\b/i.test(rawClean)) status = "closing-today";
  else if (/\bIPO\s*C(Allotted)?\b/i.test(rawClean) || /\sC(Allotted)?$/i.test(rawClean) || /SME\s*C(Allotted)?\b/i.test(rawClean) || /InvIT\s*C(Allotted)?\b/i.test(rawClean) || /Allotted/i.test(rawClean)) status = "closed";
  else if (/\bIPO\s*L\b/i.test(rawClean) || /\sL$/.test(rawClean) || /SME\s*L\b/i.test(rawClean)) status = "listed";

  let display = rawClean
    .replace(/\s*\[email\s*protected\].*$/i, "")
    .replace(/\s+(BSE SME|NSE SME)\s*(U|O|C|CT|L|CAllotted)?\s*$/i, "")
    .replace(/\s+(InvIT)\s*(U|O|C|CT|L|CAllotted)?\s*$/i, " $1")
    .replace(/\s+IPO\s*(U|O|C|CT|L|CAllotted)?\s*$/i, "")
    .replace(/\s+(U|O|C|CT|L|CAllotted)\s*$/i, "")
    .replace(/\s*\[.*?\]\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const board = /BSE SME|NSE SME|SME/i.test(rawClean) ? "SME" : "Mainboard";
  return { display, status, board };
}

function parseGmpCell(s) {
  // examples: "?203 (-%)203 ? / 203 ?" or "?-- (0.00%)0 ? / 0 ?"
  const gmpMatch = s.match(/₹\s*([-\d,.]+|--)/);
  const pctMatch = s.match(/\(([-\d.,]+%|-% )\)/) || s.match(/\(([-\d.,%]+)\)/);
  const rangeMatch = s.match(/([-\d,.]+)\s*?\s*\/\s*([-\d,.]+)\s*?/);
  const gmp = gmpMatch && gmpMatch[1] !== "--" ? num(gmpMatch[1]) : null;
  const pct = pctMatch ? (pctMatch[1].includes("--") ? null : pctMatch[1].replace(/\s/g,"")) : null;
  return {
    gmp,
    gmpText: gmp == null ? "--" : `₹${gmp}`,
    pct,
    rangeLow: rangeMatch ? num(rangeMatch[1]) : null,
    rangeHigh: rangeMatch ? num(rangeMatch[2]) : null,
  };
}

function investorGainSubscriptionUrl(url) {
  const match = String(url || "").match(/^https?:\/\/(?:www\.)?investorgain\.com\/(?:gmp|ipo|subscription)\/([^/]+)\/(\d+)\/?$/i);
  if (!match) return null;
  const slug = match[1].replace(/-gmp$/i, "");
  return `https://www.investorgain.com/subscription/${slug}/${match[2]}/`;
}

async function fetchInvestorGain() {
  const r = await fetch("https://www.investorgain.com/report/ipo-gmp-live/331/", {
    headers: { "user-agent": UA, "accept": "text/html" }
  });
  if (!r.ok) throw new Error(`InvestorGain ${r.status}`);
  const html = await r.text();
  const $ = cheerio.load(html);
  const items = [];
  $("#reportTable tbody tr").each((_, tr) => {
    const tds = $(tr).find("td");
    if (tds.length < 10) return;
    const rawName = clean($(tds[0]).text());
    if (!rawName || rawName.toLowerCase() === "name") return;
    const href = $(tds[0]).find("a").attr("href");
    const meta = normalizeName(rawName);
    const g = parseGmpCell(clean($(tds[1]).text()));
    const fire = clean($(tds[2]).text());
    const sub = clean($(tds[3]).text());
    const price = clean($(tds[4]).text());
    const size = clean($(tds[5]).text());
    const lot = clean($(tds[6]).text());
    const board = /BSE SME|NSE SME/i.test(rawName) ? "SME" : "Mainboard";
    const pickDate = (v) => {
      const m = clean(v).match(/\d{1,2}-[A-Za-z]{3}(?:\s+\d{2}:\d{2})?/);
      return m ? m[0] : (clean(v).split(" ")[0] || null);
    };
    const pickDateOnly = (v) => {
      const m = clean(v).match(/\d{1,2}-[A-Za-z]{3}/);
      return m ? m[0] : null;
    };
    const open = pickDateOnly($(tds[7]).text());
    const close = pickDateOnly($(tds[8]).text());
    const boa = pickDateOnly($(tds[9]).text());
    const listingRaw = clean($(tds[10]).text());
    const listing = pickDateOnly(listingRaw) || (listingRaw && listingRaw !== "-" ? listingRaw : null);
    const updated = pickDate($(tds[11]).text());
    items.push({
      id: meta.display.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
      name: meta.display,
      board: meta.board,
      status: meta.status,
      gmp: g.gmp,
      gmpText: g.gmpText,
      gmpPct: g.pct,
      gmpRangeLow: g.rangeLow,
      gmpRangeHigh: g.rangeHigh,
      fire,
      subscription: sub && sub !== "-" ? sub : null,
      price: price && price !== "-" ? price : null,
      size: size && size !== "-" ? size : null,
      sizeCr: parseMoneyCr(size),
      lot: lot && lot !== "-" ? lot : null,
      open: open && open !== "-" ? open : null,
      close: close && close !== "-" ? close : null,
      boa: boa && boa !== "-" ? boa : null,
      listing: listing && listing !== "-" ? listing : null,
      updated: updated || null,
      source: "InvestorGain",
      url: href ? (href.startsWith("http") ? href : `https://www.investorgain.com${href}`) : null,
      subscriptionUrl: investorGainSubscriptionUrl(href ? (href.startsWith("http") ? href : `https://www.investorgain.com${href}`) : null),
    });
  });
  // dedupe by name keeping first (table appears twice in page)
  const seen = new Set();
  return items.filter(it => { const k = it.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}

function dateSortValue(value) {
  if (!value) return null;
  const text = clean(value);
  const iso = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return Date.UTC(+iso[1], +iso[2] - 1, +iso[3]);

  const months = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };
  const dayFirst = text.match(/^(\d{1,2})[-\s]([A-Za-z]{3,})(?:\s+(\d{4}))?/);
  const monthFirst = text.match(/^([A-Za-z]{3,})\s+(\d{1,2})(?:,?\s+(\d{4}))?/);
  const match = dayFirst || monthFirst;
  if (!match) return null;

  const monthText = dayFirst ? match[2] : match[1];
  const month = months[monthText.slice(0, 3).toLowerCase()];
  if (month == null) return null;
  const day = +(dayFirst ? match[1] : match[2]);
  let year = +(match[3] || match[4]) || new Date().getUTCFullYear();
  if (!(match[3] || match[4])) {
    const now = new Date();
    const candidate = Date.UTC(year, month, day);
    if (candidate > now.getTime()) year--;
  }
  return Date.UTC(year, month, day);
}

async function getData(force=false) {
  const now = Date.now();
  if (!force && cache.data && (now - cache.ts) < TTL) return { ...cache.data, cached: true };
  let items = [];
  const errors = [];
  try {
    items = await fetchInvestorGain();
  } catch (e) {
    errors.push(`InvestorGain: ${e.message}`);
  }
  // Keep active and upcoming IPOs first; put the latest closed and listed IPOs first within those groups.
  const order = { "open":0,"closing-today":1,"upcoming":2,"closed":3,"listed":4,"unknown":5 };
  items.sort((a,b) => {
    const statusDiff = (order[a.status] ?? 9) - (order[b.status] ?? 9);
    if (statusDiff) return statusDiff;

    if (a.status === "closed" || a.status === "listed") {
      const dateField = a.status === "closed" ? "close" : "listing";
      const aDate = dateSortValue(a[dateField]);
      const bDate = dateSortValue(b[dateField]);
      if (aDate == null && bDate != null) return 1;
      if (aDate != null && bDate == null) return -1;
      if (aDate != null && bDate != null && aDate !== bDate) return bDate - aDate;
      return (a.name || "").localeCompare(b.name || "");
    }

    return (a.close || "").localeCompare(b.close || "");
  });
  const data = {
    updatedAt: new Date().toISOString(),
    count: items.length,
    sources: { investorGain: items.length },
    errors,
    items
  };
  cache.data = data; cache.ts = now;
  return { ...data, cached: false };
}

app.get("/api/ipos", async (req, res) => {
  try {
    const force = req.query.refresh === "1";
    const data = await getData(force);
    res.set("Cache-Control", "public, max-age=30");
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function parseInvestorGainSubscription(html) {
  const $ = cheerio.load(html);
  const summary = {};
  const summaryKeys = {
    "price band": "priceBand",
    "live gmp": "liveGmp",
    "subscription": "subscription",
    "total issue size": "issueSize",
    "est. listing": "estimatedListing",
  };
  $(".ipo-stats-strip .ips-item").each((_, item) => {
    const label = clean($(item).find(".ips-label").text()).toLowerCase();
    const key = summaryKeys[label];
    if (key) summary[key] = clean($(item).find(".ips-val").text());
  });

  const categories = [];
  $("#subscription .bid-cat-card").each((_, card) => {
    const meta = $(card).find(".bid-cat-meta span").map((__, span) => clean($(span).text())).get();
    const sharePercentMatch = (meta[2] || "").match(/[\d.]+/);
    categories.push({
      label: clean($(card).find(".bid-cat-label").text()),
      subscription: clean($(card).find(".bid-cat-val").text()),
      allotmentChances: clean($(card).find(".bid-cat-chances").text()),
      shares: meta[0] || null,
      lots: meta[1] || null,
      shareOfTotal: meta[2] || null,
      sharePercent: sharePercentMatch ? Math.max(0, Math.min(100, Number(sharePercentMatch[0]))) : null,
      isTotal: $(card).hasClass("bid-cat-card--total"),
    });
  });

  const dayTable = $("#subscription .bid-table");
  const headers = dayTable.find("thead th").map((_, th) => clean($(th).text())).get();
  const daywise = dayTable.find("tbody tr").map((_, tr) => {
    const values = $(tr).find("td").map((__, td) => clean($(td).text())).get();
    return Object.fromEntries(headers.map((header, index) => [header, values[index] || "—"]));
  }).get();

  return {
    summary,
    categories,
    daywise,
    updated: clean($("#subscription .bid-summary-updated").text()) || null,
    source: "InvestorGain",
  };
}

function parseInvestorGainReservation(html) {
  const $ = cheerio.load(html);
  const bodyText = clean($("body").text());
  const lotMatch = bodyText.match(/Minimum bid:\s*([\d,]+)\s*shares/i);
  const lotSize = lotMatch ? num(lotMatch[1]) : null;
  let rows = $("#reservation tr");
  if (!rows.length) rows = $("tr");

  const reservation = {};
  rows.each((_, row) => {
    const cells = $(row).find("th, td").map((__, cell) => clean($(cell).text())).get();
    if (cells.length < 2) return;
    const label = (cells[0] || "").toLowerCase().replace(/^[^a-z0-9]+/i, "").replace(/\s+/g, " ").trim();
    const shares = num(cells[1]);
    if (shares == null) return;
    if (/^qib\s*\(ex\.?\s*anchor\)/i.test(label)) reservation.qib = shares;
    else if (/^qib\b/.test(label) && !reservation.qib) reservation.qibTotal = shares;
    else if (/^anchor investor\b/.test(label)) reservation.anchor = shares;
    else if (/^nii\s*\(hni\)/i.test(label)) reservation.nii = shares;
    else if (/^snii\b|^s-nii\b|small nii/i.test(label)) reservation.shni = shares;
    else if (/^bnii\b|^b-nii\b|big nii/i.test(label)) reservation.bhni = shares;
    else if (/^retail\b/i.test(label)) reservation.rii = shares;
    else if (/^employee\b/i.test(label)) reservation.emp = shares;
  });

  if (!reservation.qib && reservation.qibTotal && reservation.anchor) {
    reservation.qib = reservation.qibTotal - reservation.anchor;
  }
  if (!reservation.nii && reservation.shni && reservation.bhni) {
    reservation.nii = reservation.shni + reservation.bhni;
  }
  const total = (reservation.qib || 0) + (reservation.shni || 0) + (reservation.bhni || 0)
    + (reservation.rii || 0) + (reservation.emp || 0);
  if (!total) return null;

  return { ...reservation, total, lotSize };
}

function parseInvestorGainSubscriptionReport(html, slug, id, reservation) {
  const $ = cheerio.load(html);
  const expectedPath = `/subscription/${slug}/${id}`.toLowerCase();
  let matchedRow = null;
  $("#reportTable tbody tr").each((_, row) => {
    const matches = $(row).find('a[href*="/subscription/"]').toArray().some(link => {
      try {
        const pathname = new URL($(link).attr("href"), "https://www.investorgain.com")
          .pathname.replace(/\/+$/, "").toLowerCase();
        return pathname === expectedPath;
      } catch {
        return false;
      }
    });
    if (matches) {
      matchedRow = row;
      return false;
    }
  });
  if (!matchedRow) return null;

  const cells = {};
  $(matchedRow).find("td[data-label]").each((_, cell) => {
    cells[clean($(cell).attr("data-label")).toLowerCase()] = clean($(cell).text());
  });
  const readMultiple = (...labels) => {
    for (const label of labels) {
      const raw = cells[label.toLowerCase()];
      const match = raw && raw.match(/\d+(?:\.\d+)?/);
      if (match) return `${match[0]}x`;
    }
    return null;
  };
  const metaFor = (key) => {
    const shares = reservation?.[key];
    const total = reservation?.total;
    if (!shares || !total) return { shares: null, lots: null, shareOfTotal: null, sharePercent: null };
    const lotSize = reservation.lotSize;
    const lots = lotSize ? Math.round(shares / lotSize) : null;
    const percent = (shares / total) * 100;
    const format = value => new Intl.NumberFormat("en-IN").format(value);
    return {
      shares: `${format(shares)} shares`,
      lots: lots == null ? null : `${format(lots)} lots`,
      shareOfTotal: `${percent.toFixed(1)}% of total`,
      sharePercent: Math.max(0, Math.min(100, Number(percent.toFixed(1)))),
    };
  };
  const chanceFor = (key, multiple) => {
    if (!["shni", "bhni", "rii"].includes(key) || !multiple) return null;
    const value = Number(multiple.replace(/x$/i, ""));
    return Number.isFinite(value) && value > 0 ? `Allotment Chances: ~1 out of ${Math.round(value)}` : null;
  };
  const definitions = [
    { key: "qib", label: "QIB", report: ["qib"] },
    { key: "nii", label: "NII", report: ["nii"] },
    { key: "shni", label: "S-NII (<= ₹10L)", report: ["shni"] },
    { key: "bhni", label: "B-NII (> ₹10L)", report: ["bhni"] },
    { key: "rii", label: "RII", report: ["rii"] },
    { key: "emp", label: "EMP", report: ["emp"] },
    { key: "total", label: "Overall", report: ["total"], isTotal: true },
  ];
  const categories = definitions.flatMap(definition => {
    const subscription = readMultiple(...definition.report);
    const hasReservation = definition.key === "total"
      ? Boolean(reservation?.total)
      : Boolean(reservation?.[definition.key]);
    if (!subscription && !hasReservation) return [];
    return [{
      label: definition.label,
      subscription: subscription || "—",
      allotmentChances: chanceFor(definition.key, subscription),
      ...metaFor(definition.key),
      isTotal: Boolean(definition.isTotal),
    }];
  });
  if (!categories.length) return null;

  const totalText = cells.total || "";
  const updatedMatch = totalText.match(/\b\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3}\s+\d{1,2}:\d{2}\b/);
  return {
    categories,
    updated: updatedMatch ? updatedMatch[0] : null,
    notice: reservation
      ? "Share and lot availability comes from InvestorGain's reservation table; multiples come from its live report. A dash means a category multiple is not currently listed."
      : "InvestorGain's live report provides category multiples, but bid share and lot counts are unavailable.",
  };
}

app.get("/api/ipo-subscription/:slug/:id", async (req, res) => {
  const slug = String(req.params.slug || "");
  const id = String(req.params.id || "");
  if (!/^[a-z0-9-]+$/i.test(slug) || !/^\d+$/.test(id)) {
    return res.status(400).json({ error: "Invalid InvestorGain IPO identifier" });
  }

  const key = `${slug.toLowerCase()}/${id}`;
  const now = Date.now();
  const cached = subscriptionCache.get(key);
  if (cached && now - cached.ts < SUBSCRIPTION_TTL) {
    res.set("Cache-Control", "public, max-age=60");
    return res.json(cached.data);
  }

  try {
    const url = `https://www.investorgain.com/subscription/${slug}/${id}/`;
    const r = await fetch(url, {
      headers: {
        "user-agent": UA,
        "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "en-IN,en;q=0.9",
        "referer": "https://www.investorgain.com/",
      },
    });
    if (!r.ok) throw new Error(`InvestorGain ${r.status}`);
    const parsed = parseInvestorGainSubscription(await r.text());
    if (!parsed.categories.length) {
      try {
        const [reportResponse, ipoResponse] = await Promise.all([
          fetch("https://www.investorgain.com/report/ipo-subscription-live/333/", {
            headers: {
              "user-agent": UA,
              "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
              "accept-language": "en-IN,en;q=0.9",
              "referer": "https://www.investorgain.com/",
            },
          }),
          fetch(`https://www.investorgain.com/ipo/${slug}/${id}/`, {
            headers: {
              "user-agent": UA,
              "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
              "accept-language": "en-IN,en;q=0.9",
              "referer": "https://www.investorgain.com/",
            },
          }),
        ]);
        const reportHtml = reportResponse.ok ? await reportResponse.text() : "";
        const ipoHtml = ipoResponse.ok ? await ipoResponse.text() : "";
        const reservation = ipoHtml ? parseInvestorGainReservation(ipoHtml) : null;
        const fallback = reportHtml ? parseInvestorGainSubscriptionReport(reportHtml, slug, id, reservation) : null;
        if (fallback) {
          parsed.categories = fallback.categories;
          parsed.updated = parsed.updated || fallback.updated;
          parsed.notice = fallback.notice;
        }
      } catch {
        // Keep the primary IPO summary available if InvestorGain's report fallback is offline.
      }
      if (!parsed.categories.length) parsed.notice = "No live category subscription data is available from InvestorGain yet.";
    }
    const data = { ...parsed, updatedAt: new Date().toISOString() };
    subscriptionCache.set(key, { ts: now, data });
    if (subscriptionCache.size > 120) {
      const oldestKey = subscriptionCache.keys().next().value;
      if (oldestKey) subscriptionCache.delete(oldestKey);
    }
    res.set("Cache-Control", "public, max-age=60");
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: `Could not load InvestorGain subscription details: ${e.message}` });
  }
});

app.get("/api/health", (_, res) => res.json({ ok: true }));

// SPA fallback
app.get("/{*splat}", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => console.log(`IPO PWA running on http://localhost:${PORT}`));

