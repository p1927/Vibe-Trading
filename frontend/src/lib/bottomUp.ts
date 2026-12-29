type Signal = { sentiment_score?: number | null; momentum_7d_pct?: number | null; contribution_to_index_pct?: number | null };

/** False when no constituent carries anything the bottom-up figure is made of (its 0.00% is then "no reading"),
 *  an empty list included. An artifact without the list at all is unknown, not empty. */
export function bottomUpHasInputs(signals: readonly Signal[] | null | undefined): boolean {
  return signals == null || signals.some(
    (s) => s.sentiment_score != null || s.momentum_7d_pct != null || Boolean(s.contribution_to_index_pct),
  );
}
