// ViewSwitch.tsx: buttons in a page header that pick which list the page shows.
export function ViewSwitch<K extends string>({
  label,
  views,
  active,
  onChange,
}: {
  label: string;
  views: ReadonlyArray<{ key: K; label: string }>;
  active: K;
  onChange: (key: K) => void;
}) {
  return (
    <div role="group" aria-label={label} style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
      {views.map((view) => (
        <button
          key={view.key}
          type="button"
          className={`btn ${view.key === active ? '' : 'btn--ghost'}`}
          aria-pressed={view.key === active}
          onClick={() => onChange(view.key)}
        >
          {view.label}
        </button>
      ))}
    </div>
  );
}
