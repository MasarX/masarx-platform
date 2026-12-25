import { toZonedInput } from "../../../_parts/zoned";

/** A number people can read aloud; the letters keep two people in the same minute apart. */
export function suggestCode(now: Date, timeZone: string, random: () => number = Math.random) {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const pick = () => letters[Math.floor(random() * letters.length)];
  return `TRF-${toZonedInput(now.toISOString(), timeZone).replace(/[-:]/g, "").replace("T", "-")}-${pick()}${pick()}`;
}
