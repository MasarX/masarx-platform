export type Pin = { lat: number; lng: number };

const NUMBER = "(-?\\d{1,3}(?:\\.\\d+)?)";
const PAIR = new RegExp(`^${NUMBER}\\s*[,،;\\s]\\s*${NUMBER}$`);
/** Where map links keep the place: a dropped pin first, then the search point, then the centre of the view. */
const LINK_PARTS = [
  new RegExp(`!3d${NUMBER}!4d${NUMBER}`),
  new RegExp(`[?&](?:q|query|ll|destination|daddr|coordinate)=(?:loc:)?${NUMBER},${NUMBER}`),
  new RegExp(`/${NUMBER},${NUMBER}(?:[/?]|$)`),
  new RegExp(`@${NUMBER},${NUMBER}`),
];

/** Arabic keyboards type their own digits, decimal and thousands signs. */
function westernDigits(value: string) {
  return value
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/٫/g, ".");
}

/** Reads "24.7136, 46.6753" or a full map link. Short links hold no place, so they give null. */
export function parsePin(input: string): Pin | null {
  let text = westernDigits(input).trim();
  if (/^https?:\/\//i.test(text)) {
    try {
      text = decodeURIComponent(text);
    } catch {
      // A damaged link can still hold the place.
    }
    text = text.replace(/,\s+/g, ",");
  }
  for (const pattern of [PAIR, ...LINK_PARTS]) {
    const match = text.match(pattern);
    if (!match) continue;
    const lat = Number(match[1]);
    const lng = Number(match[2]);
    if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat, lng };
  }
  return null;
}

/** Saudi short national address: four letters and four digits, for example RHNJ7781. */
export function parseShortAddress(input: string): string | null {
  const value = westernDigits(input).replace(/[\s-]/g, "").toUpperCase();
  return /^[A-Z]{4}\d{4}$/.test(value) ? value : null;
}
