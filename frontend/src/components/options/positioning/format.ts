export const DASH = "–";
const compact = new Intl.NumberFormat("en-IN", { notation: "compact", maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });

export const count = (v: number | null | undefined) => (v == null ? DASH : compact.format(v));
export const signed = (v: number | null | undefined) => (v == null ? DASH : `${v > 0 ? "+" : ""}${compact.format(v)}`);
export const level = (v: number | null | undefined) => (v == null ? DASH : whole.format(v));
export const ratio = (v: number | null | undefined) => (v == null ? DASH : v.toFixed(2));
export const change = (v: number | null | undefined) =>
  v == null ? "" : v > 0 ? "text-success" : v < 0 ? "text-danger" : "";

/** Calls are blue, puts amber, in both themes (validated as a pair for colour-blind separation). */
export const CALL = "#3b82f6";
export const PUT = "#d97706";

export const CARD = "rounded-xl border border-border/60 bg-card p-4 shadow-sm";
export const SELECT =
  "rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-primary/40";
