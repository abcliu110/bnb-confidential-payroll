# Confidential Payroll — Zama FHE on BNB Smart Chain testnet

Entry for the **BNB Chain Privacy Hackathon** (HackQuest), **Zama — Confidential Onchain Finance** track.

Employers pay salaries in Zama's confidential USDC (cUSDCMock, an ERC-7984 token). Salaries, amounts paid,
and the treasury balance are stored and moved as FHE ciphertexts, so nobody watching BNB Chain can read them.
Each employee can decrypt only their own salary and pay history. The employer (and an optional read-only
auditor) can decrypt everything. A single publicly decryptable bit tells anyone whether the treasury covers
the next payroll, without revealing any amount.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Web app (Vite + React + viem + @zama-fhe/sdk)"]
    UI[Employer / employee / auditor views]
    ENC[Client-side FHE encryption + input proof]
    DEC[User decryption with EIP-712 permit]
  end
  subgraph BSC["BNB Smart Chain testnet (chain 97)"]
    USDC[USDCMock ERC-20<br/>0xf468…24dc]
    CUSDC[cUSDCMock ERC-7984 wrapper<br/>0xbD87…9e78]
    PAY[ConfidentialPayroll<br/>encrypted salaries, treasury, payouts]
    ACL[Zama ACL<br/>0x9Ada…ac36]
  end
  REL[Zama testnet relayer<br/>relayer.testnet.zama.org]
  KMS[Zama KMS / coprocessor]

  UI --> ENC --> REL
  UI -- mint / wrap --> USDC --> CUSDC
  UI -- fund / addEmployee / runPayroll --> PAY
  PAY -- confidentialTransfer(From) --> CUSDC
  PAY -- allow / makePubliclyDecryptable --> ACL
  DEC --> REL --> KMS
  CUSDC -. encrypted balances .-> DEC
  PAY -. encrypted handles .-> DEC
```

## Payroll flow

1. Employer mints public USDCMock and shields it into cUSDCMock (`wrap`).
2. Employer deploys `ConfidentialPayroll` (from the web app or Hardhat Ignition) and calls
   `cUSDCMock.setOperator(payroll, expiry)`.
3. Employer funds the treasury with an encrypted amount (`fund`).
4. Employer adds employees with encrypted salaries (`addEmployee`) and can update or pause them.
5. `runPayroll` pays every active employee their encrypted salary in one transaction.
   ERC-7984 transfers move 0 when the balance is too low, so a short treasury never reverts and never
   leaks the shortfall. Missed payments are counted in an encrypted counter.
6. Employees decrypt their cUSDC balance, salary and total paid. The employer can withdraw unused funds.

## Who can decrypt what

| Data | On-chain form | Decryptable by |
| --- | --- | --- |
| Employee salary | `euint64` | employer, that employee, auditor |
| Total paid to an employee | `euint64` | employer, that employee, auditor |
| Missed payments of an employee | `euint64` | employer, that employee, auditor |
| Treasury balance | `euint64` | employer, auditor |
| Last period payroll / total paid out | `euint64` | employer, auditor |
| "Treasury covers next payroll" | `ebool`, publicly decryptable | anyone (one bit) |
| Employee addresses, period count, timestamps | plaintext | anyone |

Known limits: employee addresses and payment timing are public (standard for ERC-7984, where only amounts
are hidden). A run pays employees in registration order, and an employee whose salary does not fit is paid
nothing for that period.

## Repository layout

```
contracts/                      Hardhat 3 + @fhevm/hardhat-plugin-v3 (Zama cleartext FHEVM stack)
  contracts/ConfidentialPayroll.sol
  contracts/mocks/              MockUSDC + MockConfidentialUSDC (local stand-ins for the Zama testnet tokens)
  ignition/modules/ConfidentialPayroll.ts
  test/ConfidentialPayroll.ts   12 integration tests
web/                            Vite + React frontend using @zama-fhe/sdk 3.10 (bscTestnet preset)
  src/App.tsx, src/zama.ts, src/abis.ts, src/abi/ConfidentialPayroll.json
  test/format.test.ts           7 unit tests
```

## Run locally

```bash
npm run install:all   # contracts needs --legacy-peer-deps (OpenZeppelin confidential contracts peer range)
npm test              # 12 contract tests + 7 web tests
npm run build:web     # production frontend in web/dist
npm run dev:web       # local dev server
```

## Deploy to BSC testnet

```bash
cd contracts
npx hardhat keystore set BSC_TESTNET_PRIVATE_KEY   # deployer needs tBNB for gas
npx hardhat ignition deploy ignition/modules/ConfidentialPayroll.ts --network bscTestnet
# then set VITE_PAYROLL_ADDRESS in web/.env and rebuild, or paste the address in the app
```

## Mainnet readiness

`ConfidentialPayroll` inherits `ZamaMultiChainConfig`, which already routes to Zama's BNB Smart Chain
mainnet (chain 56) contracts, so the same bytecode can be deployed on mainnet once a confidential
stablecoin wrapper is available there. Before production: an external audit, pagination of payroll runs
beyond 50 employees, and a relayer proxy so the browser never holds relayer credentials.
