import { useEffect, useRef } from "react";
import { initEChart } from "@/lib/echarts";

/** One ECharts instance that follows its box and takes each new option in place (no flash on a poll). */
export function EChart({ option, height, label }: { option: Record<string, unknown>; height: number; label: string }) {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<ReturnType<typeof initEChart> | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const instance = initEChart(el);
    chart.current = instance;
    const observer = new ResizeObserver(() => instance.resize());
    observer.observe(el);
    return () => {
      observer.disconnect();
      instance.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    chart.current?.setOption(option, { replaceMerge: ["series"] });
  }, [option]);

  return <div ref={box} role="img" aria-label={label} className="w-full" style={{ height }} />;
}
