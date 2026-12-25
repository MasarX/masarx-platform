// The three things that can be done with a price and terms: award them, answer with others, or offer them.
import { useState } from 'react';
import { pushToast } from '@/components/toastStore';
import { getLookups } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { submitOffer } from '@/lib/data-source/marketplace-requests';
import { fill, useI18n } from '@/lib/i18n';
import { awardOffer, counterOffer, MarketplaceError, useMarketplaceAction } from '@/lib/marketplace-queries';
import { ActionDialog, Field, useMarketWords } from './parts';
import { amountOf, parseNumber, rec, str, termKeys, termText, writeTerms, type Rec } from './records';

export type OfferMode = 'award' | 'counter' | 'submit';

const CAPABILITY: Record<OfferMode, string> = {
  award: CAP.MARKETPLACE_AWARDS_WRITE,
  counter: CAP.MARKETPLACE_REQUESTS_WRITE,
  submit: CAP.MARKETPLACE_OFFERS_WRITE,
};
/** Used while an organization has not set up its own list in `marketplace_rate_basis`. */
const COMMON_RATES = ['shipment', 'day', 'hour', 'shift', 'fixed'];

export function OfferDialog({
  mode,
  offer,
  requestId,
  subject,
  currency: defaultCurrency,
  onClose,
}: {
  mode: OfferMode;
  /** The offer to award or counter; for a new offer, the partner's previous one or an empty record. */
  offer: Rec;
  requestId: string;
  /** The partner for an award or a counter offer, the request's title for a new offer. */
  subject: string;
  currency?: string | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const words = useMarketWords();
  // The offer as it looked when the dialog opened: this is what the person agrees to.
  const [shown] = useState(offer);
  const terms = rec(shown.terms);
  const pricing = rec(shown.pricing);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [note, setNote] = useState(
    mode === 'submit' && shown.status !== 'countered' ? str(shown.message) : '',
  );
  const [amount, setAmount] = useState(String(amountOf(pricing) ?? ''));
  const [currency, setCurrency] = useState(
    str(pricing.currency) || str(terms.currency) || defaultCurrency || '',
  );
  const [basis, setBasis] = useState(str(pricing.rate_basis));
  const [tried, setTried] = useState(false);

  const value = parseNumber(amount);
  const errors = {
    amount: value === null || value <= 0 ? t('marketplaceRequests.fieldErrors.price') : undefined,
    currency: /^[A-Za-z]{3}$/.test(currency.trim())
      ? undefined
      : t('marketplaceRequests.fieldErrors.currency'),
  };
  const action = useMarketplaceAction(async () => {
    const nextTerms = writeTerms(terms, typed, words.value);
    const message = note.trim() || null;
    if (mode === 'award') return awardOffer({ requestId, offer: shown, terms: nextTerms, reason: message });
    const nextPricing: Rec = { ...pricing, amount: value, currency: currency.trim().toUpperCase() };
    delete nextPricing.price;
    if (basis) nextPricing.rate_basis = basis;
    if (mode === 'counter') {
      return counterOffer({ requestId, offer: shown, terms: nextTerms, pricing: nextPricing, message });
    }
    return submitOffer({ requestId, message, terms: nextTerms, pricing: nextPricing, expiresAt: null });
  });
  const changed = action.error instanceof MarketplaceError && action.error.code === 'offer_changed';
  const codes = getLookups('marketplace_rate_basis').map((row) => row.value);
  const rates = [...new Set([...(basis ? [basis] : []), ...(codes.length ? codes : COMMON_RATES)])];
  const key = `marketplaceRequests.${mode}`;

  return (
    <ActionDialog
      title={fill(t(`${key}.title`), { name: subject })}
      note={
        mode === 'award'
          ? fill(t('marketplaceRequests.award.note'), {
              price: words.price(pricing) || t('marketplaceRequests.offers.noPrice'),
            })
          : mode === 'counter'
            ? t('marketplaceRequests.counter.note')
            : undefined
      }
      confirm={t(`${key}.confirm`)}
      capability={CAPABILITY[mode]}
      busy={action.isPending}
      blocked={changed}
      error={action.isError ? words.error(action.error, t(`${key}.failed`)) : null}
      onClose={onClose}
      onConfirm={() => {
        setTried(true);
        if (mode !== 'award' && (errors.amount || errors.currency)) return;
        action.mutate(undefined, {
          onSuccess: () => {
            pushToast(fill(t(`${key}.done`), { name: subject }), 'good');
            onClose();
          },
        });
      }}
    >
      {mode === 'award' ? null : (
        <>
          <Field label={t('marketplaceRequests.offers.price')} error={tried ? errors.amount : undefined}>
            <input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
          </Field>
          <Field label={t('marketplaceRequests.offers.currency')} error={tried ? errors.currency : undefined}>
            <input
              dir="ltr"
              maxLength={3}
              value={currency}
              onChange={(event) => setCurrency(event.target.value)}
            />
          </Field>
          <Field label={t('marketplaceRequests.offers.basis')}>
            <select value={basis} onChange={(event) => setBasis(event.target.value)}>
              {str(pricing.rate_basis) ? null : (
                <option value="">{t('marketplaceRequests.form.choose')}</option>
              )}
              {rates.map((code) => (
                <option key={code} value={code}>
                  {words.rate(code)}
                </option>
              ))}
            </select>
          </Field>
        </>
      )}
      <Field
        label={t(mode === 'award' ? 'marketplaceRequests.award.reason' : 'marketplaceRequests.form.message')}
        optional
      >
        <textarea rows={2} value={note} onChange={(event) => setNote(event.target.value)} />
      </Field>
      {termKeys(terms).map((term) => (
        <Field
          key={term}
          optional
          label={words.field(term)}
          hint={term === 'proof_requirements' ? t('marketplaceRequests.form.listHint') : undefined}
        >
          <input
            value={typed[term] ?? termText(terms[term], words.value)}
            onChange={(event) => setTyped((before) => ({ ...before, [term]: event.target.value }))}
          />
        </Field>
      ))}
    </ActionDialog>
  );
}
