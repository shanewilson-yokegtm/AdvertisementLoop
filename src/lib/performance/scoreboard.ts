import {
  dayCount,
  numeric,
  ratio,
  resultCount,
  shiftDay,
  type Campaign,
  type Insight,
  type PerformanceData,
} from "./model";

export type CampaignVersion = "v2" | "v3" | "unmapped";
export type Score = {
  spend: number;
  cpl: number | null;
  reach: number | null;
  uniqueOutboundCtr: number | null;
  conversions: number | null;
};
export type CampaignScore = Score & {
  id: string;
  name: string;
  version: CampaignVersion;
  event: string;
  status: string;
};

export function campaignVersion(name: string): CampaignVersion {
  const v2 = /(?:^|[^a-z0-9])v2(?:[^a-z0-9]|$)/i.test(name);
  const v3 = /(?:^|[^a-z0-9])v3(?:[^a-z0-9]|$)/i.test(name);
  return v2 === v3 ? "unmapped" : v2 ? "v2" : "v3";
}

function optionalNumber(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Read only Meta's outbound metric, not all clicks, link clicks or an average of rates. */
export function uniqueOutboundCtr(row?: Insight | null): number | null {
  return optionalNumber(
    row?.unique_outbound_clicks_ctr?.find(
      (a) => a.action_type === "outbound_click",
    )?.value,
  );
}

export function score(
  row: Insight | undefined | null,
  version: CampaignVersion,
  data: Pick<PerformanceData, "yokeFormFill">,
): Score {
  const spend = numeric(row?.spend);
  const conversions =
    version === "v2"
      ? resultCount(row?.actions, "view_content")
      : version === "v3" && data.yokeFormFill
        ? numeric(
            row?.[data.yokeFormFill.metric]?.find(
              (a) => a.action_type === data.yokeFormFill!.actionType,
            )?.value,
          )
        : null;
  return {
    spend,
    cpl: conversions == null ? null : ratio(spend, conversions),
    reach: row ? optionalNumber(row.reach) : 0,
    uniqueOutboundCtr: uniqueOutboundCtr(row),
    conversions,
  };
}

export function hasReportActivity(metrics: Pick<Score, "spend" | "conversions">) {
  return metrics.spend > 0 || (metrics.conversions ?? 0) > 0;
}

export function campaignScores(
  data: PerformanceData,
  rows = data.campaignTotals,
): CampaignScore[] {
  const inventory = new Map<string, Campaign>();
  for (const c of data.campaigns)
    if (!data.campaignId || c.id === data.campaignId) inventory.set(c.id, c);
  for (const row of rows)
    if (row.campaign_id && !inventory.has(row.campaign_id))
      inventory.set(row.campaign_id, {
        id: row.campaign_id,
        name: row.campaign_name || row.campaign_id,
      });
  return [...inventory.values()]
    .map((c) => {
      const version = campaignVersion(c.name);
      return {
        id: c.id,
        name: c.name,
        status: c.effective_status || c.status || "UNKNOWN",
        version,
        event:
          version === "v2"
            ? "ViewContent"
            : version === "v3"
              ? "YokeFormFill"
              : "Needs event mapping",
        ...score(
          rows.find((r) => r.campaign_id === c.id),
          version,
          data,
        ),
      };
    })
    .sort((a, b) => b.spend - a.spend || a.name.localeCompare(b.name));
}

/** Events/spend are additive within one definition. Unique reach and CTR never are. */
export function conversionTotals(rows: CampaignScore[], version: "v2" | "v3") {
  const matching = rows.filter((r) => r.version === version);
  const spend = matching.reduce((n, r) => n + r.spend, 0);
  const conversions = matching.some((r) => r.conversions == null)
    ? null
    : matching.reduce((n, r) => n + (r.conversions ?? 0), 0);
  return {
    spend,
    conversions,
    cpl: conversions == null ? null : ratio(spend, conversions),
    campaigns: matching.length,
  };
}

export function scoreboard(data: PerformanceData) {
  const campaigns = campaignScores(data);
  const summary = (rows: CampaignScore[], account?: Insight | null) => ({
    spend: account == null ? null : optionalNumber(account.spend),
    reach: account == null ? null : optionalNumber(account.reach),
    uniqueOutboundCtr: uniqueOutboundCtr(account),
    v2: conversionTotals(rows, "v2"),
    v3: conversionTotals(rows, "v3"),
    unmappedSpend: rows
      .filter((r) => r.version === "unmapped")
      .reduce((n, r) => n + r.spend, 0),
  });
  const daily =
    data.accountDaily && data.campaignDaily
      ? Array.from({ length: dayCount(data.range) }, (_, i) => {
          const date = shiftDay(data.range.from, i);
          const account = data.accountDaily!.find((r) => r.date_start === date);
          const rows = campaignScores(
            data,
            data.campaignDaily!.filter((r) => r.date_start === date),
          );
          // Successfully queried empty days mean no delivery. Missing fields in returned rows remain missing.
          return {
            date,
            ...summary(
              rows,
              account ?? {
                date_start: date,
                date_stop: date,
                spend: "0",
                reach: "0",
              },
            ),
          };
        }).reverse()
      : null;
  return {
    campaigns,
    total: summary(
      campaigns,
      data.accountTotal ?? {
        date_start: data.range.from,
        date_stop: data.range.to,
        spend: "0",
        reach: "0",
      },
    ),
    daily,
  };
}

export type AggregateScore = Omit<Score, "spend"> & { spend: number | null };
export type TrendPoint = AggregateScore & {
  key: string;
  from: string;
  to: string;
  hour?: number;
  future: boolean;
};

/** Blended event total requested for the overview. Campaign rows retain the event definition. */
function combined(
  rows: Score[],
  account: Insight | null,
): AggregateScore {
  const conversions = rows.some((r) => r.conversions == null)
    ? null
    : rows.reduce((n, r) => n + (r.conversions ?? 0), 0);
  const spend = account ? optionalNumber(account.spend) : 0;
  return {
    spend,
    conversions,
    cpl:
      spend == null || conversions == null ? null : ratio(spend, conversions),
    reach: account ? optionalNumber(account.reach) : 0,
    uniqueOutboundCtr: uniqueOutboundCtr(account),
  };
}

export function periodScoreboard(data: PerformanceData) {
  const campaigns = campaignScores(data).filter(hasReportActivity),
    config = data.scoreboard;
  const versions = new Map(campaigns.map((c) => [c.id, c.version]));
  const unavailable: AggregateScore = {
    spend: null,
    cpl: null,
    reach: null,
    uniqueOutboundCtr: null,
    conversions: null,
  };
  const total = config ? combined(campaigns, data.accountTotal) : unavailable;
  const points: TrendPoint[] = [];
  if (config && !config.trendError) {
    const step = config.granularity === "week" ? 7 : 1;
    const length =
      config.granularity === "hour"
        ? 24
        : Math.ceil(dayCount(data.range) / step);
    for (let i = 0; i < length; i++) {
      const from =
        config.granularity === "hour"
          ? data.range.from
          : shiftDay(data.range.from, i * step);
      const to =
        config.granularity === "hour"
          ? from
          : [shiftDay(from, step - 1), data.range.to].sort()[0];
      const hour = config.granularity === "hour" ? i : undefined;
      const matches = (row: Insight) =>
        hour == null
          ? row.date_start === from
          : Number(
              row.hourly_stats_aggregated_by_advertiser_time_zone?.match(
                /^(\d{2}):/,
              )?.[1] ?? -1,
            ) === hour;
      const future = hour != null && hour > config.currentHour;
      const intervalScores = config.campaignSeries.filter(matches).flatMap((row) => {
        const version = row.campaign_id && versions.get(row.campaign_id);
        return version ? [score(row, version, data)] : [];
      });
      let value = future
        ? unavailable
        : combined(
            intervalScores,
            config.accountSeries.find(matches) || null,
          );
      // Meta hourly reports are used for spend only. Unsupported unique/conversion fields are not zeros.
      if (hour != null)
        value = {
          ...value,
          cpl: null,
          conversions: null,
          reach: null,
          uniqueOutboundCtr: null,
        };
      points.push({
        ...value,
        key: hour == null ? from : String(hour).padStart(2, "0") + ":00",
        from,
        to,
        hour,
        future,
      });
    }
  }
  return {
    campaigns,
    total,
    points,
    granularity: config?.granularity || "day",
    trendError: config?.trendError || null,
    unmapped: campaigns.some((c) => c.conversions == null),
  };
}
