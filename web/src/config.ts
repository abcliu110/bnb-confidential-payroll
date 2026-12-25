import type { Address } from "viem";

/** BNB Smart Chain testnet (chain id 97). */
export const BSC_TESTNET_ID = 97;
export const BSC_TESTNET_RPC =
  (import.meta.env.VITE_BSC_TESTNET_RPC as string | undefined) ?? "https://bsc-testnet-rpc.publicnode.com";
export const BSC_TESTNET_EXPLORER = "https://testnet.bscscan.com";

/** Zama protocol contracts on BSC testnet, as linked from the hackathon page. */
export const ZAMA_BSC_TESTNET = {
  registry: "0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43",
  cUSDCMock: "0xbD875FBC6048461f703691793049Da082CeF9e78",
  USDCMock: "0xf468c93b4f9c5fc72698d0674b7c5c61ced124dc",
  relayer: "https://relayer.testnet.zama.org",
} as const satisfies Record<string, string>;

/** ConfidentialPayroll deployment; override with VITE_PAYROLL_ADDRESS. */
export const PAYROLL_ADDRESS = ((import.meta.env.VITE_PAYROLL_ADDRESS as string | undefined) || "0x426912d3ac6c3ef4178b95993d6681b0049f868d") as Address;

export const TOKEN_DECIMALS = 6;
