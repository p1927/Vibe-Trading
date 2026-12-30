import { toast } from "sonner";
import type { ExecuteTradeBasketResponse } from "@/lib/api";

/** What the basket route answered, said once for every screen that sends a basket. "queued" is only waiting for
 * approval and "partial" is partly refused: neither may read as submitted. Both stay up until closed. */
export function announceBasketResult(result: ExecuteTradeBasketResponse): "queued" | "partial" | "submitted" {
  const stays = { duration: Infinity, closeButton: true };
  if (result.status === "queued") {
    toast.warning(result.message || "Queued for approval in Action Center. Not placed; do not resend.", stays);
    return "queued";
  }
  if (result.status === "partial") {
    toast.error(result.message || "Basket only partly placed. Do not resend; check positions.", stays);
    return "partial";
  }
  const mode = result.execution_mode === "paper" ? " (paper)" : "";
  toast.success((result.message || "Basket order submitted") + mode);
  return "submitted";
}
