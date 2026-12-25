import { createPublicClient, http, type Address, type EIP1193Provider, type Hex, type WalletClient } from "viem";
import { bscTestnet as bscTestnetViem } from "viem/chains";
import { ZamaSDK } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/viem";
import { web } from "@zama-fhe/sdk/web";
import { bscTestnet } from "@zama-fhe/sdk/chains";
import { BSC_TESTNET_RPC } from "./config";
import { ZERO_HANDLE } from "./format";

export const publicClient = createPublicClient({
  chain: bscTestnetViem,
  transport: http(BSC_TESTNET_RPC),
});

let cached: { sdk: ZamaSDK; account: Address } | undefined;

/** Builds (or reuses) a Zama SDK bound to the connected wallet on BSC testnet. */
export function getZamaSdk(walletClient: WalletClient, account: Address, ethereum?: EIP1193Provider): ZamaSDK {
  if (cached && cached.account.toLowerCase() === account.toLowerCase()) return cached.sdk;
  cached?.sdk.terminate();
  const config = createConfig({
    chains: [bscTestnet],
    publicClient,
    walletClient,
    ethereum,
    relayers: { [bscTestnet.id]: web() },
  });
  cached = { sdk: new ZamaSDK(config), account };
  return cached.sdk;
}

/** Encrypts a uint64 amount for a specific contract + sender (Zama input proof). */
export async function encryptUint64(
  sdk: ZamaSDK,
  value: bigint,
  contractAddress: Address,
  userAddress: Address,
): Promise<{ handle: Hex; inputProof: Hex }> {
  const res = await sdk.encrypt({
    values: [{ value, type: "euint64" }],
    contractAddress,
    userAddress,
  });
  return { handle: res.encryptedValues[0] as Hex, inputProof: res.inputProof as Hex };
}

/**
 * User-decrypts handles the connected account is allowed to read.
 * The SDK asks the wallet for one EIP-712 permit signature, then caches it.
 */
export async function decryptHandles(
  sdk: ZamaSDK,
  handles: { handle: Hex; contractAddress: Address }[],
): Promise<bigint[]> {
  const live = handles.filter((h) => h.handle && h.handle !== ZERO_HANDLE);
  const results: Record<string, unknown> =
    live.length === 0
      ? {}
      : ((await sdk.decryption.decryptValues(
          live.map((h) => ({ encryptedValue: h.handle, contractAddress: h.contractAddress })),
        )) as Record<string, unknown>);
  return handles.map((h) => {
    if (!h.handle || h.handle === ZERO_HANDLE) return 0n;
    const v = results[h.handle];
    if (v === undefined) throw new Error("Decryption returned no value");
    return typeof v === "bigint" ? v : BigInt(v as string | number | boolean);
  });
}

/** Publicly decrypts the one-bit solvency flag (anyone can do this, no permit). */
export async function decryptPublicBool(sdk: ZamaSDK, handle: Hex): Promise<boolean | undefined> {
  if (!handle || handle === ZERO_HANDLE) return undefined;
  const res = (await sdk.decryption.decryptPublicValues([handle], { proof: false })) as Record<string, unknown>;
  return Boolean(res[handle]);
}
