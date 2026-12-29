import { getChartTheme } from "@/lib/chart-theme";
import { SESSION, clockOf, withGaps, type LivePoint } from "@/lib/niftyIntraday";
import { CALL, DASH, PUT, level, ratio, signed } from "./format";

/** One plot of a stacked chart: its own y axis, so no chart has two scales. */
export interface Pane {
  title: string;
  height: number;
  format: (v: number) => string;
  series: { name: string; color: string; data: unknown[]; step?: boolean; dashed?: boolean; quiet?: boolean; label?: boolean }[];
}

const HEAD = 28;
const GAP = 24;
const LEGEND = 36;

export const chartHeight = (panes: Pane[]) => LEGEND + panes.reduce((a, p) => a + p.height + HEAD + GAP, 8);

/** A lone reading has no line to show it, so it gets a dot. */
export function dotted(data: [number, number | null][]) {
  return data.map((point, i) => {
    const alone = point[1] !== null && data[i - 1]?.[1] == null && data[i + 1]?.[1] == null;
    return { value: point, symbol: alone ? "circle" : "none", symbolSize: 8 };
  });
}

/** Panes stacked over one x axis with a shared crosshair and tooltip. */
export function stacked(panes: Pane[], x: object, legend: string[], xLabel: (v: number | string) => string) {
  const theme = getChartTheme();
  let top = LEGEND;
  const tops = panes.map((p) => {
    const at = top;
    top += p.height + HEAD + GAP;
    return at;
  });
  const formats = new Map(panes.flatMap((p) => p.series.map((s) => [s.name, p.format] as const)));
  return {
    animation: false,
    textStyle: { fontFamily: "inherit" },
    legend: { data: legend, top: 0, left: 0, icon: "roundRect", itemWidth: 14, itemHeight: 4, textStyle: { color: theme.textColor } },
    title: panes.map((p, i) => ({ text: p.title, top: tops[i], left: 0, textStyle: { color: theme.tooltipText, fontSize: 12, fontWeight: 500 } })),
    grid: panes.map((p, i) => ({ top: tops[i] + HEAD, height: p.height, left: 56, right: 44 })),
    axisPointer: { link: [{ xAxisIndex: "all" }] },
    tooltip: {
      trigger: "axis",
      confine: true,
      backgroundColor: theme.tooltipBg,
      borderColor: theme.tooltipBorder,
      textStyle: { color: theme.tooltipText, fontSize: 12 },
      formatter: (params: { axisValue: number | string; marker: string; seriesName: string; value: unknown }[]) => {
        const rows = params.map((p) => {
          const v = Array.isArray(p.value) ? p.value[1] : p.value;
          return `${p.marker}${p.seriesName} <b>${typeof v === "number" ? formats.get(p.seriesName)!(v) : DASH}</b>`;
        });
        return params.length ? [`<b>${xLabel(params[0].axisValue)}</b>`, ...rows].join("<br/>") : "";
      },
    },
    xAxis: panes.map((_, i) => ({
      ...x,
      gridIndex: i,
      axisLine: { lineStyle: { color: theme.axisColor } },
      axisTick: { show: false },
      axisLabel: { color: theme.textColor, fontSize: 11, formatter: xLabel, hideOverlap: true },
      splitLine: { show: false },
    })),
    yAxis: panes.map((p, i) => ({
      type: "value",
      gridIndex: i,
      scale: true,
      splitNumber: 3,
      axisLabel: { color: theme.textColor, fontSize: 11, formatter: p.format },
      splitLine: { lineStyle: { color: theme.gridColor } },
    })),
    series: panes.flatMap((p, i) =>
      p.series.map((s) => ({
        id: `${i}-${s.name}`,
        name: s.name,
        type: "line",
        xAxisIndex: i,
        yAxisIndex: i,
        data: s.data,
        step: s.step ? "end" : false,
        showSymbol: true,
        symbol: "none",
        connectNulls: false,
        // Lines that colour alone cannot tell apart carry their name at the end.
        endLabel: { show: !!s.label, formatter: "{a}", color: theme.textColor, fontSize: 10 },
        z: s.quiet ? 1 : 3,
        itemStyle: { color: s.color },
        lineStyle: { color: s.color, width: s.quiet ? 1.5 : 2, type: s.dashed ? "dashed" : "solid" },
      })),
    ),
  };
}

function ink() {
  const theme = getChartTheme();
  return { main: theme.tooltipText, quiet: theme.textColor };
}

export const formats = { level: (v: number) => level(v), ratio: (v: number) => ratio(v), oi: (v: number) => signed(v) };

/** Today: levels, put/call ratio, straddle and open-interest change, minute by minute. */
export function todayChart(points: LivePoint[]) {
  const { main, quiet } = ink();
  const line = (key: Parameters<typeof withGaps>[1]) => dotted(withGaps(points, key));
  const panes: Pane[] = [
    {
      title: "Nifty with walls and max pain",
      height: 220,
      format: formats.level,
      series: [
        { name: "Spot", color: main, data: line("spot") },
        { name: "Call wall", color: CALL, data: line("call_wall"), step: true },
        { name: "Put wall", color: PUT, data: line("put_wall"), step: true },
        { name: "Max pain", color: quiet, data: line("max_pain"), step: true, dashed: true },
      ],
    },
    { title: "Put/call ratio (open interest)", height: 100, format: formats.ratio, series: [{ name: "PCR", color: main, data: line("pcr") }] },
    { title: "At-the-money straddle, points", height: 100, format: formats.level, series: [{ name: "Straddle", color: main, data: line("straddle") }] },
    {
      title: "Open interest change since last close, contracts",
      height: 130,
      format: formats.oi,
      series: [
        { name: "Calls", color: CALL, data: line("ce_oi_change") },
        { name: "Puts", color: PUT, data: line("pe_oi_change") },
      ],
    },
  ];
  const option = stacked(
    panes,
    { type: "value", min: SESSION.open, max: SESSION.close, interval: 75 },
    ["Spot", "Call wall", "Put wall", "Max pain", "Calls", "Puts"],
    (v) => clockOf(Number(v)),
  );
  return { option, height: chartHeight(panes) };
}
