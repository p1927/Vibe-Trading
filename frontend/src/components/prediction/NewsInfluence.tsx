/** How news moved (or did not move) this forecast: the server's plain lines, the same the index report prints. */
export function NewsInfluence({ lines }: { lines?: string[] | null }) {
  if (!lines?.length) return null;
  return (
    <div data-testid="news-influence" className="rounded-lg border border-border/50 bg-muted/15 px-3 py-2 text-[11px]">
      <p className="font-semibold text-foreground">News in this forecast</p>
      <ul className="mt-1 list-disc space-y-0.5 break-words pl-4 text-muted-foreground">
        {lines.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
    </div>
  );
}
