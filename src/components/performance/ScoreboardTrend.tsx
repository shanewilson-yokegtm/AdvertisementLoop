"use client";

import { useEffect, useRef, useState } from "react";
import type { AggregateScore, TrendPoint } from "@/lib/performance/scoreboard";

const metrics: {
  key: keyof AggregateScore;
  label: string;
  format: "money" | "count" | "percent";
}[] = [
  { key: "spend", label: "Spend", format: "money" },
  { key: "cpl", label: "CPL", format: "money" },
  { key: "reach", label: "Reach", format: "count" },
  { key: "uniqueOutboundCtr", label: "Unique Outbound CTR", format: "percent" },
  { key: "conversions", label: "Conversions", format: "count" },
];
const dateLabel = (day: string) =>
  new Date(day + "T12:00:00Z").toLocaleDateString("en-CA", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

export default function ScoreboardTrend({
  points,
  granularity,
  currency,
  timezone,
  error,
}: {
  points: TrendPoint[];
  granularity: "hour" | "day" | "week";
  currency: string;
  timezone: string;
  error: string | null;
}) {
  const container = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(1000);
  useEffect(() => {
    if (!container.current) return;
    const observer = new ResizeObserver((entries) =>
      setWidth(Math.max(260, entries[0].contentRect.width)),
    );
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  const [choice, setChoice] = useState<keyof AggregateScore>("spend");
  const [inspected, setInspected] = useState<number | null>(null);
  const metric = metrics.find(
    (m) => m.key === (granularity === "hour" ? "spend" : choice),
  )!;
  const format = (value: number | null) =>
    value == null
      ? "—"
      : metric.format === "money"
        ? new Intl.NumberFormat("en-CA", {
            style: "currency",
            currency,
            maximumFractionDigits: 2,
          }).format(value)
        : metric.format === "percent"
          ? value.toFixed(2) + "%"
          : new Intl.NumberFormat("en-CA", { maximumFractionDigits: 1 }).format(
              value,
            );
  const label = (p: TrendPoint) =>
    p.hour != null
      ? p.key
      : p.from === p.to
        ? dateLabel(p.from)
        : `${dateLabel(p.from)} – ${dateLabel(p.to)}`;
  const latest = points.findLastIndex((p) => p[metric.key] != null);
  const selected =
    inspected == null ? latest : Math.min(inspected, points.length - 1);
  const point = points[selected];
  const max = Math.max(1, ...points.map((p) => p[metric.key] ?? 0));
  const height = width < 600 ? 240 : 300,
    left = width < 600 ? 70 : 88,
    right = 24,
    top = 24,
    bottom = 48;
  const x = (i: number) =>
    left +
    (points.length > 1 ? i / (points.length - 1) : 0.5) *
      (width - left - right);
  const y = (value: number) =>
    top + (1 - value / max) * (height - top - bottom);
  let connected = false;
  const line = points
    .map((p, i) => {
      const value = p[metric.key];
      if (value == null) {
        connected = false;
        return "";
      }
      const command = connected ? "L" : "M";
      connected = true;
      return `${command}${x(i)},${y(value)}`;
    })
    .join(" ");
  const tickCount = Math.min(points.length, width < 600 ? 3 : 7);
  const ticks = [
    ...new Set(
      Array.from({ length: tickCount }, (_, i) =>
        Math.round((i * (points.length - 1)) / Math.max(1, tickCount - 1)),
      ),
    ),
  ];
  return (
    <section
      ref={container}
      className="perf-panel score-trend"
      aria-labelledby="score-trend-title"
    >
      <div className="perf-panel-head">
        <div>
          <span className="perf-eyebrow">SELECTED PERIOD</span>
          <h2 id="score-trend-title">Performance over time.</h2>
        </div>
        <span className="score-grain">
          {granularity === "week"
            ? "Weekly"
            : granularity === "hour"
              ? "Hourly"
              : "Daily"}{" "}
          · {timezone}
        </span>
      </div>
      <div className="score-trend-tabs" role="group" aria-label="Trend metric">
        {metrics.map((m) => (
          <button
            key={m.key}
            aria-pressed={metric.key === m.key}
            disabled={granularity === "hour" && m.key !== "spend"}
            onClick={() => {
              setChoice(m.key);
              setInspected(null);
            }}
          >
            {m.label}
          </button>
        ))}
      </div>
      {error ? (
        <p className="perf-warning" role="status">
          {error}
        </p>
      ) : !points.length ? (
        <p className="score-note">
          The trend is unavailable for this report. Refresh to try again.
        </p>
      ) : (
        <>
          <div className="score-trend-readout" aria-live="polite">
            <strong>{format(point?.[metric.key] ?? null)}</strong>
            <span>
              {point ? label(point) : "No values available"} · {metric.label}
            </span>
          </div>
          <div className="score-plot-wrap">
            <svg
              viewBox={`0 0 ${width} ${height}`}
              role="img"
              aria-label={`${metric.label} over time, ${granularity === "week" ? "weekly" : granularity === "hour" ? "hourly" : "daily"} intervals`}
              onPointerMove={(e) => {
                const box = e.currentTarget.getBoundingClientRect();
                const px = ((e.clientX - box.left) / box.width) * width;
                setInspected(
                  Math.max(
                    0,
                    Math.min(
                      points.length - 1,
                      Math.round(
                        ((px - left) / (width - left - right)) *
                          (points.length - 1),
                      ),
                    ),
                  ),
                );
              }}
              onPointerLeave={() => setInspected(null)}
            >
              <title>{metric.label} across campaigns with spend or conversions in the selected period</title>
              {[0, 1, 2, 3, 4].map((t) => (
                <g key={t}>
                  <line
                    x1={left}
                    x2={width - right}
                    y1={y((max * t) / 4)}
                    y2={y((max * t) / 4)}
                    className="score-gridline"
                  />
                  <text x={left - 14} y={y((max * t) / 4) + 4} textAnchor="end">
                    {format((max * t) / 4)}
                  </text>
                </g>
              ))}
              <path d={line} fill="none" className="score-trend-line" />
              {points.filter((p) => p[metric.key] != null).length === 1
                ? points.map((p, i) =>
                    p[metric.key] == null ? null : (
                      <circle
                        key={p.key}
                        cx={x(i)}
                        cy={y(p[metric.key]!)}
                        r="4"
                        className="score-trend-dot"
                      />
                    ),
                  )
                : null}
              {point && point[metric.key] != null ? (
                <g>
                  <line
                    x1={x(selected)}
                    x2={x(selected)}
                    y1={top}
                    y2={height - bottom}
                    className="score-crosshair"
                  />
                  <circle
                    cx={x(selected)}
                    cy={y(point[metric.key]!)}
                    r="5"
                    className="score-trend-dot"
                  />
                </g>
              ) : null}
              {ticks.map((i) => (
                <text key={i} x={x(i)} y={height - 16} textAnchor="middle">
                  {points[i].hour != null
                    ? points[i].key
                    : dateLabel(points[i].from)}
                </text>
              ))}
            </svg>
          </div>
          <label className="score-inspect">
            Inspect{" "}
            {granularity === "week"
              ? "week"
              : granularity === "hour"
                ? "hour"
                : "day"}
            <input
              aria-label="Inspect trend interval"
              type="range"
              min="0"
              max={Math.max(0, points.length - 1)}
              value={Math.max(0, selected)}
              onChange={(e) => setInspected(Number(e.target.value))}
            />
          </label>
          <p className="score-note">
            {granularity === "hour"
              ? "Hourly spend in the ad account’s timezone. The current hour is partial; future hours remain blank. Other metrics are available in the total row above."
              : granularity === "week"
                ? "Each point covers a seven-day interval. The final interval may be partial. Reach and CTR are reported by Meta for each interval."
                : "Each point is one day. Today, when included, is partial. Reach and CTR are reported by Meta for each day."}
          </p>
        </>
      )}
    </section>
  );
}
