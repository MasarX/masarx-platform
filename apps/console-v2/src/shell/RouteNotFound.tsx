import { useLocation, useNavigate } from '@tanstack/react-router';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import { useI18n } from '@/lib/i18n';
import { resolveLegacyConsoleRoute } from '@/lib/legacy-routes';

export function RouteNotFound() {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const target = resolveLegacyConsoleRoute(pathname);
  const { t } = useI18n();

  if (target) {
    return (
      <div className="page" style={{ padding: '24px' }}>
        <StateView
          kind="loading"
          title={t('route.redirectTitle')}
          hint={t('route.redirectHint')}
        />
      </div>
    );
  }

  return (
    <div className="page" style={{ padding: '24px' }}>
      <StateView
        kind="empty"
        title={t('route.notFoundTitle')}
        hint={t('route.notFoundHint')}
        action={
          <Button
            label={t('route.backToDashboard')}
            iconName="home"
            kind="primary"
            onClick={() => { void navigate({ to: '/' }); }}
          />
        }
      />
    </div>
  );
}
