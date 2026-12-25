import { useCallback, useEffect, useMemo, useState } from "react";
import {
  createWalletClient,
  custom,
  getAddress,
  maxUint48,
  type Address,
  type EIP1193Provider,
  type Hex,
} from "viem";
import { bscTestnet as bscTestnetViem } from "viem/chains";
import type { ZamaSDK } from "@zama-fhe/sdk";
import "./App.css";
import { BSC_TESTNET_EXPLORER, BSC_TESTNET_ID, PAYROLL_ADDRESS, ZAMA_BSC_TESTNET } from "./config";
import { formatAmount, isAddressLike, parseAmount, shortAddress } from "./format";
import { erc20Abi, erc7984WrapperAbi, payrollAbi, payrollBytecode } from "./abis";
import { decryptHandles, decryptPublicBool, encryptUint64, getZamaSdk, publicClient } from "./zama";

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

type Status = { kind: "idle" | "busy" | "ok" | "error"; text: string };

const USDC = ZAMA_BSC_TESTNET.USDCMock as Address;
const CUSDC = ZAMA_BSC_TESTNET.cUSDCMock as Address;
const STORED_PAYROLL_KEY = "confidential-payroll:address";

function txLink(hash: string) {
  return `${BSC_TESTNET_EXPLORER}/tx/${hash}`;
}

export default function App() {
  const [account, setAccount] = useState<Address>();
  const [chainId, setChainId] = useState<number>();
  const [sdk, setSdk] = useState<ZamaSDK>();
  const [payroll, setPayroll] = useState<Address | undefined>(() => {
    const stored = localStorage.getItem(STORED_PAYROLL_KEY);
    const candidate = PAYROLL_ADDRESS || stored || "";
    return isAddressLike(candidate) ? getAddress(candidate) : undefined;
  });
  const [payrollInput, setPayrollInput] = useState("");
  const [status, setStatus] = useState<Status>({ kind: "idle", text: "" });
  const [lastTx, setLastTx] = useState<Hex>();

  // public state
  const [owner, setOwner] = useState<Address>();
  const [auditor, setAuditor] = useState<Address>();
  const [employees, setEmployees] = useState<Address[]>([]);
  const [periodsRun, setPeriodsRun] = useState<bigint>(0n);
  const [solvent, setSolvent] = useState<boolean | undefined>();
  const [publicUsdc, setPublicUsdc] = useState<bigint>();
  const [isOperator, setIsOperator] = useState<boolean>();

  // decrypted (private) state
  const [treasury, setTreasury] = useState<bigint>();
  const [cusdcBalance, setCusdcBalance] = useState<bigint>();
  const [mySalary, setMySalary] = useState<bigint>();
  const [myPaid, setMyPaid] = useState<bigint>();
  const [myMissed, setMyMissed] = useState<bigint>();
  const [employerRows, setEmployerRows] = useState<Record<string, { salary: bigint; paid: bigint; missed: bigint }>>({});

  // form inputs
  const [shieldAmount, setShieldAmount] = useState("10000");
  const [fundAmount, setFundAmount] = useState("5000");
  const [withdrawAmount, setWithdrawAmount] = useState("100");
  const [newEmployee, setNewEmployee] = useState("");
  const [newSalary, setNewSalary] = useState("3000");
  const [auditorInput, setAuditorInput] = useState("");

  const wallet = useMemo(() => {
    if (!account || !window.ethereum) return undefined;
    return createWalletClient({ account, chain: bscTestnetViem, transport: custom(window.ethereum) });
  }, [account]);

  const isEmployer = !!account && !!owner && account.toLowerCase() === owner.toLowerCase();
  const isAuditor = !!account && !!auditor && account.toLowerCase() === auditor.toLowerCase();
  const isEmployee = !!account && employees.some((e) => e.toLowerCase() === account.toLowerCase());

  const connect = useCallback(async () => {
    if (!window.ethereum) {
      setStatus({ kind: "error", text: "No injected wallet found. Install MetaMask or another EVM wallet." });
      return;
    }
    const accounts = (await window.ethereum.request({ method: "eth_requestAccounts" })) as Address[];
    const cid = Number((await window.ethereum.request({ method: "eth_chainId" })) as string);
    if (cid !== BSC_TESTNET_ID) {
      try {
        await window.ethereum.request({
          method: "wallet_switchEthereumChain",
          params: [{ chainId: "0x61" }],
        });
      } catch {
        await window.ethereum.request({
          method: "wallet_addEthereumChain",
          params: [
            {
              chainId: "0x61",
              chainName: "BNB Smart Chain Testnet",
              nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
              rpcUrls: ["https://bsc-testnet-rpc.publicnode.com"],
              blockExplorerUrls: [BSC_TESTNET_EXPLORER],
            },
          ],
        });
      }
    }
    const nowChain = Number((await window.ethereum.request({ method: "eth_chainId" })) as string);
    setAccount(getAddress(accounts[0]));
    setChainId(nowChain);
  }, []);

  useEffect(() => {
    if (!wallet || !account) return;
    setSdk(getZamaSdk(wallet, account, window.ethereum));
  }, [wallet, account]);

  const refresh = useCallback(async () => {
    if (!account) return;
    const usdcBal = (await publicClient.readContract({
      address: USDC,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [account],
    })) as bigint;
    setPublicUsdc(usdcBal);
    if (!payroll) return;
    const read = (functionName: string, args: unknown[] = []) =>
      publicClient.readContract({ address: payroll, abi: payrollAbi, functionName, args } as never);
    const [o, a, emps, periods, solv] = await Promise.all([
      read("owner"),
      read("auditor"),
      read("employees"),
      read("periodsRun"),
      read("isSolvent"),
    ]);
    setOwner(getAddress(o as string));
    setAuditor(getAddress(a as string));
    setEmployees((emps as string[]).map((e) => getAddress(e)));
    setPeriodsRun(periods as bigint);
    if (sdk) {
      try {
        setSolvent(await decryptPublicBool(sdk, solv as Hex));
      } catch {
        setSolvent(undefined);
      }
    }
    const op = (await publicClient.readContract({
      address: CUSDC,
      abi: erc7984WrapperAbi,
      functionName: "isOperator",
      args: [account, payroll],
    })) as boolean;
    setIsOperator(op);
  }, [account, payroll, sdk]);

  useEffect(() => {
    refresh().catch((e) => setStatus({ kind: "error", text: String(e?.shortMessage ?? e?.message ?? e) }));
  }, [refresh]);

  async function run(label: string, fn: () => Promise<Hex | void>) {
    setStatus({ kind: "busy", text: `${label}…` });
    try {
      const hash = await fn();
      if (hash) {
        setLastTx(hash);
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") throw new Error(`${label} reverted`);
      }
      setStatus({ kind: "ok", text: `${label} done` });
      await refresh();
    } catch (e) {
      const err = e as { shortMessage?: string; message?: string };
      setStatus({ kind: "error", text: `${label} failed: ${err.shortMessage ?? err.message ?? String(e)}` });
    }
  }

  async function write(address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []) {
    if (!wallet || !account) throw new Error("Connect a wallet first");
    return wallet.writeContract({ address, abi, functionName, args, account, chain: bscTestnetViem } as never);
  }

  async function encrypted(value: bigint, contract: Address) {
    if (!sdk || !account) throw new Error("Connect a wallet first");
    return encryptUint64(sdk, value, contract, account);
  }

  const deployPayroll = () =>
    run("Deploy payroll", async () => {
      if (!wallet || !account) throw new Error("Connect a wallet first");
      const hash = await wallet.deployContract({
        abi: payrollAbi,
        bytecode: payrollBytecode,
        args: [CUSDC, account],
        account,
        chain: bscTestnetViem,
      } as never);
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (!receipt.contractAddress) throw new Error("No contract address in receipt");
      const addr = getAddress(receipt.contractAddress);
      localStorage.setItem(STORED_PAYROLL_KEY, addr);
      setPayroll(addr);
      return hash;
    });

  const decryptMine = () =>
    run("Decrypt my private values", async () => {
      if (!sdk || !account) throw new Error("Connect a wallet first");
      const balHandle = (await publicClient.readContract({
        address: CUSDC,
        abi: erc7984WrapperAbi,
        functionName: "confidentialBalanceOf",
        args: [account],
      })) as Hex;
      const [bal] = await decryptHandles(sdk, [{ handle: balHandle, contractAddress: CUSDC }]);
      setCusdcBalance(bal);
      if (!payroll) return;
      if (isEmployee) {
        const [s, p, m] = (await Promise.all([
          publicClient.readContract({ address: payroll, abi: payrollAbi, functionName: "salaryOf", args: [account] } as never),
          publicClient.readContract({ address: payroll, abi: payrollAbi, functionName: "totalPaidTo", args: [account] } as never),
          publicClient.readContract({ address: payroll, abi: payrollAbi, functionName: "missedPaymentsOf", args: [account] } as never),
        ])) as Hex[];
        const vals = await decryptHandles(sdk, [s, p, m].map((handle) => ({ handle, contractAddress: payroll })));
        [setMySalary, setMyPaid, setMyMissed].forEach((set, i) => set(vals[i]));
      }
      if (isEmployer || isAuditor) {
        const t = (await publicClient.readContract({
          address: payroll,
          abi: payrollAbi,
          functionName: "treasuryBalance",
        } as never)) as Hex;
        const [tv] = await decryptHandles(sdk, [{ handle: t, contractAddress: payroll }]);
        setTreasury(tv);
        const rows: Record<string, { salary: bigint; paid: bigint; missed: bigint }> = {};
        for (const e of employees) {
          const hs = (await Promise.all([
            publicClient.readContract({ address: payroll, abi: payrollAbi, functionName: "salaryOf", args: [e] } as never),
            publicClient.readContract({ address: payroll, abi: payrollAbi, functionName: "totalPaidTo", args: [e] } as never),
            publicClient.readContract({ address: payroll, abi: payrollAbi, functionName: "missedPaymentsOf", args: [e] } as never),
          ])) as Hex[];
          const [salary, paid, missed] = await decryptHandles(sdk, hs.map((handle) => ({ handle, contractAddress: payroll })));
          rows[e] = { salary, paid, missed };
        }
        setEmployerRows(rows);
      }
    });

  const show = (v: bigint | undefined) => (v === undefined ? "••••" : `${formatAmount(v)} cUSDC`);

  return (
    <main className="page">
      <header className="hero">
        <div>
          <p className="eyebrow">Zama FHE · BNB Smart Chain testnet</p>
          <h1>Confidential Payroll</h1>
          <p className="lede">
            Pay salaries in confidential USDC. Amounts, salaries and the treasury balance stay encrypted on-chain;
            each employee can decrypt only their own pay.
          </p>
        </div>
        <div className="wallet">
          {account ? (
            <>
              <span className="pill">{shortAddress(account)}</span>
              <span className={chainId === BSC_TESTNET_ID ? "pill ok" : "pill bad"}>
                {chainId === BSC_TESTNET_ID ? "BSC testnet" : `chain ${chainId}`}
              </span>
            </>
          ) : (
            <button onClick={connect}>Connect wallet</button>
          )}
        </div>
      </header>

      {status.text && <div className={`status ${status.kind}`}>{status.text}</div>}
      {lastTx && (
        <p className="tx">
          Last transaction:{" "}
          <a href={txLink(lastTx)} target="_blank" rel="noreferrer">
            {shortAddress(lastTx)}
          </a>
        </p>
      )}

      <section className="card">
        <h2>Payroll contract</h2>
        {payroll ? (
          <p>
            <a href={`${BSC_TESTNET_EXPLORER}/address/${payroll}`} target="_blank" rel="noreferrer">
              {payroll}
            </a>
          </p>
        ) : (
          <p>No payroll deployed or selected yet.</p>
        )}
        <div className="row">
          <input placeholder="0x… existing payroll address" value={payrollInput} onChange={(e) => setPayrollInput(e.target.value)} />
          <button
            disabled={!isAddressLike(payrollInput)}
            onClick={() => {
              const a = getAddress(payrollInput.trim());
              localStorage.setItem(STORED_PAYROLL_KEY, a);
              setPayroll(a);
            }}
          >
            Use address
          </button>
          <button disabled={!account} onClick={deployPayroll}>
            Deploy new payroll (I am the employer)
          </button>
        </div>
        {payroll && (
          <dl className="grid">
            <dt>Employer</dt>
            <dd>{owner ? shortAddress(owner) : "…"} {isEmployer && <span className="pill ok">you</span>}</dd>
            <dt>Auditor</dt>
            <dd>{auditor && auditor !== "0x0000000000000000000000000000000000000000" ? shortAddress(auditor) : "none"}</dd>
            <dt>Employees</dt>
            <dd>{employees.length}</dd>
            <dt>Periods run</dt>
            <dd>{periodsRun.toString()}</dd>
            <dt>Treasury covers next payroll?</dt>
            <dd>{solvent === undefined ? "unknown" : solvent ? "yes" : "no"} <small>(public one-bit disclosure)</small></dd>
          </dl>
        )}
      </section>

      <section className="card">
        <h2>My private view</h2>
        <p className="muted">Decryption happens in your browser through the Zama relayer after one permit signature.</p>
        <button disabled={!account || !sdk} onClick={decryptMine}>Decrypt what I am allowed to see</button>
        <dl className="grid">
          <dt>Public USDCMock</dt>
          <dd>{publicUsdc === undefined ? "…" : `${formatAmount(publicUsdc)} USDC`}</dd>
          <dt>My confidential cUSDC balance</dt>
          <dd>{show(cusdcBalance)}</dd>
          {isEmployee && (
            <>
              <dt>My salary per period</dt>
              <dd>{show(mySalary)}</dd>
              <dt>Total paid to me</dt>
              <dd>{show(myPaid)}</dd>
              <dt>My missed payments</dt>
              <dd>{myMissed === undefined ? "••••" : myMissed.toString()}</dd>
            </>
          )}
          {(isEmployer || isAuditor) && (
            <>
              <dt>Treasury balance</dt>
              <dd>{show(treasury)}</dd>
            </>
          )}
        </dl>
      </section>

      <section className="card">
        <h2>Get test funds</h2>
        <div className="row">
          <input value={shieldAmount} onChange={(e) => setShieldAmount(e.target.value)} />
          <button
            disabled={!account}
            onClick={() =>
              run("Mint mock USDC", () => write(USDC, erc20Abi, "mint", [account, parseAmount(shieldAmount)]))
            }
          >
            1. Mint USDCMock
          </button>
          <button
            disabled={!account}
            onClick={() =>
              run("Shield into cUSDC", async () => {
                const amount = parseAmount(shieldAmount);
                const allowance = (await publicClient.readContract({
                  address: USDC,
                  abi: erc20Abi,
                  functionName: "allowance",
                  args: [account!, CUSDC],
                })) as bigint;
                if (allowance < amount) {
                  const h = await write(USDC, erc20Abi, "approve", [CUSDC, amount]);
                  await publicClient.waitForTransactionReceipt({ hash: h });
                }
                return write(CUSDC, erc7984WrapperAbi, "wrap", [account, amount]);
              })
            }
          >
            2. Shield → cUSDC
          </button>
        </div>
      </section>

      {isEmployer && payroll && (
        <section className="card">
          <h2>Employer</h2>
          <div className="row">
            <button
              disabled={isOperator}
              onClick={() =>
                run("Authorize payroll as cUSDC operator", () =>
                  write(CUSDC, erc7984WrapperAbi, "setOperator", [payroll, maxUint48]),
                )
              }
            >
              {isOperator ? "Payroll authorized" : "3. Authorize payroll to pull cUSDC"}
            </button>
          </div>
          <div className="row">
            <input value={fundAmount} onChange={(e) => setFundAmount(e.target.value)} />
            <button
              onClick={() =>
                run("Fund treasury", async () => {
                  const enc = await encrypted(parseAmount(fundAmount), payroll);
                  return write(payroll, payrollAbi, "fund", [enc.handle, enc.inputProof]);
                })
              }
            >
              4. Fund treasury (encrypted)
            </button>
            <input value={withdrawAmount} onChange={(e) => setWithdrawAmount(e.target.value)} />
            <button
              onClick={() =>
                run("Withdraw from treasury", async () => {
                  const enc = await encrypted(parseAmount(withdrawAmount), payroll);
                  return write(payroll, payrollAbi, "withdraw", [enc.handle, enc.inputProof]);
                })
              }
            >
              Withdraw (encrypted)
            </button>
          </div>
          <div className="row">
            <input placeholder="employee address 0x…" value={newEmployee} onChange={(e) => setNewEmployee(e.target.value)} />
            <input placeholder="salary per period" value={newSalary} onChange={(e) => setNewSalary(e.target.value)} />
            <button
              disabled={!isAddressLike(newEmployee)}
              onClick={() =>
                run("Add employee", async () => {
                  const enc = await encrypted(parseAmount(newSalary), payroll);
                  return write(payroll, payrollAbi, "addEmployee", [getAddress(newEmployee.trim()), enc.handle, enc.inputProof]);
                })
              }
            >
              5. Add employee (encrypted salary)
            </button>
            <button
              disabled={!isAddressLike(newEmployee)}
              onClick={() =>
                run("Update salary", async () => {
                  const enc = await encrypted(parseAmount(newSalary), payroll);
                  return write(payroll, payrollAbi, "setSalary", [getAddress(newEmployee.trim()), enc.handle, enc.inputProof]);
                })
              }
            >
              Update salary
            </button>
          </div>
          <div className="row">
            <button onClick={() => run("Run payroll", () => write(payroll, payrollAbi, "runPayroll"))}>6. Run payroll</button>
          </div>
          <div className="row">
            <input placeholder="auditor address (optional)" value={auditorInput} onChange={(e) => setAuditorInput(e.target.value)} />
            <button
              disabled={!isAddressLike(auditorInput)}
              onClick={() => run("Set auditor", () => write(payroll, payrollAbi, "setAuditor", [getAddress(auditorInput.trim())]))}
            >
              Set read-only auditor
            </button>
          </div>

          <table>
            <thead>
              <tr>
                <th>Employee</th>
                <th>Salary / period</th>
                <th>Total paid</th>
                <th>Missed</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {employees.map((e) => (
                <EmployeeRow key={e} payroll={payroll} employee={e} row={employerRows[e]} onChanged={refresh} write={write} />
              ))}
            </tbody>
          </table>
        </section>
      )}

      {isAuditor && !isEmployer && payroll && (
        <section className="card">
          <h2>Auditor view</h2>
          <table>
            <thead>
              <tr><th>Employee</th><th>Salary / period</th><th>Total paid</th><th>Missed</th></tr>
            </thead>
            <tbody>
              {employees.map((e) => (
                <tr key={e}>
                  <td>{shortAddress(e)}</td>
                  <td>{show(employerRows[e]?.salary)}</td>
                  <td>{show(employerRows[e]?.paid)}</td>
                  <td>{employerRows[e]?.missed?.toString() ?? "••••"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className="card">
        <h2>What stays encrypted, and who can decrypt it</h2>
        <table>
          <thead>
            <tr><th>Data</th><th>On-chain</th><th>Who can decrypt</th></tr>
          </thead>
          <tbody>
            <tr><td>Employee salary</td><td>encrypted (euint64)</td><td>employer, that employee, auditor</td></tr>
            <tr><td>Total paid to an employee</td><td>encrypted</td><td>employer, that employee, auditor</td></tr>
            <tr><td>Treasury balance</td><td>encrypted</td><td>employer, auditor</td></tr>
            <tr><td>Amount paid in a period</td><td>encrypted</td><td>employer, auditor</td></tr>
            <tr><td>“Treasury covers next payroll”</td><td>encrypted, publicly decryptable</td><td>anyone (one bit only)</td></tr>
            <tr><td>Employee addresses, period count, timing</td><td>public</td><td>anyone</td></tr>
          </tbody>
        </table>
      </section>

      <footer className="muted">
        Token: Zama cUSDCMock {shortAddress(CUSDC)} wrapping USDCMock {shortAddress(USDC)} · Relayer {ZAMA_BSC_TESTNET.relayer}
      </footer>
    </main>
  );
}

function EmployeeRow(props: {
  payroll: Address;
  employee: Address;
  row?: { salary: bigint; paid: bigint; missed: bigint };
  onChanged: () => Promise<void>;
  write: (address: Address, abi: readonly unknown[], fn: string, args?: unknown[]) => Promise<Hex>;
}) {
  const [active, setActive] = useState<boolean>();
  useEffect(() => {
    publicClient
      .readContract({ address: props.payroll, abi: payrollAbi, functionName: "isActive", args: [props.employee] } as never)
      .then((v) => setActive(Boolean(v)));
  }, [props.payroll, props.employee, props.row]);
  return (
    <tr>
      <td>
        <a href={`${BSC_TESTNET_EXPLORER}/address/${props.employee}`} target="_blank" rel="noreferrer">
          {shortAddress(props.employee)}
        </a>{" "}
        {active === false && <span className="pill bad">paused</span>}
      </td>
      <td>{props.row ? `${formatAmount(props.row.salary)} cUSDC` : "••••"}</td>
      <td>{props.row ? `${formatAmount(props.row.paid)} cUSDC` : "••••"}</td>
      <td>{props.row ? props.row.missed.toString() : "••••"}</td>
      <td>
        <button
          onClick={async () => {
            await props.write(props.payroll, payrollAbi, "setEmployeeActive", [props.employee, !active]);
            await props.onChanged();
            setActive(!active);
          }}
        >
          {active ? "Pause" : "Resume"}
        </button>
      </td>
    </tr>
  );
}
