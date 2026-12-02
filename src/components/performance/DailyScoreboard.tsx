"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { csvCell, numeric, ratio, type Insight, type PerformanceData } from "@/lib/performance/model";
import { activeScoreboard, score, type CampaignScore } from "@/lib/performance/scoreboard";
import "./scoreboard.css";
import ScoreboardTrend from "./ScoreboardTrend";

const count = (n: number | null) =>
  n == null
    ? "—"
    : new Intl.NumberFormat("en-CA", { maximumFractionDigits: 1 }).format(n);
const percent = (n: number | null) => (n == null ? "—" : `${n.toFixed(2)}%`);
function download(name: string, rows: unknown[][]) {
  const url = URL.createObjectURL(
    new Blob(
      ["\uFEFF" + rows.map((row) => row.map(csvCell).join(",")).join("\r\n")],
      { type: "text/csv;charset=utf-8" },
    ),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

function CampaignAdSets({
  data,
  campaign,
  money,
}: {
  data: PerformanceData;
  campaign: CampaignScore;
  money: (value: number | null) => string;
}) {
  const [expandedSet, setExpandedSet] = useState("");
  const report = data.scoreboard;
  if (!report?.adSetTotals || report.adSetError) {
    return (
      <p className="score-asset-message" role="status">
        {report?.adSetError || "Ad set performance is unavailable. Refresh to try again."}
      </p>
    );
  }

  function rankByCpl(rows: Insight[], id: "adset_id" | "ad_id") {
    return rows.map((row) => ({ row, metrics: score(row, campaign.version, data) }))
      .sort((a, b) => {
        const aCpl = a.metrics.cpl ?? Infinity;
        const bCpl = b.metrics.cpl ?? Infinity;
        if (aCpl !== bCpl) return aCpl - bCpl;
        return b.metrics.spend - a.metrics.spend || (a.row[id] ?? "").localeCompare(b.row[id] ?? "");
      });
  }

  const adSets = rankByCpl(report.adSetTotals.filter((row) =>
    row.campaign_id === campaign.id && row.adset_id && numeric(row.spend) > 0
  ), "adset_id");
  const expandedAds = expandedSet
    ? rankByCpl(data.current.filter((row) =>
        row.campaign_id === campaign.id && row.adset_id === expandedSet && row.ad_id
      ), "ad_id")
    : [];
  const total = data.campaignTotals.find((row) => row.campaign_id === campaign.id);
  const conversionLabel = campaign.version === "v3" ? "Meta fills"
    : campaign.version === "v2" ? "ViewContent" : "Conversions";

  function metricCells(row: Insight, metrics: ReturnType<typeof score>) {
    const impressions = numeric(row.impressions);
    const clicks = numeric(row.inline_link_clicks);
    return (
      <>
        <td>{money(metrics.spend)}</td>
        <td>{count(impressions)}</td>
        <td>{count(clicks)}</td>
        <td>{percent(ratio(clicks * 100, impressions))}</td>
        <td>{money(ratio(metrics.spend, clicks))}</td>
        <td>{count(metrics.conversions)}</td>
        <td>{money(metrics.cpl)}</td>
      </>
    );
  }

  return (
    <table className="score-assets" aria-label={`Ad set performance for ${campaign.name}`}>
      <caption>{count(adSets.length)} ad {adSets.length === 1 ? "set" : "sets"} with spend</caption>
      <thead>
        <tr>
          <th scope="col">Ad set</th>
          <th scope="col">Spend ({data.account.currency})</th>
          <th scope="col">Impressions</th>
          <th scope="col">Link clicks</th>
          <th scope="col">Link CTR</th>
          <th scope="col">CPC</th>
          <th scope="col">{conversionLabel}</th>
          <th scope="col" aria-sort="ascending">{campaign.version === "v2" ? "Cost / ViewContent" : "CPL"} <span aria-hidden="true">↑</span></th>
        </tr>
      </thead>
      <tbody>
        {adSets.map(({ row, metrics }) => (
          <Fragment key={row.adset_id}>
            <tr className="score-adset-row">
              <th scope="row">
                <button
                  type="button"
                  className="score-name"
                  aria-expanded={expandedSet === row.adset_id}
                  onClick={() => setExpandedSet(expandedSet === row.adset_id ? "" : row.adset_id!)}
                >
                  <span aria-hidden="true" className="score-chevron" />
                  {row.adset_name || row.adset_id}
                </button>
                <small>{row.adset_id}</small>
              </th>
              {metricCells(row, metrics)}
            </tr>
            {expandedSet === row.adset_id && (
              report.assetError || !expandedAds.length ? (
                <tr><td colSpan={8} className="score-asset-message" role="status">
                  {report.assetError || "Meta returned no ads for this ad set in the selected dates."}
                </td></tr>
              ) : expandedAds.map(({ row: ad, metrics: adMetrics }) => (
                <tr key={ad.ad_id} className="score-ad-row">
                  <th scope="row">
                    {ad.ad_name || ad.ad_id}
                    <small>Ad {ad.ad_id}</small>
                  </th>
                  {metricCells(ad, adMetrics)}
                </tr>
              ))
            )}
          </Fragment>
        ))}
        {!adSets.length && (
          <tr><td colSpan={8} className="score-empty">No ad sets with spend in this period.</td></tr>
        )}
      </tbody>
      {total && (
        <tfoot>
          <tr>
            <th scope="row">Campaign total</th>
            {metricCells(total, campaign)}
          </tr>
        </tfoot>
      )}
    </table>
  );
}

export default function DailyScoreboard({
  data,
  campaign,
  setCampaign,
  expandedCampaign,
  setExpandedCampaign,
}: {
  data: PerformanceData;
  campaign: string;
  setCampaign: (id: string) => void;
  expandedCampaign: string;
  setExpandedCampaign: (id: string) => void;
}) {
  const report = useMemo(() => activeScoreboard(data), [data]);
  const selectedCampaign = report.campaigns.some((c) => c.id === campaign)
    ? campaign
    : "";
  useEffect(() => {
    if (campaign && !selectedCampaign) setCampaign("");
  }, [campaign, selectedCampaign, setCampaign]);
  const [search, setSearch] = useState("");
  const money = (n: number | null) =>
    n == null
      ? "—"
      : new Intl.NumberFormat("en-CA", {
          style: "currency",
          currency: data.account.currency,
          maximumFractionDigits: 2,
        }).format(n);
  const filtered = report.campaigns.filter(
    (c) =>
      (!selectedCampaign || c.id === selectedCampaign) &&
      `${c.name} ${c.id}`.toLowerCase().includes(search.toLowerCase()),
  );
  const exportCampaigns = () =>
    download(`yoke-scoreboard-${data.range.from}-${data.range.to}.csv`, [
      [
        "Campaign",
        "Spend",
        "CPL",
        "Reach",
        "Unique Outbound CTR (%)",
        "Conversions",
        "Conversion event",
        "Version",
        "Campaign ID",
        "Currency",
        "From",
        "To",
        "Account timezone",
        "Fetched at",
      ],
      ...filtered.map((c) => [
        c.name,
        c.spend,
        c.cpl,
        c.reach,
        c.uniqueOutboundCtr,
        c.conversions,
        c.event,
        c.version,
        c.id,
        data.account.currency,
        data.range.from,
        data.range.to,
        data.account.timezone_name,
        data.fetchedAt,
      ]),
    ]);
  return (
    <div className="daily-scoreboard">
      {data.source === "demo" ? (
        <p className="perf-warning">
          <b>Example data.</b> These are synthetic values, not live performance.
        </p>
      ) : null}
      {data.warnings.length ? (
        <div className="perf-warning" role="status">
          {data.warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
        </div>
      ) : null}
      <section className="score-cards" aria-label="Aggregate scoreboard">
        <article className="score-spend">
          <span>
            Spend <small>{data.account.currency}</small>
          </span>
          <strong>{money(report.total.spend)}</strong>
          <p>Active campaigns · selected dates</p>
        </article>
        <article>
          <span>CPL</span>
          <strong>{money(report.total.cpl)}</strong>
          <p>Blended cost per conversion</p>
        </article>
        <article>
          <span>Reach</span>
          <strong>{count(report.total.reach)}</strong>
          <p>Unique people · Meta total</p>
        </article>
        <article>
          <span>Unique Outbound CTR</span>
          <strong>{percent(report.total.uniqueOutboundCtr)}</strong>
          <p>Meta’s unique outbound rate</p>
        </article>
        <article>
          <span>Conversions</span>
          <strong>{count(report.total.conversions)}</strong>
          <p>Meta-attributed events</p>
        </article>
      </section>
      <p className="score-overview-note">
        Currently active campaigns only. Conversions combine V2 ViewContent and
        V3 YokeFormFill events; CPL is total spend divided by that combined
        total.
      </p>
      {report.unmapped ? (
        <p className="perf-warning">
          Some active campaigns need an event mapping. Combined conversions and
          CPL are unavailable until those definitions are connected.
        </p>
      ) : null}
      <ScoreboardTrend
        points={report.points}
        granularity={report.granularity}
        currency={data.account.currency}
        timezone={data.account.timezone_name}
        error={report.trendError}
      />
      <section
        className="perf-panel score-section"
        aria-labelledby="campaign-scoreboard-title"
      >
        <div className="perf-panel-head">
          <div>
            <span className="perf-eyebrow">CAMPAIGN SCOREBOARD</span>
            <h2 id="campaign-scoreboard-title">
              Spend first. Results in context.
            </h2>
          </div>
          <button className="btn" onClick={exportCampaigns}>
            Export campaigns ↓
          </button>
        </div>
        <div className="score-breakdown-filter">
          <label>
            Campaign breakdown
            <select
              aria-label="Scoreboard campaign scope"
              value={selectedCampaign}
              onChange={(e) => {
                const id = e.target.value;
                setCampaign(id);
                setExpandedCampaign(id);
                if (id) setSearch("");
              }}
            >
              <option value="">All campaigns</option>
              {report.campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <span>
            Filtering this table keeps the active-campaign overview unchanged.
          </span>
        </div>
        <label className="score-search">
          <span className="sr-only">Find a campaign</span>
          <input
            aria-label="Find a campaign"
            placeholder="Find a campaign by name or ID…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <div className="perf-table-wrap">
          <table
            className="score-table"
            aria-label="Campaign performance scoreboard"
          >
            <thead>
              <tr>
                <th scope="col">Campaign</th>
                <th scope="col" className="score-spend-column">
                  Spend
                </th>
                <th scope="col">CPL</th>
                <th scope="col">Reach</th>
                <th scope="col">Unique Outbound CTR</th>
                <th scope="col">Conversions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((c) => (
                <Fragment key={c.id}>
                  <tr className="score-campaign-row">
                    <th scope="row">
                      <button
                        className="score-name"
                        type="button"
                        aria-expanded={expandedCampaign === c.id}
                        aria-controls={expandedCampaign === c.id ? `score-assets-${c.id}` : undefined}
                        onClick={() => setExpandedCampaign(expandedCampaign === c.id ? "" : c.id)}
                      >
                        <span aria-hidden="true" className="score-chevron" />
                        {c.name}
                      </button>
                      <small>
                        {c.id} · {c.status.replaceAll("_", " ")}
                      </small>
                      <span className={`score-event ${c.version}`}>
                        {c.version === "unmapped"
                          ? c.event
                          : `${c.version.toUpperCase()} · ${c.event}`}
                      </span>
                    </th>
                    <td className="score-spend-column">{money(c.spend)}</td>
                    <td>{money(c.cpl)}</td>
                    <td>{count(c.reach)}</td>
                    <td>{percent(c.uniqueOutboundCtr)}</td>
                    <td>
                      {count(c.conversions)}
                      <small>{c.event}</small>
                    </td>
                  </tr>
                  {expandedCampaign === c.id && (
                    <tr id={`score-assets-${c.id}`}>
                      <td className="score-assets-cell" colSpan={6}>
                        <CampaignAdSets data={data} campaign={c} money={money} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
              {!filtered.length ? (
                <tr>
                  <td colSpan={6} className="score-empty">
                    {report.campaigns.length
                      ? "No matching campaigns with spend. Try another name or date range."
                      : "No campaign spend in this period."}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <p className="score-note">
          Only campaigns with spend in the selected period are shown, highest
          first. V2/V3 labels use campaign-name version tokens; unclassified
          campaigns remain visible. A dash means unavailable or no conversion
          denominator.
        </p>
      </section>
      <details className="score-definitions">
        <summary>Metric definitions & data sources</summary>
        <dl>
          <dt>Spend</dt>
          <dd>
            Meta-reported spend in {data.account.currency}. Dates follow the ad
            account’s timezone.
          </dd>
          <dt>CPL & conversions</dt>
          <dd>
            V2: spend ÷ Meta-attributed ViewContent events. V3: spend ÷ the
            exact named YokeFormFill event
            {data.yokeFormFill
              ? ` (${data.yokeFormFill.name})`
              : " — definition not connected"}
            . Other Lead/custom-event aliases are not added. Zero conversions
            gives no CPL. The overview combines both event definitions into one
            total and one blended CPL; campaign rows keep their individual
            definition.
          </dd>
          <dt>Reach & Unique Outbound CTR</dt>
          <dd>
            Read directly from Meta at the selected account/campaign and date
            grain. The overview uses the current active-campaign set, including
            in historical ranges. Campaign/day reach is never summed into unique
            account/period reach; rates are never averaged.
          </dd>
          <dt>Attribution & CRM</dt>
          <dd>
            Meta’s ad-set attribution settings apply; dates use impression time,
            so recent conversions may be revised. ViewContent is a V2 proxy, not
            a verified person. HubSpot captures are not added to Meta events.
            CRM reconciliation can be connected separately without counting the
            same capture twice.
          </dd>
        </dl>
      </details>
    </div>
  );
}
