import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, maxUint48, parseUnits, zeroHash } from 'viem';

/**
 * ConfidentialPayroll integration tests on the Hardhat cleartext FHEVM stack
 * (the same FHE semantics as BSC testnet, executed locally).
 *
 * Token units: cUSDCMock has 6 decimals, so 1 cUSDC = 1_000_000 units.
 */
void describe('ConfidentialPayroll', async function () {
  const connection = await network.create();
  const { fhevm, viem } = connection;
  const publicClient = await viem.getPublicClient();
  const [employer, alice, bob, carol, auditor, stranger] = await viem.getWalletClients();

  const USDC = (n: string | number) => parseUnits(String(n), 6);

  async function deployFixture() {
    const usdc = await viem.deployContract('MockUSDC');
    const cusdc = await viem.deployContract('MockConfidentialUSDC', [usdc.address]);
    const payroll = await viem.deployContract('ConfidentialPayroll', [cusdc.address, employer.account.address]);

    // Employer gets public mock USDC and shields it into cUSDC.
    await usdc.write.mint([employer.account.address, USDC(100_000)]);
    await usdc.write.approve([cusdc.address, USDC(100_000)]);
    await cusdc.write.wrap([employer.account.address, USDC(100_000)]);

    // Employer authorizes the payroll contract to pull cUSDC (ERC-7984 operator model).
    await cusdc.write.setOperator([payroll.address, Number(maxUint48)]);

    return { usdc, cusdc, payroll };
  }

  async function encryptFor(contract: `0x${string}`, user: `0x${string}`, value: bigint) {
    return fhevm.helpers.encryptUint64({ value, contractAddress: contract, userAddress: user });
  }

  async function decryptAs(
    handle: `0x${string}`,
    contract: `0x${string}`,
    user: `0x${string}`,
  ): Promise<bigint> {
    return fhevm.helpers.decryptUint64({ euint64: handle, contractAddress: contract, userAddress: user });
  }

  async function fund(payroll: any, amount: bigint) {
    const enc = await encryptFor(payroll.address, employer.account.address, amount);
    await payroll.write.fund([enc.externalEuint64, enc.inputProof]);
  }

  async function addEmployee(payroll: any, employee: `0x${string}`, salary: bigint) {
    const enc = await encryptFor(payroll.address, employer.account.address, salary);
    await payroll.write.addEmployee([employee, enc.externalEuint64, enc.inputProof]);
  }

  void it('starts with an encrypted zero treasury that only the employer can read', async function () {
    const { payroll } = await deployFixture();
    const treasury = await payroll.read.treasuryBalance();
    assert.notEqual(treasury, zeroHash);
    assert.equal(await decryptAs(treasury, payroll.address, employer.account.address), 0n);
    await assert.rejects(decryptAs(treasury, payroll.address, stranger.account.address));
  });

  void it('shields USDC into cUSDC and funds the treasury confidentially', async function () {
    const { cusdc, payroll } = await deployFixture();
    const employerCusdc = await cusdc.read.confidentialBalanceOf([employer.account.address]);
    assert.equal(await decryptAs(employerCusdc, cusdc.address, employer.account.address), USDC(100_000));

    await fund(payroll, USDC(10_000));

    const treasury = await payroll.read.treasuryBalance();
    assert.equal(await decryptAs(treasury, payroll.address, employer.account.address), USDC(10_000));

    const after = await cusdc.read.confidentialBalanceOf([employer.account.address]);
    assert.equal(await decryptAs(after, cusdc.address, employer.account.address), USDC(90_000));
  });

  void it('rejects funding, salary changes and payroll runs from non-employers', async function () {
    const { payroll } = await deployFixture();
    const enc = await encryptFor(payroll.address, stranger.account.address, USDC(1));
    const asStranger = await viem.getContractAt('ConfidentialPayroll', payroll.address, {
      client: { wallet: stranger },
    });
    await assert.rejects(asStranger.write.fund([enc.externalEuint64, enc.inputProof]));
    await assert.rejects(asStranger.write.addEmployee([alice.account.address, enc.externalEuint64, enc.inputProof]));
    await assert.rejects(asStranger.write.runPayroll());
    await assert.rejects(asStranger.write.withdraw([enc.externalEuint64, enc.inputProof]));
  });

  void it('stores encrypted salaries readable by employer and that employee only', async function () {
    const { payroll } = await deployFixture();
    await addEmployee(payroll, alice.account.address, USDC(3_000));
    await addEmployee(payroll, bob.account.address, USDC(4_500));

    assert.equal(await payroll.read.employeeCount(), 2n);
    assert.equal(getAddress(await payroll.read.employeeAt([0])), getAddress(alice.account.address));

    const aliceSalary = await payroll.read.salaryOf([alice.account.address]);
    assert.equal(await decryptAs(aliceSalary, payroll.address, employer.account.address), USDC(3_000));
    assert.equal(await decryptAs(aliceSalary, payroll.address, alice.account.address), USDC(3_000));
    // Bob cannot read Alice's salary, and a stranger cannot either.
    await assert.rejects(decryptAs(aliceSalary, payroll.address, bob.account.address));
    await assert.rejects(decryptAs(aliceSalary, payroll.address, stranger.account.address));
  });

  void it('rejects duplicate or zero-address employees', async function () {
    const { payroll } = await deployFixture();
    await addEmployee(payroll, alice.account.address, USDC(1_000));
    await assert.rejects(addEmployee(payroll, alice.account.address, USDC(2_000)));
    await assert.rejects(addEmployee(payroll, '0x0000000000000000000000000000000000000000', USDC(2_000)));
  });

  void it('pays every active employee their encrypted salary and updates balances', async function () {
    const { cusdc, payroll } = await deployFixture();
    await fund(payroll, USDC(20_000));
    await addEmployee(payroll, alice.account.address, USDC(3_000));
    await addEmployee(payroll, bob.account.address, USDC(4_500));

    await payroll.write.runPayroll();
    await payroll.write.runPayroll();

    assert.equal(await payroll.read.periodsRun(), 2n);

    const aliceBal = await cusdc.read.confidentialBalanceOf([alice.account.address]);
    const bobBal = await cusdc.read.confidentialBalanceOf([bob.account.address]);
    assert.equal(await decryptAs(aliceBal, cusdc.address, alice.account.address), USDC(6_000));
    assert.equal(await decryptAs(bobBal, cusdc.address, bob.account.address), USDC(9_000));

    const treasury = await payroll.read.treasuryBalance();
    assert.equal(await decryptAs(treasury, payroll.address, employer.account.address), USDC(5_000));

    const lastPeriod = await payroll.read.lastPeriodPayroll();
    assert.equal(await decryptAs(lastPeriod, payroll.address, employer.account.address), USDC(7_500));
    const paidOut = await payroll.read.totalPaidOut();
    assert.equal(await decryptAs(paidOut, payroll.address, employer.account.address), USDC(15_000));

    const alicePaid = await payroll.read.totalPaidTo([alice.account.address]);
    assert.equal(await decryptAs(alicePaid, payroll.address, alice.account.address), USDC(6_000));
    await assert.rejects(decryptAs(alicePaid, payroll.address, bob.account.address));
  });

  void it('pays nothing (without reverting or leaking) when the treasury cannot cover a salary', async function () {
    const { cusdc, payroll } = await deployFixture();
    await fund(payroll, USDC(5_000));
    await addEmployee(payroll, alice.account.address, USDC(3_000));
    await addEmployee(payroll, bob.account.address, USDC(4_000));

    // Solvency flag is publicly decryptable and says: not covered.
    assert.equal(await fhevm.helpers.decryptPublicBool({ ebool: await payroll.read.isSolvent() }), false);

    await payroll.write.runPayroll(); // Alice gets 3,000; Bob's 4,000 does not fit -> 0

    const aliceBal = await cusdc.read.confidentialBalanceOf([alice.account.address]);
    const bobBal = await cusdc.read.confidentialBalanceOf([bob.account.address]);
    assert.equal(await decryptAs(aliceBal, cusdc.address, alice.account.address), USDC(3_000));
    const bobHandle = bobBal as `0x${string}`;
    if (bobHandle !== zeroHash) {
      assert.equal(await decryptAs(bobHandle, cusdc.address, bob.account.address), 0n);
    }

    const bobMissed = await payroll.read.missedPaymentsOf([bob.account.address]);
    assert.equal(await decryptAs(bobMissed, payroll.address, employer.account.address), 1n);
    assert.equal(await decryptAs(bobMissed, payroll.address, bob.account.address), 1n);
    await assert.rejects(decryptAs(bobMissed, payroll.address, alice.account.address));

    const treasury = await payroll.read.treasuryBalance();
    assert.equal(await decryptAs(treasury, payroll.address, employer.account.address), USDC(2_000));
  });

  void it('reports solvency publicly as a single bit', async function () {
    const { payroll } = await deployFixture();
    await addEmployee(payroll, alice.account.address, USDC(3_000));
    assert.equal(await fhevm.helpers.decryptPublicBool({ ebool: await payroll.read.isSolvent() }), false);
    await fund(payroll, USDC(3_000));
    assert.equal(await fhevm.helpers.decryptPublicBool({ ebool: await payroll.read.isSolvent() }), true);
  });

  void it('skips paused employees and honours salary updates', async function () {
    const { cusdc, payroll } = await deployFixture();
    await fund(payroll, USDC(20_000));
    await addEmployee(payroll, alice.account.address, USDC(1_000));
    await addEmployee(payroll, bob.account.address, USDC(1_000));

    await payroll.write.setEmployeeActive([bob.account.address, false]);
    const enc = await encryptFor(payroll.address, employer.account.address, USDC(1_500));
    await payroll.write.setSalary([alice.account.address, enc.externalEuint64, enc.inputProof]);

    await payroll.write.runPayroll();

    const aliceBal = await cusdc.read.confidentialBalanceOf([alice.account.address]);
    assert.equal(await decryptAs(aliceBal, cusdc.address, alice.account.address), USDC(1_500));
    const bobBal = (await cusdc.read.confidentialBalanceOf([bob.account.address])) as `0x${string}`;
    if (bobBal !== zeroHash) assert.equal(await decryptAs(bobBal, cusdc.address, bob.account.address), 0n);
    assert.equal(await payroll.read.isActive([bob.account.address]), false);
  });

  void it('lets the employer withdraw confidentially from the treasury', async function () {
    const { cusdc, payroll } = await deployFixture();
    await fund(payroll, USDC(5_000));
    const before = await decryptAs(
      await cusdc.read.confidentialBalanceOf([employer.account.address]),
      cusdc.address,
      employer.account.address,
    );
    const enc = await encryptFor(payroll.address, employer.account.address, USDC(2_000));
    await payroll.write.withdraw([enc.externalEuint64, enc.inputProof]);

    const treasury = await payroll.read.treasuryBalance();
    assert.equal(await decryptAs(treasury, payroll.address, employer.account.address), USDC(3_000));
    const after = await decryptAs(
      await cusdc.read.confidentialBalanceOf([employer.account.address]),
      cusdc.address,
      employer.account.address,
    );
    assert.equal(after - before, USDC(2_000));
  });

  void it('grants a read-only auditor access to salaries, payouts and the treasury', async function () {
    const { payroll } = await deployFixture();
    await fund(payroll, USDC(9_000));
    await addEmployee(payroll, alice.account.address, USDC(2_000));
    await payroll.write.runPayroll();

    const salary = await payroll.read.salaryOf([alice.account.address]);
    await assert.rejects(decryptAs(salary, payroll.address, auditor.account.address));

    await payroll.write.setAuditor([auditor.account.address]);
    assert.equal(getAddress(await payroll.read.auditor()), getAddress(auditor.account.address));

    assert.equal(await decryptAs(salary, payroll.address, auditor.account.address), USDC(2_000));
    assert.equal(
      await decryptAs(await payroll.read.treasuryBalance(), payroll.address, auditor.account.address),
      USDC(7_000),
    );
    assert.equal(
      await decryptAs(await payroll.read.totalPaidTo([alice.account.address]), payroll.address, auditor.account.address),
      USDC(2_000),
    );

    // Auditor is read-only: cannot run payroll.
    const asAuditor = await viem.getContractAt('ConfidentialPayroll', payroll.address, { client: { wallet: auditor } });
    await assert.rejects(asAuditor.write.runPayroll());
  });

  void it('never exposes plaintext amounts in payroll events', async function () {
    const { payroll } = await deployFixture();
    await fund(payroll, USDC(12_345));
    await addEmployee(payroll, carol.account.address, USDC(6_789));
    const hash = await payroll.write.runPayroll();
    const receipt = await publicClient.getTransactionReceipt({ hash });
    const logs = receipt.logs.filter((l) => getAddress(l.address) === getAddress(payroll.address));
    assert.ok(logs.length >= 1);
    for (const log of logs) {
      // PayrollRun carries only the period index and employee count; no amount words.
      const data = log.data.slice(2);
      for (let i = 0; i < data.length; i += 64) {
        const word = BigInt('0x' + data.slice(i, i + 64));
        assert.notEqual(word, USDC(6_789));
        assert.notEqual(word, USDC(12_345));
      }
    }
  });
});
