/** The MasarX mark: a route between two stops. */
export function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" width={size} height={size} className="shrink-0">
      <rect width="20" height="20" rx="5.5" className="fill-ui-action" />
      <path d="M5 14.5V6.5l5 5 5-5v8" fill="none" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" className="stroke-ui-action-ink" />
    </svg>
  );
}
