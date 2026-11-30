import test from "node:test";
import assert from "node:assert/strict";
import { loader } from "./load.mjs";
const load = loader();
const { activeScoreboard } = load("src/lib/performance/scoreboard.ts");
const { loadMetaScoreboard } = load("src/lib/server/meta-scoreboard.ts");
const { dateInZone, shiftDay } = load("src/lib/performance/model.ts");
const rate = (n) => [{ action_type: "outbound_click", value: String(n) }];
const today = dateInZone();
const campaignInventory = [
  { id: "1", name: "YOKE_v2_A", effective_status: "ACTIVE" },
  { id: "2", name: "YOKE_v2_Paused", effective_status: "PAUSED" },
  { id: "3", name: "YOKE_v3_C", effective_status: "ACTIVE" },
];
const row = (id, from, to = from) => ({
  campaign_id: id,
  campaign_name: campaignInventory.find((c) => c.id === id).name,
  date_start: from,
  date_stop: to,
  spend: id === "1" ? "100" : id === "2" ? "900" : "200",
  reach: "80",
  unique_outbound_clicks_ctr: rate(9),
  actions: [
    {
      action_type: "offsite_conversion.fb_pixel_view_content",
      value: id === "2" ? "900" : "2",
    },
  ],
  conversions: [
    {
      action_type: "offsite_conversion.fb_pixel_custom.YokeFormfill",
      value: "4",
    },
  ],
});
function fixture(granularity = "day") {
  const from = shiftDay(today, -6);
  return {
    account: { currency: "CAD", timezone_name: "America/Vancouver" },
    range: { from, to: today },
    campaigns: campaignInventory,
    campaignTotals: campaignInventory.map((c) => row(c.id, from, today)),
    accountTotal: { spend: "1200", reach: "9999" },
    campaignId: null,
    yokeFormFill: {
      metric: "conversions",
      actionType: "offsite_conversion.fb_pixel_custom.YokeFormfill",
    },
    scoreboard: {
      activeCampaignIds: ["1", "3"],
      activeTotal: {
        spend: "300",
        reach: "120",
        unique_outbound_clicks_ctr: rate(1.5),
      },
      accountSeries: [
        {
          date_start: from,
          date_stop: from,
          spend: "300",
          reach: "85",
          unique_outbound_clicks_ctr: rate(2),
        },
      ],
      campaignSeries: [row("1", from), row("3", from)],
      granularity,
      currentHour: 4,
      trendError: null,
    },
  };
}
test("overview has one blended total across active campaigns, excludes paused data and keeps exact deduplicated metrics", () => {
  const report = activeScoreboard(fixture());
  assert.deepEqual(report.total, {
    spend: 300,
    conversions: 6,
    cpl: 50,
    reach: 120,
    uniqueOutboundCtr: 1.5,
  });
  assert.equal(report.campaigns.length, 3);
  assert.equal(report.activeCount, 2);
  assert.equal(report.points.length, 7);
  assert.equal(report.points[0].conversions, 6);
  assert.equal(report.points[0].reach, 85);
});
test("weekly intervals use provider weekly reach/CTR and a partial final week, never sums of daily unique metrics", () => {
  const data = fixture("week");
  data.range.to = shiftDay(data.range.from, 9);
  const report = activeScoreboard(data);
  assert.equal(report.points.length, 2);
  assert.equal(report.points[0].to, shiftDay(data.range.from, 6));
  assert.equal(report.points[1].to, data.range.to);
  assert.equal(report.points[0].reach, 85);
  assert.equal(report.points[0].uniqueOutboundCtr, 2);
});
test("hourly spend keeps future hours blank and unsupported metrics unavailable", () => {
  const data = fixture("hour");
  data.range = { from: today, to: today };
  data.scoreboard.accountSeries = [
    {
      date_start: today,
      spend: "12",
      hourly_stats_aggregated_by_advertiser_time_zone: "02:00:00 - 02:59:59",
    },
  ];
  const report = activeScoreboard(data);
  assert.equal(report.points.length, 24);
  assert.equal(report.points[2].spend, 12);
  assert.equal(report.points[0].spend, 0);
  assert.equal(report.points[5].spend, null);
  assert.equal(report.points[5].future, true);
  assert.equal(report.points[2].conversions, null);
  assert.equal(report.points[2].reach, null);
  assert.equal(report.total.conversions, 6);
});
test("unmapped active conversions and a failed trend never become plausible zero metrics", () => {
  const data = fixture();
  data.yokeFormFill = null;
  data.scoreboard.trendError = "Unavailable";
  const report = activeScoreboard(data);
  assert.equal(report.total.conversions, null);
  assert.equal(report.total.cpl, null);
  assert.equal(report.total.spend, 300);
  assert.deepEqual(report.points, []);
});
function provider(
  seen,
  { failStatus = false, failTrend = false, empty = false } = {},
) {
  return async (input) => {
    const url = new URL(input),
      q = url.searchParams;
    seen.push(url);
    if (url.pathname.endsWith("/act_123"))
      return Response.json({
        id: "act_123",
        name: "Test",
        currency: "CAD",
        timezone_name: "America/Vancouver",
      });
    if (url.pathname.endsWith("/campaigns"))
      return failStatus
        ? Response.json({ error: { code: 200 } }, { status: 403 })
        : Response.json({ data: empty ? [] : campaignInventory });
    if (url.pathname.endsWith("/adsets"))
      return Response.json({
        data: [
          {
            id: "10",
            campaign_id: "3",
            name: "Audience",
            promoted_object: { custom_event_str: "YokeFormfill" },
          },
        ],
      });
    if (!url.pathname.endsWith("/insights")) return Response.json({ data: [] });
    if (failTrend && (q.has("time_increment") || q.has("breakdowns")))
      return Response.json({ error: { code: 4 } }, { status: 429 });
    if (q.has("date_preset"))
      return Response.json({
        data: [
          {
            date_start: shiftDay(today, -1000),
            date_stop: shiftDay(today, -994),
            spend: "0",
            impressions: "0",
          },
          {
            date_start: shiftDay(today, -300),
            date_stop: today,
            spend: "1200",
          },
        ],
      });
    const range = JSON.parse(q.get("time_range"));
    const ids = q.has("filtering")
      ? JSON.parse(q.get("filtering"))[0].value
      : null;
    if (q.get("level") === "account")
      return Response.json({
        data: [
          {
            date_start: range.since,
            date_stop: range.until,
            spend: "300",
            reach: "120",
            unique_outbound_clicks_ctr: rate(1.5),
          },
        ],
      });
    return Response.json({
      data: (empty ? [] : campaignInventory)
        .filter((c) => !ids || ids.includes(c.id))
        .map((c) => row(c.id, range.since, range.until)),
    });
  };
}
const config = { accountId: "123", version: "v26.0", token: "fixture-private" };
test("server queries weekly all-time history and the exact active set; lifetime reporting is not clipped to 93 days", async () => {
  const seen = [];
  const data = await loadMetaScoreboard(
    config,
    { from: today, to: today },
    true,
    provider(seen),
  );
  assert.equal(data.range.from, shiftDay(today, -300));
  assert.equal(data.scoreboard.granularity, "week");
  assert.equal(activeScoreboard(data).total.cpl, 50);
  const queries = seen.filter((u) => u.pathname.endsWith("/insights"));
  assert.ok(
    queries.some((u) => u.searchParams.get("date_preset") === "maximum"),
  );
  for (const u of queries.filter((u) => u.searchParams.has("filtering")))
    assert.deepEqual(JSON.parse(u.searchParams.get("filtering"))[0].value, [
      "1",
      "3",
    ]);
  assert.equal(
    queries.filter(
      (u) =>
        u.searchParams.has("filtering") &&
        u.searchParams.get("time_increment") === "7",
    ).length,
    3,
  );
});
test("today uses actual advertiser-timezone hourly spend, and trend errors preserve valid totals", async () => {
  const seen = [];
  const data = await loadMetaScoreboard(
    config,
    { from: today, to: today },
    false,
    provider(seen),
  );
  assert.equal(data.scoreboard.granularity, "hour");
  const query = seen.find((u) => u.searchParams.has("breakdowns"));
  assert.equal(
    query.searchParams.get("breakdowns"),
    "hourly_stats_aggregated_by_advertiser_time_zone",
  );
  assert.equal(query.searchParams.get("fields"), "date_start,date_stop,spend");
  const partial = await loadMetaScoreboard(
    config,
    { from: today, to: today },
    false,
    provider([], { failTrend: true }),
  );
  assert.match(partial.scoreboard.trendError, /limit/);
  assert.equal(activeScoreboard(partial).total.spend, 300);
});
test("missing campaign status fails explicitly; zero active campaigns never sends an empty IN filter", async () => {
  await assert.rejects(
    loadMetaScoreboard(
      config,
      { from: today, to: today },
      false,
      provider([], { failStatus: true }),
    ),
    (e) => e.code === "permission",
  );
  const seen = [];
  const data = await loadMetaScoreboard(
    config,
    { from: today, to: today },
    false,
    provider(seen, { empty: true }),
  );
  assert.equal(activeScoreboard(data).total.spend, 0);
  assert.equal(
    seen.some((u) => u.searchParams.has("filtering")),
    false,
  );
});

test("zero-spend inventory does not populate the scoreboard or trigger unknown conversion mappings", () => {
  const data = fixture();
  data.campaigns = [
    ...data.campaigns,
    { id: "4", name: "Trial ABO Broad", effective_status: "ACTIVE" },
  ];
  data.scoreboard.activeCampaignIds = [
    ...data.scoreboard.activeCampaignIds,
    "4",
  ];
  data.campaignTotals = [
    ...data.campaignTotals,
    {
      campaign_id: "4",
      campaign_name: "Trial ABO Broad",
      spend: "0.00",
      reach: "0",
      date_start: data.range.from,
      date_stop: data.range.to,
    },
  ];
  const report = activeScoreboard(data);
  assert.equal(
    report.campaigns.some((c) => c.id === "4"),
    false,
  );
  assert.equal(report.activeCount, 2);
  assert.equal(report.unmapped, false);
  assert.equal(report.total.conversions, 6);
  assert.equal(report.total.cpl, 50);
  assert.equal(
    report.campaigns.some((c) => c.status === "PAUSED"),
    true,
    "paused campaigns with period spend remain visible",
  );
});

test("server derives aggregate membership from positive spend in the selected period", async () => {
  const seen = [];
  const base = provider(seen);
  const transport = async (input) => {
    const response = await base(input),
      url = new URL(input),
      body = await response.json();
    if (url.pathname.endsWith("/campaigns"))
      body.data.push({
        id: "4",
        name: "Trial ABO Broad",
        effective_status: "ACTIVE",
      });
    if (
      url.pathname.endsWith("/insights") &&
      url.searchParams.get("level") === "campaign" &&
      !url.searchParams.has("time_increment")
    )
      body.data.push({
        campaign_id: "4",
        campaign_name: "Trial ABO Broad",
        date_start: today,
        date_stop: today,
        spend: "0.00",
        reach: "900",
      });
    return Response.json(body, { status: response.status });
  };
  const data = await loadMetaScoreboard(
    config,
    { from: today, to: today },
    false,
    transport,
  );
  assert.deepEqual(data.scoreboard.activeCampaignIds, ["1", "3"]);
  assert.equal(
    data.campaignTotals.some((r) => r.campaign_id === "4"),
    false,
  );
  for (const url of seen.filter((u) => u.searchParams.has("filtering")))
    assert.deepEqual(JSON.parse(url.searchParams.get("filtering"))[0].value, [
      "1",
      "3",
    ]);
});

test("a period with no campaign spend gives an empty scoreboard and does not query unfiltered aggregate totals", async () => {
  const seen = [];
  const base = provider(seen);
  const transport = async (input) => {
    const response = await base(input),
      url = new URL(input),
      body = await response.json();
    if (
      url.pathname.endsWith("/insights") &&
      url.searchParams.get("level") === "campaign"
    )
      body.data = body.data.map((r) => ({ ...r, spend: "0.00" }));
    return Response.json(body, { status: response.status });
  };
  const data = await loadMetaScoreboard(
      config,
      { from: today, to: today },
      false,
      transport,
    ),
    report = activeScoreboard(data);
  assert.deepEqual(report.campaigns, []);
  assert.equal(report.total.spend, 0);
  assert.equal(report.total.cpl, null);
  assert.equal(
    seen.some(
      (u) =>
        u.pathname.endsWith("/insights") &&
        u.searchParams.get("level") === "account",
    ),
    false,
  );
});
