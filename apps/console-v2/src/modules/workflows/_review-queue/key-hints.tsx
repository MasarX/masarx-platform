import { useI18n } from '@/lib/i18n';

const HINTS: Array<{ id: string; keys: string[] }> = [
  { id: 'move', keys: ['J', 'K'] },
  { id: 'select', keys: ['X'] },
  { id: 'claim', keys: ['C'] },
  { id: 'escalate', keys: ['E'] },
  { id: 'snooze', keys: ['S'] },
  { id: 'search', keys: ['/'] },
  { id: 'action', keys: ['1', '9'] },
  { id: 'finish', keys: ['Ctrl', '↵'] },
  { id: 'leave', keys: ['Esc'] },
];

/** The keys that work on this screen, listed along the bottom. */
export function KeyHints() {
  const { t } = useI18n();
  return (
    <footer
      data-testid="wf-rq-keys"
      aria-label={t('workflowReviewQueue.keys.title')}
      className="wf-rq-shortcut-hint"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: '4px 14px',
        padding: '6px 14px',
        borderTop: '1px solid var(--line)',
        background: 'var(--paper)',
        flex: 'none',
      }}
    >
      {HINTS.map((hint) => (
        <span key={hint.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <bdi style={{ display: 'inline-flex', gap: 3 }}>
            {hint.keys.map((key) => (
              <kbd key={key} className="kbd">
                <bdi>{key}</bdi>
              </kbd>
            ))}
          </bdi>
          {t(`workflowReviewQueue.keys.${hint.id}`)}
        </span>
      ))}
    </footer>
  );
}
