// Keep the package API aligned with the canonical Edge-safe implementation.
// The Edge Function imports the local _shared module so its bundle stays inside
// the Supabase Function boundary.
export {
  boundedRetry,
  nextDunningState,
  safePaymentErrorCode,
  verifyWebhookSignature,
} from "../../supabase/functions/_shared/payment-adapter";
export type { DunningState } from "../../supabase/functions/_shared/payment-adapter";
