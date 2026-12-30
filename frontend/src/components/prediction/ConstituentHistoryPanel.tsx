import { useEffect, useMemo, useRef, useState } from "react";
import { initEChart } from "@/lib/echarts";
import { getChartTheme } from "@/lib/chart-theme";
import { useDarkMode } from "@/hooks/useDarkMode";
import { api, type ConstituentHistoryPoint } from "@/lib/api";

interface Props {
  symbol: string;
  days?: number;
}

export function ConstituentHistoryPanel({ symbol, days = 90 }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const { dark } = useDarkMode();
  const [points, setPoints] = useState<ConstituentHistoryPoint[]>([]);
  const [snapshotCount, setSnapshotCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void api
      .getConstituentHistory(symbol, days)
      .then((res) => {
        if (cancelled) return;
        setPoints(res.points ?? []);
        setSnapshotCount(res.snapshot_count ?? 0);
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message || "Failed to load history");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [symbol, days]);

  const dates = useMemo(() => points.map((p) => p.date), [points]);
  const sentiment = useMemo(
    () => points.map((p) => (p.sentiment_score != null ? p.sentiment_score : null)),
    [points],
  );
  const hasSentiment = sentiment.some((v) => v != null);

  useEffect(() => {
    if (!ref.current || !hasSentiment) return;
    const theme = getChartTheme();
    const chart = initEChart(ref.current, undefined, { renderer: "canvas" });
    chart.setOption({
      backgroundColor: "transparent",
      grid: { left: 40, right: 12, top: 24, bottom: 28 },
      tooltip: {
        trigger: "axis",
        backgroundColor: theme.tooltipBg,
        borderColor: theme.tooltipBorder,
        textStyle: { color: theme.tooltipText, fontSize: 11 },
      },
      legend: {
        data: ["Sentiment"],
        textStyle: { color: theme.textColor, fontSize: 10 },
        top: 0,
      },
      xAxis: {
        type: "category",
        data: dates,
        axisLabel: { color: theme.textColor, fontSize: 9, rotate: dates.length > 14 ? 35 : 0 },
        axisLine: { lineStyle: { color: theme.axisColor } },
      },
      yAxis: {
        type: "value",
        name: "Sentiment",
        nameTextStyle: { color: theme.textColor, fontSize: 9 },
        axisLabel: { color: theme.textColor, fontSize: 9 },
        splitLine: { lineStyle: { color: theme.gridColor } },
      },
      series: [
        {
          name: "Sentiment",
          type: "line",
          data: sentiment,
          smooth: true,
          symbol: "circle",
          symbolSize: 4,
          lineStyle: { width: 2, color: theme.infoColor },
          itemStyle: { color: theme.infoColor },
        },
      ],
    });
    const onResize = () => chart.resize();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      chart.dispose();
    };
  }, [dates, sentiment, hasSentiment, dark]);

  if (loading) {
    return <p className="text-[10px] text-muted-foreground">Loading {symbol} history…</p>;
  }
  if (error) {
    return <p className="text-[10px] text-red-600 dark:text-red-400">{error}</p>;
  }
  if (!hasSentiment) {
    return (
      <p className="text-[10px] text-muted-foreground">
        No archived research sentiment for {symbol} in this window. Daily archives build after each snapshot run.
      </p>
    );
  }

  return (
    <div className="space-y-1">
      <p className="text-[10px] text-muted-foreground">
        {snapshotCount} archived research day{snapshotCount === 1 ? "" : "s"}
      </p>
      <div ref={ref} className="h-[160px] w-full" />
      <p className="text-[9px] text-muted-foreground">Sentiment from archived company research.</p>
    </div>
  );
}
