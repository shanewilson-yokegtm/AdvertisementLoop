import {
  dateInZone,
  numeric,
  previousRange,
  validateRange,
  type AdSet,
  type Campaign,
  type Insight,
  type PerformanceData,
  type Period,
} from "../performance/model";
import {
  graphReader,
  MetaReportingError,
  resolveYokeFormFill,
  type Config,
} from "./meta-reporting";

/** The overview and trend always use the same current-active campaign set.
 * Campaign inventory below remains account-wide, independent of the overview. */
export async function loadMetaScoreboard(
  config: Config,
  requested: Period,
  allTime = false,
  fetcher: typeof fetch = fetch,
): Promise<PerformanceData> {
  const graph = graphReader(config, fetcher),
    accountPath = `act_${config.accountId}`;
  const [account, campaigns, metadata] = await Promise.all([
    graph.get<PerformanceData["account"]>(accountPath, {
      fields: "id,name,currency,timezone_name",
    }),
    // Required: a failed status read must never masquerade as zero active campaigns.
    graph.pages<Campaign>(`${accountPath}/campaigns`, {
      fields: "id,name,status,effective_status,start_time",
    }),
    Promise.allSettled([
      graph.pages<AdSet>(`${accountPath}/adsets`, {
        fields: "id,name,campaign_id,promoted_object",
      }),
      graph.pages<{ id: string; name: string }>(
        `${accountPath}/customconversions`,
        { fields: "id,name" },
      ),
    ]),
  ]);
  const today = dateInZone(new Date(), account.timezone_name);
  let activeCampaignIds = campaigns
    .filter((c) => (c.effective_status || c.status) === "ACTIVE")
    .map((c) => c.id);
  const common = {
    use_unified_attribution_setting: "true",
    action_report_time: "impression",
  };
  const activeFilter = {
    filtering: JSON.stringify([
      { field: "campaign.id", operator: "IN", value: activeCampaignIds },
    ]),
  };
  let range = requested;
  if (allTime) {
    // Start at the earliest available delivery week, rather than plotting years before the account ran ads.
    const history = !activeCampaignIds.length
      ? []
      : await graph.pages<Insight>(`${accountPath}/insights`, {
          ...common,
          ...activeFilter,
          level: "account",
          fields: "date_start,date_stop,spend,impressions",
          date_preset: "maximum",
          time_increment: "7",
        });
    range = {
      from:
        history
          .filter(
            (row) =>
              Number(row.spend || 0) > 0 || Number(row.impressions || 0) > 0,
          )
          .map((row) => row.date_start)
          .sort()[0] || today,
      to: today,
    };
  } else {
    try {
      validateRange(range, today);
    } catch (e) {
      throw new MetaReportingError("invalid", (e as Error).message, 400);
    }
  }
  const granularity = allTime
    ? "week"
    : range.from === today && range.to === today
      ? "hour"
      : "day";
  const period = {
    time_range: JSON.stringify({ since: range.from, until: range.to }),
  };
  const fields =
    "date_start,date_stop,campaign_id,campaign_name,spend,reach,unique_outbound_clicks_ctr,actions,conversions";
  const query = (
    level: string,
    active: boolean,
    extra: Record<string, string> = {},
  ) => {
    if (active && !activeCampaignIds.length)
      return Promise.resolve([] as Insight[]);
    return graph.pages<Insight>(`${accountPath}/insights`, {
      ...common,
      ...period,
      fields,
      level,
      ...(active ? activeFilter : {}),
      ...extra,
    });
  };
  const interval: Record<string, string> =
    granularity === "hour"
      ? {
          fields: "date_start,date_stop,spend",
          breakdowns: "hourly_stats_aggregated_by_advertiser_time_zone",
        }
      : { time_increment: granularity === "week" ? "7" : "1" };
  // Spend in this exact period determines membership. Resolve it before requesting
  // deduplicated aggregates, so zero-spend inventory cannot affect any overview metric.
  const campaignTotals = (await query("campaign", false)).filter(
    (row) => numeric(row.spend) > 0,
  );
  const spendingIds = new Set(campaignTotals.map((row) => row.campaign_id));
  activeCampaignIds = activeCampaignIds.filter((id) => spendingIds.has(id));
  activeFilter.filtering = JSON.stringify([
    { field: "campaign.id", operator: "IN", value: activeCampaignIds },
  ]);
  const [total, trend] = await Promise.all([
    query("account", true),
    Promise.allSettled([
      query("account", true, interval),
      granularity === "hour"
        ? Promise.resolve([] as Insight[])
        : query("campaign", true, interval),
    ]),
  ]);
  const adsets = metadata[0].status === "fulfilled" ? metadata[0].value : [];
  const custom = metadata[1].status === "fulfilled" ? metadata[1].value : [];
  const accountSeries = trend[0].status === "fulfilled" ? trend[0].value : [];
  const campaignSeries = trend[1].status === "fulfilled" ? trend[1].value : [];
  const yokeFormFill = resolveYokeFormFill(
    custom,
    adsets,
    [...campaignTotals, ...campaignSeries],
    config.yokeFormFillConversionId,
  );
  const warnings = yokeFormFill
    ? []
    : [
        "YokeFormFill could not be identified uniquely. Conversion totals that need this event are unavailable.",
      ];
  const failed = trend.find((r) => r.status === "rejected");
  const trendError =
    failed?.status === "rejected"
      ? `The trend could not be loaded. ${failed.reason instanceof MetaReportingError ? failed.reason.message : "Refresh to try again."}`
      : null;
  const fetchedAt = new Date().toISOString();
  const currentHour = Number(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: account.timezone_name,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(new Date(fetchedAt)),
  );
  return {
    account,
    range,
    previousRange: previousRange(range),
    fetchedAt,
    warnings,
    campaigns,
    adsets,
    ads: [],
    current: [],
    daily: [],
    previous: null,
    platforms: [],
    campaignId: null,
    source: "meta",
    accountTotal: total[0] || null,
    campaignTotals,
    yokeFormFill,
    scoreboard: {
      activeCampaignIds,
      activeTotal: total[0] || null,
      accountSeries,
      campaignSeries,
      granularity,
      allTime,
      currentHour,
      trendError,
    },
  };
}
