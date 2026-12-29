/** A panel whose request failed says so: never the panel's "no data yet" text. */
export function LoadFailed({ what, error }: { what: string; error: string }) {
  return (
    <div className="rounded-xl border bg-card p-4 text-[11px] text-red-600 dark:text-red-400" role="alert">
      {what} failed to load: {error}
    </div>
  );
}
