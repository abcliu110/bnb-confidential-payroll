import { describe, expect, it } from "vitest";
import { formatAmount, isAddressLike, parseAmount, shortAddress } from "../src/format";
import artifact from "../src/abi/ConfidentialPayroll.json";

describe("amount parsing (cUSDC, 6 decimals)", () => {
  it("parses whole and fractional amounts", () => {
    expect(parseAmount("3000")).toBe(3_000_000_000n);
    expect(parseAmount("1,250.5")).toBe(1_250_500_000n);
    expect(parseAmount("0.000001")).toBe(1n);
  });

  it("rejects invalid, over-precise and oversized amounts", () => {
    expect(() => parseAmount("abc")).toThrow();
    expect(() => parseAmount("-1")).toThrow();
    expect(() => parseAmount("1.0000001")).toThrow();
    expect(() => parseAmount((1n << 64n).toString())).toThrow();
  });

  it("formats base units back to human amounts", () => {
    expect(formatAmount(3_000_000_000n)).toBe("3,000");
    expect(formatAmount(1_250_500_000n)).toBe("1,250.5");
    expect(formatAmount(0n)).toBe("0");
  });
});

describe("address helpers", () => {
  it("validates addresses", () => {
    expect(isAddressLike("0xbD875FBC6048461f703691793049Da082CeF9e78")).toBe(true);
    expect(isAddressLike("0x123")).toBe(false);
  });
  it("shortens addresses", () => {
    expect(shortAddress("0xbD875FBC6048461f703691793049Da082CeF9e78")).toBe("0xbD87…9e78");
  });
});

describe("bundled payroll artifact", () => {
  const names = (artifact.abi as { type: string; name?: string }[]).filter((x) => x.type === "function").map((x) => x.name);
  it("exposes the payroll flow", () => {
    for (const n of ["fund", "addEmployee", "setSalary", "runPayroll", "withdraw", "treasuryBalance", "salaryOf", "isSolvent"]) {
      expect(names).toContain(n);
    }
  });
  it("ships deployable bytecode", () => {
    expect(artifact.bytecode.startsWith("0x")).toBe(true);
    expect(artifact.bytecode.length).toBeGreaterThan(1000);
  });
});
