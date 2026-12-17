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
const gmpPageCache = new Map();
const GMP_PAGE_TTL = 3 * 60 * 1000;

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

function investorGainDate(value) {
  const text = clean(value);
  let year, month, day;
  let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (match) [, year, month, day] = match;
  if (!match) {
    match = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
    if (match) [, day, month, year] = match;
  }
  if (!match) {
    match = text.match(/^(\d{1,2})(?:st|nd|rd|th)?[-\s]+([A-Za-z]{3,})(?:,?\s+(\d{4}))?/i);
    if (match) {
      day = match[1];
      year = match[3] || new Date().getUTCFullYear();
      const months = { jan:1, feb:2, mar:3, apr:4, may:5, jun:6, jul:7, aug:8, sep:9, oct:10, nov:11, dec:12 };
      month = months[match[2].slice(0, 3).toLowerCase()];
    }
  }
  if (!year || !month || !day) return null;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function investorGainReportDate(value, status) {
  const date = investorGainDate(value);
  if (!date || status !== "upcoming" || !/^\d{1,2}[-\s][A-Za-z]{3,}$/.test(clean(value))) return date;
  const parsed = new Date(`${date}T00:00:00Z`);
  const now = new Date();
  const daysFromToday = (parsed.getTime() - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())) / 86400000;
  if (daysFromToday < -90) parsed.setUTCFullYear(parsed.getUTCFullYear() + 1);
  return parsed.toISOString().slice(0, 10);
}

function investorGainRoute(href) {
  const match = String(href || "").match(/^\/?(?:gmp|ipo|subscription)\/([^/]+)\/(\d+)\/?$/i);
  if (!match) return null;
  const slug = match[1].replace(/-gmp$/i, "");
  return { slug, recordId: match[2], key: `${slug.toLowerCase()}/${match[2]}` };
}

function investorGainStatus(cell, $) {
  const badges = cell.find(".badge").map((_, badge) => clean($(badge).text()).toUpperCase()).get();
  const code = badges.find(value => ["O", "CT", "C", "L", "LT", "U"].includes(value));
  if (code === "O") return "open";
  if (code === "CT") return "closing-today";
  if (code === "C") return "closed";
  if (code === "L" || code === "LT") return "listed";
  if (code === "U") return "upcoming";
  const text = clean(cell.text());
  if (cell.find(".__cf_email__").length || /@|listed/i.test(text)) return "listed";
  return "unknown";
}

async function fetchInvestorGainPage(url, timeoutMs = 20000) {
  const response = await fetch(url, {
    headers: {
      "user-agent": UA,
      "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "en-IN,en;q=0.9",
      "referer": "https://www.investorgain.com/",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`InvestorGain ${response.status}`);
  return response.text();
}

function dashboardItem(name, route, board, status = "unknown") {
  return {
    id: `${name}-${route.recordId}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
    name,
    board,
    status,
    gmp: null,
    gmpText: "--",
    gmpPct: null,
    gmpRangeLow: null,
    gmpRangeHigh: null,
    fire: null,
    subscription: null,
    price: null,
    priceBand: null,
    size: null,
    sizeCr: null,
    lot: null,
    open: null,
    close: null,
    boa: null,
    listing: null,
    updated: null,
    source: "InvestorGain",
    url: `https://www.investorgain.com/ipo/${route.slug}/${route.recordId}/`,
    subscriptionUrl: `https://www.investorgain.com/subscription/${route.slug}/${route.recordId}/`,
  };
}

function mergeInvestorGainDashboard(html, board, itemsByKey) {
  const $ = cheerio.load(html);
  $("table.v3-table").each((_, table) => {
    const headers = $(table).find("thead th").map((__, th) => clean($(th).text()).toLowerCase()).get();
    if (!headers.length) return;
    $(table).find("tbody tr").each((__, row) => {
      const cells = $(row).find("td");
      if (cells.length < 2) return;
      const companyCell = $(cells[0]);
      const name = clean(companyCell.find("a").first().text()) || clean(companyCell.text());
      const route = investorGainRoute(companyCell.find("a").first().attr("href"));
      if (!name || !route) return;
      const hasListingPrice = headers.includes("ltp");
      let item = itemsByKey.get(route.key);
      if (!item) {
        item = dashboardItem(name, route, board, hasListingPrice ? "listed" : "unknown");
        itemsByKey.set(route.key, item);
      }
      const textAt = label => {
        const index = headers.indexOf(label);
        return index >= 0 && cells[index] ? clean($(cells[index]).text()) : null;
      };
      const open = investorGainDate(textAt("open"));
      const close = investorGainDate(textAt("close"));
      if (open) item.open = open;
      if (close) item.close = close;
      if (headers.includes("open") && item.status === "unknown") item.status = "upcoming";

      const price = textAt("ipo price");
      if (price && num(price) > 0 && !item.price) item.price = price.includes("₹") ? price : `₹${price}`;
      const gmpText = textAt("gmp");
      if (gmpText) {
        const gmp = parseGmpCell(gmpText);
        item.gmp = gmp.gmp;
        item.gmpText = gmp.gmpText;
        item.gmpPct = gmp.pct;
        item.gmpRangeLow = gmp.rangeLow;
        item.gmpRangeHigh = gmp.rangeHigh;
      }
      const size = textAt("issue size");
      if (size) {
        item.size = size;
        item.sizeCr = parseMoneyCr(size);
      }
      const subscription = textAt("subscription");
      if (subscription && !item.subscription) item.subscription = /x$/i.test(subscription) ? subscription : `${subscription}x`;
      if (hasListingPrice && item.status === "unknown") item.status = "listed";
    });
  });
}

function mergeInvestorGainLiveReport(html, itemsByKey) {
  const $ = cheerio.load(html);
  const table = $("#reportTable");
  const headers = table.find("thead th").map((_, th) => clean($(th).text()).replace(/[▲▼]/g, "").toLowerCase()).get();
  let merged = 0;
  table.find("tbody tr").each((_, row) => {
    const cells = $(row).find("td");
    if (cells.length < 5) return;
    const companyCell = $(cells[0]);
    const link = companyCell.find('a[href*="/gmp/"]').first();
    const route = investorGainRoute(link.attr("href"));
    const name = clean(link.text()) || clean(companyCell.text());
    if (!route || !name) return;

    const badges = companyCell.find(".badge").map((__, badge) => clean($(badge).text())).get();
    const board = /BSE SME|NSE SME|\bSME\b/i.test(badges.join(" ")) ? "SME" : "Mainboard";
    let item = itemsByKey.get(route.key);
    if (!item) {
      item = dashboardItem(name, route, board, investorGainStatus(companyCell, $));
      itemsByKey.set(route.key, item);
    }

    const values = {};
    cells.each((index, cell) => {
      const rawLabel = $(cell).attr("data-label") || headers[index] || "";
      const label = clean(rawLabel).replace(/&#\d+;?/g, "").replace(/[▲▼🔥]/gu, "").toLowerCase();
      const text = clean($(cell).text());
      if (/rating/.test(label)) values.fire = text;
      else if (/^sub$|subscription/.test(label)) values.subscription = text;
      else if (/^price/.test(label)) values.price = text;
      else if (/issue size|ipo size/.test(label)) values.size = text;
      else if (/^lot$|lot size/.test(label)) values.lot = text;
      else if (/^open$/.test(label)) values.open = text;
      else if (/^close$/.test(label)) values.close = text;
      else if (/boa|allotment/.test(label)) values.boa = text;
      else if (/^listing$/.test(label)) values.listing = text;
      else if (/updated/.test(label)) values.updated = text;
    });

    const status = investorGainStatus(companyCell, $);
    if (status !== "unknown") item.status = status;
    item.board = board;
    item.gmpUrl = new URL(link.attr("href"), "https://www.investorgain.com").href;
    const reportRoute = investorGainRoute(link.attr("href"));
    if (reportRoute) item.subscriptionUrl = `https://www.investorgain.com/subscription/${reportRoute.slug}/${reportRoute.recordId}/`;

    if (values.fire && !/^(?:-|—|--)$/.test(values.fire)) item.fire = values.fire;
    if (values.subscription && !/^(?:-|—|--)$/.test(values.subscription)) {
      item.subscription = /x$/i.test(values.subscription) ? values.subscription : `${values.subscription}x`;
    }
    if (values.price && num(values.price) > 0) item.price = values.price.includes("₹") ? values.price : `₹${values.price}`;
    if (values.size && num(values.size) > 0) {
      item.size = values.size;
      item.sizeCr = parseMoneyCr(values.size);
    }
    if (values.lot && num(values.lot) > 0) item.lot = values.lot;
    for (const field of ["open", "close", "boa", "listing"]) {
      const date = investorGainReportDate(values[field], item.status);
      if (date) item[field] = date;
    }
    if (values.updated && !/^(?:-|—|--)$/.test(values.updated)) item.updated = values.updated;
    merged++;
  });
  return merged;
}

function parseInvestorGainGmp(html) {
  const $ = cheerio.load(html);
  const description = clean($("meta[name='description']").attr("content"));
  const match = description.match(/(?:latest\s+)?gmp(?:\s+today)?\s+is\s*₹\s*(-?[\d,.]+|--|-)/i);
  if (!match || match[1] === "--" || match[1] === "-") return null;
  const gmp = num(match[1]);
  return gmp == null ? null : { gmp, gmpText: `₹${gmp}` };
}

function calculateGmpPercent(item) {
  if (typeof item.gmp !== "number" || !Number.isFinite(item.gmp)) return null;
  const prices = String(item.priceBand || item.price || "").match(/[\d,]+(?:\.\d+)?/g) || [];
  const issuePrice = prices.length
    ? Number(prices[prices.length - 1].replace(/,/g, ""))
    : Number(item.price);
  if (!Number.isFinite(issuePrice) || issuePrice <= 0) return null;
  return `${((item.gmp / issuePrice) * 100).toFixed(2)}%`;
}

async function enrichInvestorGainGmp(items) {
  const targets = items.filter(item => item.status !== "listed" && item.gmpUrl);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(8, targets.length) }, async () => {
    while (cursor < targets.length) {
      const item = targets[cursor++];
      const cached = gmpPageCache.get(item.gmpUrl);
      if (cached && Date.now() - cached.ts < GMP_PAGE_TTL) {
        if (cached.data) Object.assign(item, cached.data);
        item.gmpPct = calculateGmpPercent(item);
        continue;
      }
      try {
        const parsed = parseInvestorGainGmp(await fetchInvestorGainPage(item.gmpUrl, 12000));
        const data = parsed || { gmp: null, gmpText: "--" };
        gmpPageCache.set(item.gmpUrl, { ts: Date.now(), data });
        if (parsed) Object.assign(item, parsed);
        item.gmpPct = calculateGmpPercent(item);
      } catch {
        // GMP is optional; keep the rest of the IPO row if its detail page is unavailable.
      }
    }
  });
  await Promise.all(workers);
}

async function enrichListedDates(items) {
  const listed = items.filter(item => item.status === "listed" && !item.listing && item.url);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(5, listed.length) }, async () => {
    while (cursor < listed.length) {
      const item = listed[cursor++];
      try {
        const html = await fetchInvestorGainPage(item.url);
        const $ = cheerio.load(html);
        const schedule = parseInvestorGainTimeline(html);
        item.open = item.open || schedule.open;
        item.close = item.close || schedule.close;
        item.boa = item.boa || schedule.boa;
        item.listing = item.listing || schedule.listing;
        $(".ipo-stats-strip .ips-item").each((_, stat) => {
          const label = clean($(stat).find(".ips-label").text()).toLowerCase();
          const value = clean($(stat).find(".ips-val").text());
          if (label === "price band" && value) item.priceBand = item.priceBand || value;
          if (label === "subscription" && value) item.subscription = item.subscription || value;
          if (label === "total issue size" && value) {
            item.size = item.size || value;
            item.sizeCr = item.sizeCr ?? parseMoneyCr(value);
          }
        });
      } catch {
        // Keep the live report row if a detail page is temporarily unavailable.
      }
    }
  });
  await Promise.all(workers);
}

function parseInvestorGainTimeline(html) {
  const $ = cheerio.load(html);
  const schedule = {};
  $(".tl-title").each((_, title) => {
    const label = clean($(title).text()).toLowerCase();
    const rawDate = clean($(title).next().text());
    const date = investorGainDate(rawDate);
    if (label.includes("listing")) {
      schedule.listing = date;
      schedule.estimatedListing = rawDate || null;
    } else if (label.includes("basis of allotment")) schedule.boa = date;
    else if (label.includes("ipo opens")) schedule.open = date;
    else if (label.includes("ipo closes")) schedule.close = date;
  });
  if (!schedule.listing) {
    const scripts = $("script").map((_, script) => $(script).text()).get().join("\n");
    const embeddedListing = scripts.match(/Listing Date\\",\\"value\\":\\"([^\\"]+)/);
    if (embeddedListing) {
      schedule.listing = investorGainDate(embeddedListing[1]);
      schedule.estimatedListing = embeddedListing[1];
    }
  }
  return schedule;
}

async function fetchInvestorGain() {
  const urls = [
    "https://www.investorgain.com/report/ipo-subscription-live/333/",
    "https://www.investorgain.com/report/ipo-gmp-live/331/",
    "https://www.investorgain.com/ipo-dashboard/mainline/",
    "https://www.investorgain.com/ipo-dashboard/sme/",
  ];
  const results = await Promise.allSettled(urls.map(url => fetchInvestorGainPage(url)));
  const errors = [];
  const itemsByKey = new Map();

  if (results[0].status === "fulfilled") {
    const $ = cheerio.load(results[0].value);
    $("#reportTable tbody tr").each((_, row) => {
      if ($(row).hasClass("tbody-repeated-header")) return;
      const cells = $(row).find("td");
      if (cells.length < 12) return;
      const nameCell = $(cells[0]);
      const name = clean(nameCell.find("a").first().text());
      const route = investorGainRoute(nameCell.find("a").first().attr("href"));
      if (!name || !route) return;
      const badges = nameCell.find(".badge").map((__, badge) => clean($(badge).text())).get();
      const board = /BSE SME|NSE SME|\bSME\b/i.test(badges.join(" ")) ? "SME" : "Mainboard";
      const totalCell = $(cells[1]);
      const subscriptionValue = clean(totalCell.find("b").first().text()) || clean(totalCell.text());
      const subscriptionMatch = subscriptionValue.match(/[\d,]+(?:\.\d{1,2})?/);
      const subscription = subscriptionMatch ? `${subscriptionMatch[0].replace(/,/g, "")}x` : null;
      const size = clean($(cells[8]).text());
      const rawPrice = clean($(cells[9]).text());
      const price = rawPrice && rawPrice !== "-" && num(rawPrice) > 0
        ? (rawPrice.includes("₹") ? rawPrice : `₹${rawPrice}`)
        : null;
      const updated = clean(totalCell.find("small").text()) || null;
      const href = nameCell.find("a").first().attr("href");
      const item = dashboardItem(name, route, board, investorGainStatus(nameCell, $));
      item.subscription = subscription;
      item.price = price;
      item.size = size && size !== "-" ? size : null;
      item.sizeCr = parseMoneyCr(size);
      item.close = investorGainDate($(cells[11]).text());
      item.updated = updated;
      item.url = `https://www.investorgain.com/ipo/${route.slug}/${route.recordId}/`;
      item.subscriptionUrl = href ? new URL(href, "https://www.investorgain.com").href : item.subscriptionUrl;
      itemsByKey.set(route.key, item);
    });
    if (!itemsByKey.size) errors.push("InvestorGain live subscription report returned no IPO rows.");
  } else {
    errors.push(`InvestorGain subscription report: ${results[0].reason?.message || "request failed"}`);
  }

  if (results[1].status === "fulfilled") {
    const count = mergeInvestorGainLiveReport(results[1].value, itemsByKey);
    if (!count) errors.push("InvestorGain live IPO report returned no IPO rows.");
  } else {
    errors.push(`InvestorGain live IPO report: ${results[1].reason?.message || "request failed"}`);
  }

  for (const [index, board] of [[2, "Mainboard"], [3, "SME"]]) {
    const result = results[index];
    if (result.status === "fulfilled") mergeInvestorGainDashboard(result.value, board, itemsByKey);
    else errors.push(`InvestorGain ${board} dashboard: ${result.reason?.message || "request failed"}`);
  }

  const items = [...itemsByKey.values()];
  await enrichInvestorGainGmp(items);
  await enrichListedDates(items);
  return { items, errors };
}

function dateSortValue(value) {
  if (!value) return null;
  const text = clean(value);
  const iso = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return Date.UTC(+iso[1], +iso[2] - 1, +iso[3]);
  const numeric = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (numeric) return Date.UTC(+numeric[3], +numeric[2] - 1, +numeric[1]);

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
    const result = await fetchInvestorGain();
    items = result.items;
    errors.push(...result.errors);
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
  const updateTexts = [];
  const headers = $("#reportTable thead tr").first().find("th").map((_, th) =>
    clean($(th).text()).replace(/[▲▼]/g, "").toLowerCase()
  ).get();
  $(matchedRow).find("td").each((index, cell) => {
    const label = clean($(cell).attr("data-label") || headers[index]).replace(/[▲▼]/g, "").toLowerCase();
    if (!label) return;
    const boldValue = clean($(cell).find("b").first().text());
    cells[label] = boldValue || clean($(cell).text());
    if (label === "total") updateTexts.push(clean($(cell).find("small").text()));
  });
  const readMultiple = (...labels) => {
    for (const label of labels) {
      const raw = cells[label.toLowerCase()];
      const match = raw && raw.match(/^\s*([\d,]+(?:\.\d{1,2})?)/);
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

  const updatedMatch = updateTexts.join(" ").match(/\b\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3}\s+\d{1,2}:\d{2}\b/);
  return {
    categories,
    updated: updatedMatch ? updatedMatch[0] : null,
    summary: {
      subscription: readMultiple("total"),
      issueSize: cells["ipo size"] || null,
      priceBand: cells["ipo price"] || null,
    },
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
          parsed.summary = { ...fallback.summary, ...parsed.summary };
        }
        if (ipoHtml) {
          const detail = parseInvestorGainSubscription(ipoHtml);
          const schedule = parseInvestorGainTimeline(ipoHtml);
          parsed.summary = { ...(fallback?.summary || {}), ...detail.summary, ...parsed.summary };
          parsed.summary.estimatedListing = parsed.summary.estimatedListing || schedule.estimatedListing || null;
          parsed.updated = parsed.updated || detail.updated;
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

