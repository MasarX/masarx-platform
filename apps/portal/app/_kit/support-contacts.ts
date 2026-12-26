/** The ways to reach support, in the order they are shown. */
export const CONTACT_KINDS = ["whatsapp", "phone", "email"] as const;
export type ContactKind = (typeof CONTACT_KINDS)[number];

const digits = (value: string) => value.replace(/[ ()-]/g, "");

/** The link for one contact, or null when the value is empty or cannot be a safe link. */
export function contactHref(kind: ContactKind, value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (kind === "email")
    return text.length <= 254 && /^[^\s@?&#%/<>"',;:]+@[^\s@?&#%/<>"',;:]+\.[^\s@?&#%/<>"',;:]+$/.test(text) ? `mailto:${text}` : null;
  const number = digits(text);
  // WhatsApp only opens numbers that start with the country code.
  if (kind === "whatsapp") return /^\+?[1-9]\d{7,14}$/.test(number) ? `https://wa.me/${number.replace("+", "")}` : null;
  return /^\+?\d{3,15}$/.test(number) ? `tel:${number}` : null;
}
