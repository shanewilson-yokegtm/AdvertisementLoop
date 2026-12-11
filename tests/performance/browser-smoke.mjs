/** Browser → real report route → real Meta reader → controlled provider fixtures.
 * Auth/provider doubles exist only in this process, never in the shipped app.
 * Run: node tests/performance/browser-smoke.mjs [screenshot directory]
 */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { NextRequest } from "next/server.js";
import { loader } from "./load.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const output = path.resolve(
  process.argv[2] || path.join(tmpdir(), "yoke-scoreboard-qa"),
);
const temp = await mkdtemp(path.join(tmpdir(), "yoke-scoreboard-"));
await mkdir(output, { recursive: true });
const scope = new AsyncLocalStorage();
const { loadMetaPerformance, MetaReportingError } = loader()(
  "src/lib/server/meta-reporting.ts",
);
const { loadMetaScoreboard } = loader()("src/lib/server/meta-scoreboard.ts");
const { dateInZone, shiftDay, dayCount } = loader()(
  "src/lib/performance/model.ts",
);
let providerCalls = 0,
  fail = false,
  missingEvent = false;
const campaigns = [
  {
    id: "101",
    name: "YOKE_Meta_v2_LegacyCreative",
    effective_status: "ACTIVE",
  },
  { id: "102", name: "YOKE_Meta_v2_NewCreative", effective_status: "PAUSED" },
  { id: "103", name: "YOKE_Meta_v3_WorkCost", effective_status: "ACTIVE" },
  { id: "104", name: "Trial ABO Broad", effective_status: "PAUSED" },
];
const rate = (n) => [{ action_type: "outbound_click", value: String(n) }];
const yokeFill = "offsite_conversion.fb_pixel_custom.YokeFormfill";
const viewContent = "offsite_conversion.fb_pixel_view_content";
const adSets = [
  ["201", "103", "C07 Motion · New page"],
  ["202", "103", "C07 Motion · Original page"],
  ["203", "103", "C07 Motion · Nov 23 original"],
  ["204", "103", "C07 Fields · Static Light"],
  ["205", "103", "C07 Fields · Static"],
  ["206", "103", "Output Video · Original"],
  ["207", "103", "Frankenstack · Motion"],
  ["208", "103", "Unlimited Enrichment · Nov 23 static"],
  ["209", "103", "Busy to Prospect · Static"],
  ["210", "103", "Credits Midmonth", "PAUSED"],
  ["211", "103", "Reason to Talk", "PAUSED"],
  ["212", "103", "Outbound Worked", "PAUSED"],
  ["213", "103", "Unserved creative"],
  ["214", "101", "Legacy creative"],
  ["215", "102", "Prior experiment", "PAUSED"],
  ["216", "104", "Trial audience", "PAUSED"],
].map(([id, campaign_id, name, effective_status = "ACTIVE"]) => ({
  id, campaign_id, name, effective_status,
}));

// Synthetic delivery ledger. Each entry belongs to one ad on one account-local day.
const today = dateInZone();
function delivery(daysAgo, set, ad, name, spend, impressions, clicks, events) {
  const adset = adSets.find(row => row.id === set);
  return { day: shiftDay(today, -daysAgo), campaign_id: adset.campaign_id,
    adset_id: set, adset_name: adset.name, ad_id: ad, ad_name: name,
    spend, impressions, clicks, events };
}
const ledger = [
  delivery(1, "201", "301", "C07 Motion · Feed", 10, 50, 1, 1),
  delivery(1, "201", "302", "C07 Motion · Vertical", 8, 40, 1, 1),
  delivery(1, "201", "315", "C07 Motion · Square", 12, 60, 1, 0),
  delivery(1, "202", "303", "C07 Motion · Original", 26, 130, 2, 1),
  delivery(1, "203", "304", "C07 Motion · Nov 23", 24, 120, 1, 1),
  delivery(1, "204", "305", "Fields · Light", 23, 115, 1, 0),
  delivery(1, "205", "306", "Fields · Dark", 22, 110, 1, 0),
  delivery(1, "206", "307", "Output Video", 21, 105, 1, 0),
  delivery(1, "207", "308", "Frankenstack", 20, 100, 1, 0),
  delivery(1, "208", "309", "Unlimited Enrichment", 19, 95, 0, 0),
  delivery(1, "209", "310", "Busy to Prospect", 15, 75, 0, 0),
  delivery(1, "213", "314", "Unserved creative", 0, 0, 0, 0),
  delivery(0, "201", "301", "C07 Motion · Feed", 16, 85, 2, 1),
  delivery(0, "204", "305", "Fields · Light", 11, 60, 0, 0),
  delivery(0, "209", "310", "Busy to Prospect", 15, 84, 1, 0),
  delivery(3, "210", "311", "Credits Midmonth", 22, 96, 3, 1),
  delivery(17, "211", "312", "Reason to Talk", 14, 80, 1, 0),
  delivery(48, "212", "313", "Outbound Worked", 32, 160, 4, 2),
  delivery(1, "214", "401", "Legacy", 100, 300, 6, 2),
  delivery(1, "215", "402", "Experiment", 50, 40, 0, 3),
  delivery(2, "215", "402", "Experiment", 0, 0, 0, 1),
  delivery(3, "216", "403", "Trial", 5, 10, 0, 0),
];

function fixtureInsights(level, range, ids) {
  const grouped = new Map();
  for (const entry of ledger) {
    if (entry.day < range.since || entry.day > range.until ||
        (ids && !ids.includes(entry.campaign_id))) continue;
    const key = level === "account" ? "account" : entry[level + "_id"];
    const current = grouped.get(key) || { entry, spend: 0, impressions: 0, clicks: 0, events: 0 };
    current.spend += entry.spend;
    current.impressions += entry.impressions;
    current.clicks += entry.clicks;
    current.events += entry.events;
    grouped.set(key, current);
  }
  return [...grouped.values()].map(({ entry, spend, impressions, clicks, events }) => {
    const campaignIndex = campaigns.findIndex(c => c.id === entry.campaign_id);
    const isV3 = entry.campaign_id === "103";
    return {
      ...(level !== "account" && { campaign_id: entry.campaign_id, campaign_name: campaigns[campaignIndex].name }),
      ...(["adset", "ad"].includes(level) && { adset_id: entry.adset_id, adset_name: entry.adset_name }),
      ...(level === "ad" && { ad_id: entry.ad_id, ad_name: entry.ad_name }),
      date_start: range.since, date_stop: range.until,
      spend: String(spend), impressions: String(impressions), inline_link_clicks: String(clicks),
      reach: level === "account" ? "100" : ["80", "60", "90", "0"][campaignIndex],
      unique_outbound_clicks_ctr: rate(level === "account" ? 1.5 : [2, 4, 1, 0][campaignIndex]),
      actions: isV3 ? [] : [{ action_type: viewContent, value: String(events) }],
      conversions: !isV3 || missingEvent ? [] : [{ action_type: yokeFill, value: String(events) }],
    };
  });
}
async function provider(input) {
  providerCalls++;
  const url = new URL(input),
    q = url.searchParams;
  if (fail) return Response.json({ error: { code: 4 } }, { status: 429 });
  if (url.pathname.endsWith("/act_123"))
    return Response.json({
      id: "act_123",
      name: "Yoke · local test account",
      currency: "CAD",
      timezone_name: "America/Vancouver",
    });
  if (url.pathname.endsWith("/campaigns"))
    return Response.json({ data: campaigns });
  if (url.pathname.endsWith("/adsets"))
    return Response.json({
      data: adSets.map(set => ({
        ...set,
        promoted_object: set.campaign_id === "103" && !missingEvent
          ? { custom_event_type: "OTHER", custom_event_str: "YokeFormfill" } : {},
      })),
    });
  if (!url.pathname.endsWith("/insights")) return Response.json({ data: [] });
  if (q.has("date_preset")) {
    const since = ledger.map(row => row.day).sort()[0];
    return Response.json({ data: fixtureInsights("account", { since, until: today }) });
  }
  const range = JSON.parse(q.get("time_range"));
  const ids = q.has("filtering")
    ? JSON.parse(q.get("filtering"))[0].value
    : null;
  const level = q.get("level");
  if (q.has("breakdowns")) {
    const [account] = fixtureInsights("account", range, ids);
    if (!account) return Response.json({ data: [] });
    const hour = Number(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Vancouver",
        hour: "2-digit",
        hourCycle: "h23",
      }).format(new Date()),
    );
    const weights = Array.from({ length: hour + 1 }, (_, i) => i + 1),
      sum = weights.reduce((n, x) => n + x, 0);
    return Response.json({
      data: weights.map((w, i) => ({
        date_start: range.since,
        date_stop: range.until,
        spend: String((Number(account.spend) * w) / sum),
        hourly_stats_aggregated_by_advertiser_time_zone:
          String(i).padStart(2, "0") +
          ":00:00 - " +
          String(i).padStart(2, "0") +
          ":59:59",
      })),
    });
  }
  if (q.has("time_increment")) {
    const step = Number(q.get("time_increment")),
      n = Math.ceil(dayCount({ from: range.since, to: range.until }) / step);
    return Response.json({
      data: Array.from({ length: n }, (_, i) => {
        const since = shiftDay(range.since, i * step);
        const until = [shiftDay(since, step - 1), range.until].sort()[0];
        return fixtureInsights(level, { since, until }, ids);
      }).flat(),
    });
  }
  return Response.json({ data: fixtureInsights(level, range, ids) });
}
process.env.META_ACCESS_TOKEN = "fixture-only-secret";
process.env.META_AD_ACCOUNT_ID = "123";
process.env.META_API_VERSION = "v26.0";
delete process.env.META_YOKE_FORMFILL_CONVERSION_ID;
const { GET } = loader({
  "@/lib/supabase/server": { currentMember: async () => scope.getStore() },
  "@/lib/server/meta-scoreboard": {
    loadMetaScoreboard: (config, range, allTime) =>
      loadMetaScoreboard(config, range, allTime, provider),
  },
  "@/lib/server/meta-reporting": {
    MetaReportingError,
    loadMetaPerformance: (config, range, campaign) =>
      loadMetaPerformance(config, range, campaign, provider),
  },
})("src/app/api/performance/route.ts");
const entry = path.join(temp, "entry.tsx");
await writeFile(
  entry,
  `import React from ${JSON.stringify(path.join(root, "node_modules/react/index.js"))};
import {createRoot} from ${JSON.stringify(path.join(root, "node_modules/react-dom/client.js"))};
import Dashboard from ${JSON.stringify(path.join(root, "src/components/performance/PerformanceDashboard.tsx"))};
import ${JSON.stringify(path.join(root, "src/app/globals.css"))};
createRoot(document.getElementById('app')).render(<main className="wrap"><Dashboard/></main>);`,
);
await build({
  entryPoints: [entry],
  bundle: true,
  outfile: path.join(temp, "app.js"),
  jsx: "automatic",
  platform: "browser",
  nodePaths: [path.join(root, "node_modules")],
  alias: { "@": path.join(root, "src") },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "silent",
});
const html =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Yoke scoreboard · local verification</title><link rel="stylesheet" href="/app.css"></head><body><div style="background:#111317;color:white;padding:8px 16px;font:12px Arial;text-align:center">LOCAL DESIGN & FLOW CHECK · synthetic provider data</div><div id="app"></div><script src="/app.js"></script></body></html>';
const server = createServer(async (req, res) => {
  try {
    if (req.url.startsWith("/api/performance")) {
      const member = req.headers.cookie?.includes("qa_member=viewer")
        ? { role: "viewer" }
        : null;
      const response = await scope.run(member, () =>
        GET(new NextRequest(`http://${req.headers.host}${req.url}`)),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    } else if (["/app.js", "/app.css"].includes(req.url)) {
      res.setHeader(
        "Content-Type",
        req.url.endsWith(".css") ? "text/css" : "text/javascript",
      );
      res.end(await readFile(path.join(temp, req.url.slice(1))));
    } else {
      res.setHeader("Content-Type", "text/html");
      res.end(html);
    }
  } catch {
    res.writeHead(500);
    res.end("Local verification failed");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let browser;
const errors = [];
const checks = [];
try {
  const localChrome =
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.YOKE_RENDER_CHROMIUM_PATH ||
      (existsSync(localChrome) ? localChrome : undefined),
  });
  const denied = await fetch(`${base}/api/performance?view=scoreboard`);
  assert.equal(denied.status, 401);
  assert.equal(providerCalls, 0);
  checks.push("Unauthorized report requests make no provider call");
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1100 },
  });
  await context.addCookies([{ name: "qa_member", value: "viewer", url: base }]);
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(base);
  const table = page.getByRole("table", {
    name: "Campaign performance scoreboard",
  });
  await table.waitFor();
  assert.deepEqual(await table.locator("thead th").allTextContents(), [
    "Campaign",
    "Spend",
    "CPL",
    "Reach",
    "Unique Outbound CTR",
    "Conversions",
  ]);
  assert.match(
    await table.locator("tr.score-campaign-row").first().innerText(),
    /v3_WorkCost[\s\S]*\$200\.00[\s\S]*\$50\.00/,
  );
  const cards = page.getByRole("region", { name: "Aggregate scoreboard" });
  assert.match(
    await cards.locator("article").first().innerText(),
    /Spend.*CAD[\s\S]*\$350\.00/,
  );
  assert.match(await cards.locator("article").nth(1).innerText(), /\$38\.89/);
  assert.match(await cards.locator("article").nth(2).innerText(), /100/);
  assert.match(await cards.locator("article").nth(3).innerText(), /1\.50%/);
  assert.equal(
    await page
      .getByRole("button", { name: "Yesterday", exact: true })
      .getAttribute("aria-pressed"),
    "true",
  );
  checks.push(
    "Yesterday includes the paused campaign in spend, conversions and blended CPL and uses provider reach and CTR",
  );
  assert.deepEqual(await cards.locator("article strong").allTextContents(), [
    "$350.00",
    "$38.89",
    "100",
    "1.50%",
    "9",
  ]);
  assert.equal(await cards.locator(".score-split").count(), 0);
  assert.ok(
    (await page
      .getByRole("region", { name: "Performance over time." })
      .evaluate((el) => el.getBoundingClientRect().top)) <
      (await table.evaluate((el) => el.getBoundingClientRect().top)),
  );
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export campaigns" }).click();
  const download = await downloadPromise;
  const csv = await readFile(await download.path(), "utf8");
  assert.match(
    csv,
    /"Campaign","Spend","CPL","Reach","Unique Outbound CTR \(%\)","Conversions"/,
  );
  checks.push("Campaign CSV preserves Spend-first order and reporting context");
  assert.doesNotMatch(csv, /Trial ABO Broad/);
  assert.equal(await table.locator("tr.score-campaign-row").count(), 3);
  assert.equal(
    await page
      .getByLabel("Scoreboard campaign scope")
      .getByRole("option", { name: "Trial ABO Broad", exact: true })
      .count(),
    0,
  );
  checks.push(
    "Zero-spend campaigns are absent from the selected-period table, campaign selector and CSV",
  );
  const campaignButton = table.getByRole("button", { name: /v3_WorkCost/ });
  await campaignButton.press("Enter");
  const adSetsTable = table.getByRole("table", { name: /Ad set performance for .*v3_WorkCost/i });
  const summaries = adSetsTable.locator("tr.score-adset-row");
  await adSetsTable.waitFor();
  assert.equal(await campaignButton.getAttribute("aria-expanded"), "true");
  assert.equal(await table.locator("tr.score-campaign-row").count(), 3);
  assert.equal(await summaries.count(), 9);
  assert.deepEqual(await summaries.locator("td:last-child").allTextContents(),
    ["$15.00", "$24.00", "$26.00", "—", "—", "—", "—", "—", "—"]);
  assert.doesNotMatch(await adSetsTable.innerText(), /Unserved creative|Credits Midmonth/);
  const newPage = summaries.filter({ hasText: "C07 Motion · New page" });
  assert.match(await newPage.innerText(), /\$30\.00[\s\S]*150[\s\S]*3[\s\S]*2\.00%[\s\S]*\$10\.00[\s\S]*2[\s\S]*\$15\.00/);
  await newPage.getByRole("button").press("Enter");
  const ads = adSetsTable.locator("tr.score-ad-row");
  assert.equal(await ads.count(), 3);
  assert.deepEqual(await ads.locator("td:last-child").allTextContents(), ["$8.00", "$10.00", "—"]);
  checks.push("Ad set and ad rows rank by numeric CPL, with zero-result rows last");
  const adNames = await ads.locator("th").allInnerTexts();
  assert.ok(adNames.some(name => name.includes("C07 Motion · Feed")));
  assert.ok(adNames.some(name => name.includes("C07 Motion · Vertical")));
  assert.match(await adSetsTable.locator("tfoot").innerText(),
    /\$200\.00[\s\S]*1,000[\s\S]*10[\s\S]*1\.00%[\s\S]*\$20\.00[\s\S]*4[\s\S]*\$50\.00/);

  // Leave the campaign expanded in the unfiltered list when switching dates.
  for (const [preset, size] of [["Today", 3], ["7 days", 10], ["30 days", 11],
      ["90 days", 12], ["All time", 12], ["Month to date", null]]) {
    await page.getByRole("button", { name: preset, exact: true }).click();
    await adSetsTable.waitFor();
    const since = await page.getByLabel("Start date").inputValue();
    const until = await page.getByLabel("End date").inputValue();
    const expected = fixtureInsights("adset", { since, until }, ["103"])
      .filter(row => Number(row.spend) > 0).map(row => row.adset_name).sort();
    if (size !== null) assert.equal(expected.length, size);
    const names = await summaries.getByRole("button").allTextContents();
    assert.deepEqual(names.map(name => name.trim()).sort(), expected);
  }
  const pausedDay = shiftDay(today, -3);
  await page.getByLabel("Start date").fill(pausedDay);
  await page.getByLabel("End date").fill(pausedDay);
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await adSetsTable.waitFor();
  assert.equal(await summaries.count(), 1);
  assert.match(await summaries.innerText(), /Credits Midmonth/);
  await page.getByRole("button", { name: "Yesterday", exact: true }).click();
  await adSetsTable.waitFor();
  assert.equal(await summaries.count(), 9);
  await campaignButton.press("Space");
  assert.equal(await adSetsTable.count(), 0);
  await page.getByLabel("Scoreboard campaign scope").selectOption("103");
  await adSetsTable.waitFor();
  checks.push("All date presets and custom dates recalculate the complete spending ad-set list, including historical paused sets; multi-ad drilldown and campaign totals reconcile");
  await table.waitFor();
  assert.equal(await table.locator("tr.score-campaign-row").count(), 1);
  assert.match(await cards.locator("article").first().innerText(), /\$350\.00/);
  assert.match(await cards.locator("article").nth(2).innerText(), /100/);
  checks.push(
    "Campaign table filtering leaves the top aggregates and trend unchanged",
  );
  await page.getByLabel("Scoreboard campaign scope").selectOption("");
  await table.waitFor();
  const conversionOnlyDay = shiftDay(today, -2);
  await page.getByLabel("Start date").fill(conversionOnlyDay);
  await page.getByLabel("End date").fill(conversionOnlyDay);
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  const pausedCampaign = table.getByRole("button", { name: "YOKE_Meta_v2_NewCreative" });
  await pausedCampaign.waitFor();
  assert.equal(await cards.locator("article strong").first().textContent(), "$0.00");
  assert.equal(await cards.locator("article strong").last().textContent(), "1");
  await pausedCampaign.click();
  const pausedSet = table.getByRole("button", { name: "Prior experiment" });
  await pausedSet.click();
  assert.equal(await table.locator(".score-ad-row td").nth(5).textContent(), "1");
  checks.push("A conversion on a zero-spend day appears in the cards, paused campaign, ad set and ad");
  await page.getByRole("button", { name: "7 days", exact: true }).click();
  await table.waitFor();
  await page
    .getByRole("img", { name: "Spend over time, daily intervals" })
    .waitFor();
  assert.equal(
    await page.getByLabel("Inspect trend interval").getAttribute("max"),
    "6",
  );
  assert.equal(
    await page
      .getByLabel("Scoreboard campaign scope")
      .getByRole("option", { name: "Trial ABO Broad", exact: true })
      .count(),
    1,
  );
  await page.getByLabel("Scoreboard campaign scope").selectOption("104");
  assert.equal(await table.locator("tr.score-campaign-row").count(), 1);
  await page.getByRole("button", { name: "Yesterday", exact: true }).click();
  await table.waitFor();
  assert.equal(
    await page.getByLabel("Scoreboard campaign scope").inputValue(),
    "",
  );
  assert.equal(await table.locator("tr.score-campaign-row").count(), 3);
  assert.doesNotMatch(await table.innerText(), /Trial ABO Broad/);
  await page.getByRole("button", { name: "7 days", exact: true }).click();
  await page
    .getByRole("img", { name: "Spend over time, daily intervals" })
    .waitFor();
  checks.push(
    "Changing dates recalculates spend eligibility and clears a selected campaign that has no spend in the new period",
  );
  await page.screenshot({
    path: path.join(output, "scoreboard-desktop.png"),
    fullPage: true,
  });
  await page.getByLabel("Inspect trend interval").fill("2");
  assert.match(await page.locator(".score-trend-readout").innerText(), /Spend/);
  checks.push(
    "Last 7 days plots seven daily intervals with pointer/keyboard inspection",
  );
  const themeContrast = [];
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    const contrasts = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d");
      const rgba = (value) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = value;
        ctx.fillRect(0, 0, 1, 1);
        return Array.from(ctx.getImageData(0, 0, 1, 1).data);
      };
      const background = (element) => {
        for (let node = element; node; node = node.parentElement) {
          const color = rgba(getComputedStyle(node).backgroundColor);
          if (color[3] === 255) return color;
        }
        return [255, 255, 255, 255];
      };
      const luminance = (color) =>
        color
          .slice(0, 3)
          .map((v) => {
            const n = v / 255;
            return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
          })
          .reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
      const selectors =
        ".score-cards article > span, .score-cards strong, .score-cards p, .score-name, .score-table thead th, .score-table tbody td, .score-table small, .score-event, .perf-mode button, .score-trend-tabs button:not(:disabled), .score-note, .score-overview-note, .score-grain, .score-trend-readout strong, .score-trend-readout span, .score-definitions summary, .score-plot-wrap text";
      return [...document.querySelectorAll(selectors)]
        .filter((el) => el.getClientRects().length)
        .map((el) => {
          const style = getComputedStyle(el),
            fg = rgba(el instanceof SVGElement ? style.fill : style.color),
            bg = background(el);
          const a = luminance(fg),
            b = luminance(bg);
          return {
            element: el.tagName,
            className: el.getAttribute("class") || "",
            text: el.textContent.trim().slice(0, 45),
            foreground: fg.slice(0, 3),
            background: bg.slice(0, 3),
            ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
          };
        });
    });
    const failures = contrasts.filter((c) => c.ratio < 4.5);
    assert.deepEqual(
      failures,
      [],
      `${colorScheme} text must meet 4.5:1 contrast`,
    );
    themeContrast.push({
      colorScheme,
      checkedElements: contrasts.length,
      minimumContrast: Math.min(...contrasts.map((c) => c.ratio)),
      failures,
    });
    await page.screenshot({
      path: path.join(output, `scoreboard-${colorScheme}-desktop.png`),
      fullPage: true,
    });
    await cards.screenshot({
      path: path.join(output, `scoreboard-${colorScheme}-cards.png`),
    });
    await table.screenshot({
      path: path.join(output, `scoreboard-${colorScheme}-table.png`),
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: path.join(output, `scoreboard-${colorScheme}-mobile.png`),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1440, height: 1100 });
  }
  await writeFile(
    path.join(output, "theme-contrast.json"),
    JSON.stringify(themeContrast, null, 2),
  );
  checks.push(
    "Light and dark themes: all visible metric, campaign, badge, control and chart text meets 4.5:1 contrast; desktop/mobile screenshots",
  );
  await page.emulateMedia({ colorScheme: "light" });
  await page.getByRole("button", { name: "All time", exact: true }).click();
  await page
    .getByRole("img", { name: "Spend over time, weekly intervals" })
    .waitFor();
  assert.equal(
    await page.getByLabel("Inspect trend interval").getAttribute("max"),
    "6",
  );
  await page.screenshot({
    path: path.join(output, "scoreboard-weekly.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Today", exact: true }).click();
  await page
    .getByRole("img", { name: "Spend over time, hourly intervals" })
    .waitFor();
  assert.equal(
    await page.getByLabel("Inspect trend interval").getAttribute("max"),
    "23",
  );
  assert.ok(
    await page
      .getByRole("group", { name: "Trend metric" })
      .getByRole("button", { name: "Reach", exact: true })
      .isDisabled(),
  );
  await page.screenshot({
    path: path.join(output, "scoreboard-hourly.png"),
    fullPage: true,
  });
  checks.push(
    "All time fetches weekly intervals; Today fetches 24 hourly positions, without fabricated hourly unique/conversion metrics",
  );
  await page.getByRole("button", { name: "7 days", exact: true }).click();
  await page
    .getByRole("img", { name: "Spend over time, daily intervals" })
    .waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: path.join(output, "scoreboard-mobile.png"),
    fullPage: true,
  });
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  assert.ok(
    await table.evaluate(
      (el) => el.parentElement.scrollWidth > el.parentElement.clientWidth,
    ),
  );
  checks.push("Mobile cards fit; tables scroll within their panels");
  missingEvent = true;
  await page.getByRole("button", { name: "Refresh Meta report" }).click();
  await page
    .getByRole("status")
    .filter({ hasText: "could not be identified" })
    .waitFor();
  assert.match(await cards.locator("article").nth(1).innerText(), /—/);
  assert.match(
    await page
      .getByRole("status")
      .filter({ hasText: "could not be identified" })
      .innerText(),
    /could not be identified/,
  );
  checks.push(
    "Missing exact event mapping leaves blended conversions/CPL unavailable, without generic custom counts",
  );
  fail = true;
  await page.getByRole("button", { name: "Refresh Meta report" }).click();
  await page.getByRole("alert").waitFor();
  assert.equal(
    await page.getByRole("region", { name: "Aggregate scoreboard" }).count(),
    0,
  );
  checks.push(
    "Provider failure hides stale totals and offers an actionable retry",
  );
  assert.deepEqual(errors, []);
  const receipt = {
    checkedAt: new Date().toISOString(),
    proof:
      "Headless browser → actual application route → actual reporting reader → synthetic Meta transport; not hosted auth/provider verification",
    checks,
    browserErrors: errors,
  };
  await writeFile(
    path.join(output, "browser-checks.json"),
    JSON.stringify(receipt, null, 2),
  );
  console.log(JSON.stringify(receipt));
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
