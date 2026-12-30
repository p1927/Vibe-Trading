/**
 * What an order dialog is about to send, one line per order, read straight from the request's order objects
 * (the one list every order / plan-approval confirm shows). A field an order lacks is said to be missing.
 */
export function OrderLines({ orders, showProduct = true }: { orders: Array<Record<string, unknown>>; showProduct?: boolean }) {
  const text = (value: unknown, missing: string) => (value == null || value === "" ? missing : String(value));
  return (
    <ul aria-label="Orders" className="max-h-48 space-y-1 overflow-y-auto font-mono text-[11px] text-foreground">
      {orders.map((o, i) => {
        const type = text(o.pricetype ?? o.order_type, "price type not set");
        const atPrice = type !== "MARKET" && o.price != null && o.price !== "" ? ` @ ${String(o.price)}` : "";
        const tail = [text(o.exchange, "exchange not set"), type + atPrice, ...(showProduct ? [text(o.product, "product not set")] : [])];
        return (
          <li key={i}>
            <span className="font-semibold">{text(o.action, "side not set")}</span> {text(o.quantity, "quantity not set")} units{" "}
            {text(o.symbol, "symbol not set")}
            <span className="text-muted-foreground"> · {tail.join(" · ")}</span>
          </li>
        );
      })}
    </ul>
  );
}
