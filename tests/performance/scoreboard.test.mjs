import test from "node:test";
import assert from "node:assert/strict";
import { loader } from "./load.mjs";
const load = loader();
const { scoreboard, campaignVersion, uniqueOutboundCtr } = load(
  "src/lib/performance/scoreboard.ts",
);
const { loadMetaPerformance } = load("src/lib/server/meta-reporting.ts");
const actions = (view, form = 0) => [
  { action_type: "view_content", value: String(view) },
  {
    action_type: "offsite_conversion.fb_pixel_view_content",
    value: String(view),
  },
  { action_type: "lead", value: "999" },
  { action_type: "offsite_conversion.custom.999", value: String(form) },
];
const rate = (n) => [{ action_type: "outbound_click", value: String(n) }];
function fixture() {
  const rows = [
    {
      campaign_id: "1",
      campaign_name: "YOKE_Meta_v2_Legacy",
      spend: "100",
      reach: "80",
      unique_outbound_clicks_ctr: rate(2),
      actions: actions(2),
    },
    {
      campaign_id: "2",
      campaign_name: "YOKE_Meta_v2_New",
      spend: "50",
      reach: "60",
      unique_outbound_clicks_ctr: rate(4),
      actions: actions(3),
    },
    {
      campaign_id: "3",
      campaign_name: "YOKE_Meta_v3_WorkCost",
      spend: "200",
      reach: "90",
      unique_outbound_clicks_ctr: rate(1),
      actions: actions(500, 4),
    },
  ].map((r) => ({ ...r, date_start: "2026-11-09", date_stop: "2026-11-10" }));
  return {
    account: {
      id: "act_123",
      name: "Test",
      currency: "CAD",
      timezone_name: "America/Vancouver",
    },
    range: { from: "2026-11-09", to: "2026-11-10" },
    campaignId: null,
    campaigns: rows.map((r) => ({ id: r.campaign_id, name: r.campaign_name })),
    campaignTotals: rows,
    accountTotal: {
      spend: "350",
      reach: "100",
      unique_outbound_clicks_ctr: rate(1.5),
    },
    accountDaily: [
      {
        date_start: "2026-11-09",
        spend: "175",
        reach: "70",
        unique_outbound_clicks_ctr: rate(2),
      },
      {
        date_start: "2026-11-10",
        spend: "175",
        reach: "80",
        unique_outbound_clicks_ctr: rate(1),
      },
    ],
    campaignDaily: rows.map((r) => ({ ...r, date_start: "2026-11-09" })),
    yokeFormFill: {
      id: "999",
      actionType: "offsite_conversion.custom.999",
      metric: "actions",
    },
    warnings: [],
    source: "meta",
    previous: null,
    platforms: [],
    current: [],
    daily: [],
    adsets: [],
    ads: [],
    fetchedAt: "2026-11-11T16:00:00Z",
    previousRange: { from: "2026-11-07", to: "2026-11-08" },
  };
}
test("scoreboard keeps event definitions separate and calculates weighted CPL from spend/conversions", () => {
  const r = scoreboard(fixture());
  assert.equal(r.total.spend, 350);
  assert.equal(r.total.v2.conversions, 5);
  assert.equal(r.total.v2.cpl, 30);
  assert.equal(r.total.v3.conversions, 4);
  assert.equal(r.total.v3.cpl, 50);
  assert.deepEqual(
    r.campaigns.map((c) => c.id),
    ["3", "1", "2"],
  );
});
test("unique totals are provider aggregates, never summed reach or averaged CTR; daily retains its grain", () => {
  const r = scoreboard(fixture());
  assert.equal(r.total.reach, 100);
  assert.equal(r.total.uniqueOutboundCtr, 1.5);
  assert.deepEqual(
    r.daily.map((d) => d.reach),
    [80, 70],
  );
  assert.deepEqual(
    r.daily.map((d) => d.date),
    ["2026-11-10", "2026-11-09"],
  );
  assert.equal(
    uniqueOutboundCtr({
      unique_outbound_clicks_ctr: [{ action_type: "link_click", value: "90" }],
    }),
    null,
  );
});
test("unknown mapping and missing exact custom conversion stay unavailable; zero events never gives infinite CPL", () => {
  const d = fixture();
  d.yokeFormFill = null;
  d.campaignTotals[0].actions = [];
  d.campaigns.push({ id: "4", name: "Unclassified" });
  d.campaignTotals.push({
    campaign_id: "4",
    spend: "40",
    actions: actions(99, 99),
  });
  const r = scoreboard(d);
  assert.equal(r.campaigns.find((c) => c.id === "1").cpl, null);
  assert.equal(r.total.v3.conversions, null);
  assert.equal(r.total.v3.cpl, null);
  assert.equal(r.total.unmappedSpend, 40);
  assert.equal(campaignVersion("v2_v3_ambiguous"), "unmapped");
  assert.equal(campaignVersion("archive-v23"), "unmapped");
  d.accountTotal = {};
  assert.equal(scoreboard(d).total.spend, null);
  assert.equal(scoreboard(d).total.reach, null);
});

test("a successfully empty period has zero spend/reach and no CPL denominator", () => {
  const data = fixture();
  data.campaigns = [];
  data.campaignTotals = [];
  data.accountTotal = null;
  data.accountDaily = [];
  data.campaignDaily = [];
  const report = scoreboard(data);
  assert.equal(report.total.spend, 0);
  assert.equal(report.total.reach, 0);
  assert.equal(report.total.uniqueOutboundCtr, null);
  assert.equal(report.total.v2.cpl, null);
  assert.equal(report.total.v3.cpl, null);
  assert.ok(report.daily.every((day) => day.spend === 0 && day.reach === 0));
});
test("provider requests exact outbound fields and daily account/campaign totals; ambiguous custom name cannot select an event", async () => {
  const seen = [];
  const provider = async (u) => {
    const url = new URL(u);
    seen.push(url);
    if (url.pathname.endsWith("/act_123"))
      return Response.json({
        id: "act_123",
        name: "Test",
        currency: "CAD",
        timezone_name: "America/Vancouver",
      });
    if (url.pathname.endsWith("/customconversions"))
      return Response.json({
        data: [
          { id: "999", name: "YokeFormFill" },
          { id: "1000", name: "YokeFormFill" },
        ],
      });
    return Response.json({ data: [] });
  };
  const d = await loadMetaPerformance(
    { token: "private", accountId: "123", version: "v26.0" },
    { from: "2026-11-09", to: "2026-11-10" },
    null,
    provider,
  );
  assert.equal(d.yokeFormFill, null);
  assert.match(d.warnings.join(" "), /uniquely/);
  for (const level of ["account", "campaign"])
    assert.ok(
      seen.some(
        (u) =>
          u.searchParams.get("level") === level &&
          u.searchParams.get("time_increment") === "1" &&
          u.searchParams.get("fields").includes("unique_outbound_clicks_ctr"),
      ),
    );
});

test("named pixel YokeFormfill uses only the exact conversions field, independently of generic custom/Lead actions", async () => {
  const rate = [{ action_type: "outbound_click", value: "1.2" }];
  const row = {
    campaign_id: "3",
    campaign_name: "YOKE_v3_Work",
    date_start: "2026-11-10",
    date_stop: "2026-11-10",
    spend: "240",
    reach: "100",
    unique_outbound_clicks_ctr: rate,
    actions: [
      { action_type: "offsite_conversion.fb_pixel_custom", value: "88" },
      { action_type: "lead", value: "99" },
    ],
    conversions: [
      {
        action_type: "offsite_conversion.fb_pixel_custom.YokeFormfill",
        value: "2",
      },
      {
        action_type: "offsite_conversion.fb_pixel_custom.OtherForm",
        value: "50",
      },
    ],
  };
  const provider = async (u) => {
    const url = new URL(u);
    if (url.pathname.endsWith("/act_123"))
      return Response.json({
        id: "act_123",
        name: "Test",
        currency: "CAD",
        timezone_name: "America/Vancouver",
      });
    if (url.pathname.endsWith("/adsets"))
      return Response.json({
        data: [
          {
            id: "4",
            campaign_id: "3",
            name: "V3",
            promoted_object: {
              custom_event_type: "OTHER",
              custom_event_str: "YokeFormfill",
            },
          },
        ],
      });
    if (url.pathname.endsWith("/campaigns"))
      return Response.json({ data: [{ id: "3", name: "YOKE_v3_Work" }] });
    if (url.pathname.endsWith("/insights")) {
      assert.ok(
        url.searchParams.get("breakdowns") ||
          url.searchParams.get("fields").includes("conversions"),
      );
      return Response.json({ data: [row] });
    }
    return Response.json({ data: [] });
  };
  const data = await loadMetaPerformance(
    { token: "private", accountId: "123", version: "v26.0" },
    { from: "2026-11-10", to: "2026-11-10" },
    null,
    provider,
  );
  assert.equal(data.yokeFormFill.source, "meta_event");
  assert.equal(
    data.yokeFormFill.actionType,
    "offsite_conversion.fb_pixel_custom.YokeFormfill",
  );
  assert.equal(data.yokeFormFill.metric, "conversions");
  const report = scoreboard(data);
  assert.equal(report.total.v3.conversions, 2);
  assert.equal(report.total.v3.cpl, 120);
  assert.equal(report.daily[0].v3.conversions, 2);
  data.campaignTotals[0].conversions = [];
  assert.equal(scoreboard(data).total.v3.conversions, 0);
  assert.equal(scoreboard(data).total.v3.cpl, null);
});
