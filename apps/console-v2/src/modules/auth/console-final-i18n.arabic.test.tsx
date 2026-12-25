// EN/AR localization coverage for AuthCallbackModule, lib/auth, condition-model,
// integrations/_helpers, _webhook-replay-outcome, and _webhook-tester/envelopes (#302).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { getConsoleCatalog, translateCatalog, type Translate } from '@/lib/i18n-catalog';
import enFinal from '@/lib/seed-raw/i18n/areas/en/console-final-helpers';
import arFinal from '@/lib/seed-raw/i18n/areas/ar/console-final-helpers';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import {
  MAX_DEPTH,
  makeGroup,
  summarize,
  validate,
  type ConditionNode,
} from '@/modules/workflows/_bindings/condition-model';
import { buildResponseEnvelope as buildHelperEnvelope } from '@/modules/integrations/_helpers';
import { buildResponseEnvelope as buildTesterEnvelope } from '@/modules/integrations/_webhook-tester/envelopes';
import { formatWebhookReplayToast } from '@/modules/integrations/_webhook-replay-outcome';

const supabaseMocks = vi.hoisted(() => ({
  client: null as null | {
    auth: {
      exchangeCodeForSession: ReturnType<typeof vi.fn>;
      setSession: ReturnType<typeof vi.fn>;
      getSession: ReturnType<typeof vi.fn>;
    };
  },
  rpc: vi.fn(),
}));

vi.mock('@/lib/supabase', () => ({
  getSupabaseClient: () => supabaseMocks.client,
  rpc: supabaseMocks.rpc,
}));

import { completeConsoleAuthCallback, normalizeUiMePayload } from '@/lib/auth';
import { AuthCallbackModule } from './AuthCallbackModule';

type Tree = { [key: string]: string | Tree };

const LOADING_CASES = [
  ['en', 'ltr', 'Completing sign in', 'Please wait while Console verifies your session.'],
  ['ar', 'rtl', 'جارٍ إكمال تسجيل الدخول', 'يرجى الانتظار بينما تتحقق وحدة التحكم من جلستك.'],
] as const;

const FALLBACK_ERROR_CASES = [
  ['en', 'Sign-in link failed', 'Unable to complete sign in', 'Back to sign in'],
  ['ar', 'فشل رابط تسجيل الدخول', 'تعذّر إكمال تسجيل الدخول', 'العودة إلى تسجيل الدخول'],
] as const;

const REPLAY_TOAST_CASES = [
  [
    'Retry',
    { status: 'preserved_terminal_failure' },
    'wbk_01',
    'warn',
    'Retry not queued · terminal failure preserved · wbk_01',
    'لم تُدرج إعادة المحاولة · تم الإبقاء على الفشل النهائي · wbk_01',
  ],
  [
    'Replay',
    { replay_queued: false },
    'wbk_02',
    'warn',
    'Replay not queued · terminal failure preserved · wbk_02',
    'لم تُدرج إعادة التشغيل · تم الإبقاء على الفشل النهائي · wbk_02',
  ],
  [
    'Retry',
    { replay_queued: true },
    'wbk_03',
    'good',
    'Retry queued · wbk_03',
    'أُدرجت إعادة المحاولة في قائمة الانتظار · wbk_03',
  ],
  [
    'Replay',
    { replay_queued: true },
    'wbk_04',
    'good',
    'Replay queued · wbk_04',
    'أُدرجت إعادة التشغيل في قائمة الانتظار · wbk_04',
  ],
] as const;

function flatten(tree: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.set(path, value);
    else for (const [inner, text] of flatten(value, path)) out.set(inner, text);
  }
  return out;
}

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

const arT: Translate = (path, fallback) => translateCatalog(getConsoleCatalog('ar'), path, fallback);

function makeSupabaseClient() {
  return {
    auth: {
      exchangeCodeForSession: vi.fn(async () => ({ data: { session: null }, error: null })),
      setSession: vi.fn(async () => ({ data: { session: null }, error: null })),
      getSession: vi.fn(async () => ({ data: { session: null }, error: null })),
    },
  };
}

beforeEach(() => {
  supabaseMocks.client = makeSupabaseClient();
  supabaseMocks.rpc.mockReset();
  localStorage.clear();
  window.history.replaceState({}, '', '/auth/callback');
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem('console-v2.locale');
  document.documentElement.dir = 'ltr';
  document.documentElement.lang = 'en';
});

describe('Console V2 final helpers catalog parity (#302)', () => {
  it('matches EN/AR keys, placeholders, and has zero English leakage in Arabic strings', () => {
    const en = flatten(enFinal as Tree);
    const ar = flatten(arFinal as Tree);

    expect([...ar.keys()].sort()).toEqual([...en.keys()].sort());
    for (const [key, enText] of en) {
      const arText = ar.get(key) ?? '';
      expect(placeholders(arText), key).toEqual(placeholders(enText));
      expect(arText, key).toMatch(/[؀-ۿ]/);
      const withoutPlaceholders = arText.replace(/\{(\w+)\}/g, '');
      expect(withoutPlaceholders, key).not.toMatch(/[A-Za-z]{2,}/);
    }
  });
});

describe('AuthCallbackModule EN/AR localization', () => {
  it.each(LOADING_CASES)(
    '%s renders localized loading state with %s direction',
    (locale, dir, title, hint) => {
      supabaseMocks.client?.auth.getSession.mockReturnValue(new Promise(() => {}));
      const view = renderWithProviders(<AuthCallbackModule />, {
        locale,
        identity: {
          authStatus: 'unauthenticated',
          capabilities: [],
          refreshSession: vi.fn(async () => {}),
        },
      });

      expect(document.documentElement.dir).toBe(dir);
      expect(screen.getByText(title)).toBeInTheDocument();
      expect(screen.getByText(hint)).toBeInTheDocument();
      if (locale === 'ar') expect(findUntranslated(view.container)).toEqual([]);
    },
  );

  it('renders localized Arabic callback error from lib/auth with zero untranslated text', async () => {
    supabaseMocks.client?.auth.getSession.mockResolvedValueOnce({
      data: { session: null },
      error: null,
    });
    const view = renderWithProviders(<AuthCallbackModule />, {
      locale: 'ar',
      identity: {
        authStatus: 'unauthenticated',
        capabilities: [],
        refreshSession: vi.fn(async () => {}),
      },
    });

    expect(await screen.findByText('فشل رابط تسجيل الدخول')).toBeInTheDocument();
    expect(screen.getByText('لم يُرجع رابط تسجيل الدخول جلسة لوحدة التحكم')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'العودة إلى تسجيل الدخول' })).toBeInTheDocument();
    expect(document.documentElement.dir).toBe('rtl');
    expect(findUntranslated(view.container)).toEqual([]);
  });

  it.each(FALLBACK_ERROR_CASES)(
    '%s uses localized fallback error copy when callback rejects without a message',
    async (locale, title, fallbackHint, buttonLabel) => {
      supabaseMocks.client?.auth.getSession.mockRejectedValueOnce(new Error(''));
      const view = renderWithProviders(<AuthCallbackModule />, {
        locale,
        identity: {
          authStatus: 'unauthenticated',
          capabilities: [],
          refreshSession: vi.fn(async () => {}),
        },
      });

      expect(await screen.findByText(title)).toBeInTheDocument();
      expect(screen.getByText(fallbackHint)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: buttonLabel })).toBeInTheDocument();
      if (locale === 'ar') expect(findUntranslated(view.container)).toEqual([]);
    },
  );
});

describe('lib/auth EN/AR localization', () => {
  it('localizes platform scope label and fallback user name in EN and AR', () => {
    const payload = {
      user: { id: 'usr_1', organization_id: 'org_1', user_type: 'platform_admin' },
      org: { id: 'org_1', name: 'MasarX' },
      access_scope: { scope_type: 'platform', scope_id: null },
      capabilities: ['all'],
    };

    const enSnapshot = normalizeUiMePayload(payload, 'en');
    expect(enSnapshot.scope.global?.label).toBe('Platform');
    expect(enSnapshot.user.name).toBe('Console user');

    const arSnapshot = normalizeUiMePayload(payload, 'ar');
    expect(arSnapshot.scope.global?.label).toBe('المنصة');
    expect(arSnapshot.user.name).toBe('مستخدم وحدة التحكم');
  });

  it('rejects expired and suspended invitations with Arabic errors when locale is ar', async () => {
    localStorage.setItem('console-v2.locale', 'ar');
    const invitee = { id: 'usr_inv', invited_at: '2026-01-01T00:00:00Z' };

    supabaseMocks.client?.auth.getSession.mockResolvedValueOnce({
      data: { session: { access_token: 'tok', user: invitee } },
      error: null,
    });
    supabaseMocks.rpc.mockRejectedValueOnce({ code: 'PT410' });
    await expect(completeConsoleAuthCallback()).rejects.toThrow(
      'انتهت صلاحية دعوة وحدة التحكم هذه. اطلب من المسؤول إرسال دعوة جديدة.',
    );

    supabaseMocks.client?.auth.getSession.mockResolvedValueOnce({
      data: { session: { access_token: 'tok', user: invitee } },
      error: null,
    });
    supabaseMocks.rpc.mockResolvedValueOnce({ status: 'suspended' });
    await expect(completeConsoleAuthCallback()).rejects.toThrow(
      'حسابك في وحدة التحكم موقوف. تواصل مع المسؤول.',
    );
  });
});

describe('workflow condition-model EN/AR localization', () => {
  it('localizes all 7 validation messages and empty summary in EN and AR', () => {
    const invalidTree: ConditionNode = {
      kind: 'group',
      combinator: 'not',
      children: [
        { kind: 'leaf', field: '', op: 'equals', value: '' },
        { kind: 'leaf', field: 'payload.cod', op: 'gt', value: 'abc' },
        { kind: 'leaf', field: 'payload.ref', op: 'matches', value: '(' },
        { kind: 'group', combinator: 'and', children: [] },
      ],
    };

    const enIssues = validate(invalidTree).map((issue) => issue.message);
    const arIssues = validate(invalidTree, [], 0, arT).map((issue) => issue.message);

    expect(enIssues).toEqual(
      expect.arrayContaining([
        'NOT must have exactly one child.',
        'Field is required.',
        'Value is empty.',
        'Numeric value required.',
        'Invalid regex.',
        'Empty group.',
      ]),
    );
    expect(arIssues).toEqual(
      expect.arrayContaining([
        'يجب أن يحتوي شرط النفي على عنصر فرعي واحد بالضبط.',
        'الحقل مطلوب.',
        'القيمة فارغة.',
        'مطلوب قيمة رقمية.',
        'تعبير نمطي غير صالح.',
        'مجموعة فارغة.',
      ]),
    );

    const deepNode: ConditionNode = { kind: 'leaf', field: 'payload.x', op: 'exists', value: '' };
    expect(validate(deepNode, [], MAX_DEPTH + 1)[0]?.message).toBe(`Nesting too deep (max ${MAX_DEPTH}).`);
    expect(validate(deepNode, [], MAX_DEPTH + 1, arT)[0]?.message).toBe(
      `التداخل عميق جدًا (الحد الأقصى ${MAX_DEPTH}).`,
    );

    const empty = makeGroup('and');
    empty.children = [];
    expect(summarize(empty)).toBe('— always —');
    expect(summarize(empty, arT)).toBe('— دائمًا —');
  });
});

describe('integrations helpers EN/AR localization', () => {
  it('localizes idle response envelopes in _helpers and _webhook-tester/envelopes', () => {
    expect(buildHelperEnvelope([], 0, 'auto').body).toEqual({ ok: false, message: 'no run yet' });
    expect(buildHelperEnvelope([], 0, 'auto', arT).body).toEqual({
      ok: false,
      message: 'لم يُنفَّذ أي تشغيل بعد',
    });

    expect(buildTesterEnvelope([], 0, 'auto').body).toEqual({ ok: false, message: 'no run yet' });
    expect(buildTesterEnvelope([], 0, 'auto', arT).body).toEqual({
      ok: false,
      message: 'لم يُنفَّذ أي تشغيل بعد',
    });

    const missingFailureClass = [{ name: 'parse_payload', ok: false, ms: 4 }];
    expect(buildHelperEnvelope(missingFailureClass, 4, 'auto').body).toMatchObject({
      accepted: false,
      status: null,
      failure_classification: 'unclassified',
      message: 'Unclassified failure',
    });
    expect(buildHelperEnvelope(missingFailureClass, 4, 'auto', arT).body).toMatchObject({
      accepted: false,
      status: null,
      failure_classification: 'unclassified',
      message: 'فشل غير مصنّف',
    });
    expect(buildTesterEnvelope(missingFailureClass, 4, 'auto', arT).body).toMatchObject({
      accepted: false,
      status: null,
      failure_classification: 'unclassified',
      message: 'فشل غير مصنّف',
    });
  });

  it.each(REPLAY_TOAST_CASES)(
    'localizes %s webhook replay toast for %s in EN and AR',
    (action, result, reference, expectedTone, expectedEn, expectedAr) => {
      const enToast = formatWebhookReplayToast(action, result, reference);
      expect(enToast).toEqual({ message: expectedEn, tone: expectedTone });

      const arToast = formatWebhookReplayToast(action, result, reference, arT);
      expect(arToast).toEqual({ message: expectedAr, tone: expectedTone });
    },
  );
});
