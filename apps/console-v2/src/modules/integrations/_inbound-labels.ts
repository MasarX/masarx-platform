// _inbound-labels.ts: plain names for the codes and tabs of the Inbound requests screen.
import type { Translate } from '@/lib/i18n';

export type InboundTab = 'inbox' | 'refused' | 'leads';

const TABS: readonly InboundTab[] = ['inbox', 'refused', 'leads'];

/** A link to one request always opens the inbox, whatever tab it names. */
export function readInboundTab(): InboundTab {
  const params = new URLSearchParams(window.location.search);
  if (params.get('inbox_id')) return 'inbox';
  return TABS.find((tab) => tab === params.get('tab')) ?? 'inbox';
}

export function writeInboundTab(tab: InboundTab): void {
  const url = new URL(window.location.href);
  if (tab === 'inbox') url.searchParams.delete('tab');
  else {
    url.searchParams.set('tab', tab);
    url.searchParams.delete('inbox_id');
  }
  window.history.replaceState(window.history.state ?? {}, '', `${url.pathname}${url.search}${url.hash}`);
}

function sentence(code: string): string {
  const words = code
    .split(/[_\s]+/)
    .filter(Boolean)
    .join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function replayActionLabel(t: Translate, code: string): string {
  const name = code.trim().replace(/^operator_/, '');
  const key = name.startsWith('force_')
    ? 'forced'
    : {
        replay: 'replayed',
        retry: 'retried',
        retry_as_new_intake: 'newIntake',
        create_fresh_intake: 'newIntake',
      }[name];
  return key ? t(`intakeScreens.inbound.actions.${key}`) : sentence(name);
}

export function intakeOutcomeLabel(t: Translate, code: string): string {
  return t(`intakeScreens.inbound.outcomes.${code}`, sentence(code));
}
