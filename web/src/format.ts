import { formatUnits, parseUnits } from "viem";
import { TOKEN_DECIMALS } from "./config";

/** Parses a human cUSDC amount ("1,250.50") into 6-decimal base units. */
export function parseAmount(input: string): bigint {
  const cleaned = input.replace(/,/g, "").trim();
  if (!/^\d*(\.\d*)?$/.test(cleaned) || cleaned === "" || cleaned === ".") {
    throw new Error(`Invalid amount: "${input}"`);
  }
  const [, frac = ""] = cleaned.split(".");
  if (frac.length > TOKEN_DECIMALS) throw new Error(`At most ${TOKEN_DECIMALS} decimal places`);
  const value = parseUnits(cleaned, TOKEN_DECIMALS);
  if (value > (1n << 64n) - 1n) throw new Error("Amount exceeds the encrypted uint64 range");
  return value;
}

/** Formats 6-decimal base units as a human amount with thousands separators. */
export function formatAmount(value: bigint): string {
  const [whole, frac = ""] = formatUnits(value, TOKEN_DECIMALS).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const trimmed = frac.replace(/0+$/, "");
  return trimmed ? `${grouped}.${trimmed}` : grouped;
}

export function shortAddress(a: string): string {
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

export function isAddressLike(a: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(a.trim());
}

/** All-zero handle means "never initialized" (e.g. a balance that never received tokens). */
export const ZERO_HANDLE = "0x0000000000000000000000000000000000000000000000000000000000000000";
