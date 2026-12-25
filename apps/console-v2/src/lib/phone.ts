const E164_PHONE_RE = /^\+[1-9][0-9]{7,14}$/;

export function normalizePhoneForMatch(value: unknown): string {
  return String(value ?? '').replace(/[^\d+]/g, '');
}

export function isE164PhoneNumber(value: unknown): boolean {
  return E164_PHONE_RE.test(String(value ?? '').trim());
}

export function e164PhoneError(label = 'Phone'): string {
  return `${label} must be in E.164 format, for example +9665XXXXXXXX.`;
}

/** An example number for a phone field, in the organization's country when its prefix is known. */
export function phonePlaceholder(prefix: string | undefined): string {
  return prefix ? `${prefix}5XXXXXXXX` : '+E.164';
}
