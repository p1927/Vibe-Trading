import { useTranslation } from "react-i18next";
import type { SelectorCandidate } from "@/lib/options";
import { formatNumber } from "@/lib/formatters";

/** Side / type / strike / quantity of a candidate strategy's legs (ranked suggestions and selector). */
export function LegsTable({ legs }: { legs: SelectorCandidate["legs"] }) {
  const { t } = useTranslation();
  if (!Array.isArray(legs) || legs.length === 0) return null;
  return (
    <table className="mt-2 w-full text-[11px] text-muted-foreground">
      <thead>
        <tr className="border-b border-border/50 text-left">
          <th className="py-0.5 pr-2 font-medium">{t("options.india.selector.side", { defaultValue: "Side" })}</th>
          <th className="py-0.5 pr-2 font-medium">{t("options.india.selector.type", { defaultValue: "Type" })}</th>
          <th className="py-0.5 pr-2 font-medium">{t("options.india.selector.strike", { defaultValue: "Strike" })}</th>
          <th className="py-0.5 pr-2 font-medium">{t("options.india.selector.qty", { defaultValue: "Qty" })}</th>
          <th className="py-0.5 font-medium">{t("options.india.selector.premium", { defaultValue: "Premium" })}</th>
        </tr>
      </thead>
      <tbody>
        {legs.map((leg, i) => (
          <tr key={i} className="border-b border-border/30 last:border-0">
            <td className="py-0.5 pr-2">{String(leg.side ?? "–")}</td>
            <td className="py-0.5 pr-2">{String(leg.option_type ?? "–")}</td>
            <td className="py-0.5 pr-2">
              {formatNumber(leg.strike, { maximumFractionDigits: 1 })}
              {/* only a calendar spread's legs carry their own expiry, and it is what tells them apart */}
              {leg.expiry ? <span className="ml-1">({String(leg.expiry)})</span> : null}
            </td>
            <td className="py-0.5 pr-2">{leg.quantity ?? leg.lots ?? "–"}</td>
            <td className="py-0.5">
              {formatNumber(leg.price, { maximumFractionDigits: 2 })}
              {/* which quote it is: what a market order pays (ask) or receives (bid), else the last trade */}
              {leg.price_source ? <span className="ml-1">({leg.price_source === "ltp" ? "last trade" : String(leg.price_source)})</span> : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
