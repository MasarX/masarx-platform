/**
 * Password policy shared by browser forms and the Supabase Auth config.
 * Supabase Auth remains the enforcement boundary. These values keep client
 * validation and invitation handling aligned with that boundary.
 */
export const AUTH_PASSWORD_MINIMUM_LENGTH = 12 as const;
export const AUTH_PASSWORD_MAX_BYTES = 72 as const;
