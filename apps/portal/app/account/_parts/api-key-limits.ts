import { z } from "zod";
import { toLatinDigits } from "../../resources/shipments/new/_parts/draft";

const network = z.union([z.cidrv4(), z.cidrv6()]);

// PostgreSQL cidr rejects host bits. Never widen an address to the enclosing network.
function validNetwork(value: string) {
  if (!network.safeParse(value).success) return false;
  const [address, prefix] = value.split("/");
  if (!address || !prefix || !/^\d+$/.test(prefix)) return false;
  const bits = address.includes(":") ? 16 : 8;
  let parts = address.split(".").map(Number);
  if (bits === 16) {
    // The URL parser normalizes embedded IPv4 and compresses IPv6 zero runs.
    const host = new URL(`http://[${address}]`).hostname.slice(1, -1);
    const [left = [], right] = host
      .split("::")
      .map((side) => (side ? side.split(":").map((n) => parseInt(n, 16)) : []));
    parts = right ? [...left, ...Array(8 - left.length - right.length).fill(0), ...right] : left;
  }
  return parts.every((part, i) => {
    const hostBits = Math.min(bits, Math.max(0, (i + 1) * bits - Number(prefix)));
    return part % 2 ** hostBits === 0;
  });
}

export const MAX_NETWORKS = 100;
export const MAX_QUOTA = 2147483647;

export function keyLimits(input: { networks: string; hour: string; day: string }) {
  const ranges =
    input.networks === ""
      ? []
      : toLatinDigits(input.networks)
          .trim()
          .split(/[,،\n]/, MAX_NETWORKS + 1)
          .map((s) => s.trim());
  const quota = (value: string) => {
    if (value === "") return undefined;
    const text = toLatinDigits(value).trim();
    const n = Number(text);
    return /^\d+$/.test(text) && n > 0 && n <= MAX_QUOTA ? n : null;
  };
  const hour = quota(input.hour);
  const day = quota(input.day);
  const tooMany = ranges.length > MAX_NETWORKS;
  const invalid = tooMany ? -1 : ranges.findIndex((range) => !validNetwork(range));
  return {
    tooMany,
    invalid,
    hour,
    day,
    args:
      tooMany || invalid >= 0 || hour === null || day === null
        ? null
        : {
            ...(ranges.length && { allowed_cidrs: ranges }),
            ...(hour && { quota_per_hour: hour }),
            ...(day && { quota_per_day: day }),
          },
  };
}
