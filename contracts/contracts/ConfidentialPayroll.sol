// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title ConfidentialPayroll
/// @notice Confidential stablecoin payroll on Zama's FHEVM (BNB Smart Chain testnet).
///
/// An employer funds a treasury with an ERC-7984 confidential token (Zama cUSDCMock on BSC testnet)
/// and assigns each employee an encrypted per-period salary. Running payroll pays every active
/// employee in one transaction. Salaries, paid amounts and the treasury balance stay encrypted
/// on-chain; only the parties listed in the access table below can decrypt them.
///
/// Access ("who can decrypt what"):
///  - salary of employee E ........ employer, E, auditor (if set)
///  - total paid to employee E .... employer, E, auditor (if set)
///  - treasury balance ............ employer, auditor (if set)
///  - total payroll per period .... employer, auditor (if set)
///  - "treasury covers next payroll" flag ... publicly decryptable (one bit, no amounts)
///  - public observers ............ employee addresses, period count, timing. Never amounts.
///
/// Payment semantics: ERC-7984 transfers move 0 when the sender balance is insufficient, so a
/// payroll run never reverts for lack of funds and never reveals a shortfall on-chain. An employee
/// is paid in full or not at all for a period; unpaid employees are counted in an encrypted
/// "missed payments" counter that only the employer (and auditor) can read.
contract ConfidentialPayroll is ZamaMultiChainConfig, Ownable2Step {
    IERC7984 public immutable token;

    /// @notice Maximum employees processed in one payroll run (bounds FHE gas / HCU usage).
    uint256 public constant MAX_EMPLOYEES = 50;

    struct Employee {
        bool registered;
        bool active;
        euint64 salary;
        euint64 totalPaid;
        euint64 missedPayments;
    }

    address[] private _employees;
    mapping(address employee => Employee) private _records;

    address public auditor;
    uint256 public periodsRun;
    uint64 public lastRunAt;

    euint64 private _treasury;
    euint64 private _periodPayroll;
    euint64 private _totalPaidOut;
    ebool private _solvent;

    event Funded(address indexed from);
    event Withdrawn(address indexed to);
    event EmployeeAdded(address indexed employee);
    event SalaryUpdated(address indexed employee);
    event EmployeeActiveSet(address indexed employee, bool active);
    event PayrollRun(uint256 indexed period, uint256 employeesPaid);
    event AuditorSet(address indexed auditor);

    error NotEmployerOrEmployee();
    error UnknownEmployee(address employee);
    error AlreadyRegistered(address employee);
    error TooManyEmployees(uint256 count);
    error ZeroAddress();

    constructor(IERC7984 token_, address employer_) Ownable(employer_) {
        if (address(token_) == address(0) || employer_ == address(0)) revert ZeroAddress();
        token = token_;
        _treasury = FHE.asEuint64(0);
        _periodPayroll = FHE.asEuint64(0);
        _totalPaidOut = FHE.asEuint64(0);
        _allowTreasury();
        FHE.allowThis(_periodPayroll);
        FHE.allow(_periodPayroll, employer_);
        FHE.allowThis(_totalPaidOut);
        FHE.allow(_totalPaidOut, employer_);
    }

    // ---------------------------------------------------------------------
    // Treasury
    // ---------------------------------------------------------------------

    /// @notice Pulls an encrypted amount of the confidential token from the employer into the treasury.
    /// @dev The employer must first call token.setOperator(payroll, expiry).
    function fund(externalEuint64 encryptedAmount, bytes calldata inputProof) external onlyOwner {
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        FHE.allowTransient(amount, address(token));
        euint64 received = token.confidentialTransferFrom(msg.sender, address(this), amount);
        _treasury = FHE.add(_treasury, received);
        _allowTreasury();
        _refreshSolvency();
        emit Funded(msg.sender);
    }

    /// @notice Returns an encrypted amount from the treasury to the employer (0 if treasury is short).
    function withdraw(externalEuint64 encryptedAmount, bytes calldata inputProof) external onlyOwner {
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        FHE.allowTransient(amount, address(token));
        euint64 sent = token.confidentialTransfer(owner(), amount);
        _treasury = FHE.sub(_treasury, sent);
        _allowTreasury();
        _refreshSolvency();
        emit Withdrawn(owner());
    }

    // ---------------------------------------------------------------------
    // Employees
    // ---------------------------------------------------------------------

    /// @notice Registers an employee with an encrypted per-period salary.
    function addEmployee(address employee, externalEuint64 encryptedSalary, bytes calldata inputProof)
        external
        onlyOwner
    {
        if (employee == address(0)) revert ZeroAddress();
        if (_records[employee].registered) revert AlreadyRegistered(employee);
        if (_employees.length >= MAX_EMPLOYEES) revert TooManyEmployees(_employees.length);

        euint64 salary = FHE.fromExternal(encryptedSalary, inputProof);
        Employee storage e = _records[employee];
        e.registered = true;
        e.active = true;
        e.salary = salary;
        e.totalPaid = FHE.asEuint64(0);
        e.missedPayments = FHE.asEuint64(0);
        _employees.push(employee);

        _allowSalary(employee);
        _allowEmployeeTotals(employee);
        _refreshSolvency();
        emit EmployeeAdded(employee);
    }

    /// @notice Replaces an employee's encrypted salary.
    function setSalary(address employee, externalEuint64 encryptedSalary, bytes calldata inputProof)
        external
        onlyOwner
    {
        Employee storage e = _records[employee];
        if (!e.registered) revert UnknownEmployee(employee);
        e.salary = FHE.fromExternal(encryptedSalary, inputProof);
        _allowSalary(employee);
        _refreshSolvency();
        emit SalaryUpdated(employee);
    }

    /// @notice Pauses or resumes an employee without deleting their history.
    function setEmployeeActive(address employee, bool active) external onlyOwner {
        Employee storage e = _records[employee];
        if (!e.registered) revert UnknownEmployee(employee);
        e.active = active;
        _refreshSolvency();
        emit EmployeeActiveSet(employee, active);
    }

    /// @notice Sets (or clears, with address(0)) a read-only auditor that can decrypt every amount.
    function setAuditor(address auditor_) external onlyOwner {
        auditor = auditor_;
        if (auditor_ != address(0)) {
            FHE.allow(_treasury, auditor_);
            FHE.allow(_periodPayroll, auditor_);
            FHE.allow(_totalPaidOut, auditor_);
            for (uint256 i = 0; i < _employees.length; i++) {
                _allowSalary(_employees[i]);
                _allowEmployeeTotals(_employees[i]);
            }
        }
        emit AuditorSet(auditor_);
    }

    // ---------------------------------------------------------------------
    // Payroll
    // ---------------------------------------------------------------------

    /// @notice Pays every active employee their encrypted salary for one period.
    function runPayroll() external onlyOwner {
        euint64 treasury = _treasury;
        euint64 paidThisPeriod = FHE.asEuint64(0);
        uint256 n = _employees.length;

        for (uint256 i = 0; i < n; i++) {
            address employee = _employees[i];
            Employee storage e = _records[employee];
            if (!e.active) continue;

            euint64 salary = e.salary;
            FHE.allowTransient(salary, address(token));
            euint64 sent = token.confidentialTransfer(employee, salary);

            e.totalPaid = FHE.add(e.totalPaid, sent);
            ebool missed = FHE.lt(sent, salary);
            e.missedPayments = FHE.add(e.missedPayments, FHE.select(missed, FHE.asEuint64(1), FHE.asEuint64(0)));
            _allowEmployeeTotals(employee);

            treasury = FHE.sub(treasury, sent);
            paidThisPeriod = FHE.add(paidThisPeriod, sent);
        }

        _treasury = treasury;
        _periodPayroll = paidThisPeriod;
        _totalPaidOut = FHE.add(_totalPaidOut, paidThisPeriod);
        _allowTreasury();
        FHE.allowThis(_periodPayroll);
        FHE.allow(_periodPayroll, owner());
        FHE.allowThis(_totalPaidOut);
        FHE.allow(_totalPaidOut, owner());
        if (auditor != address(0)) {
            FHE.allow(_periodPayroll, auditor);
            FHE.allow(_totalPaidOut, auditor);
        }

        periodsRun += 1;
        lastRunAt = uint64(block.timestamp);
        _refreshSolvency();
        emit PayrollRun(periodsRun, n);
    }

    // ---------------------------------------------------------------------
    // Views (return handles; decryption is enforced by the Zama ACL)
    // ---------------------------------------------------------------------

    function treasuryBalance() external view returns (euint64) {
        return _treasury;
    }

    function lastPeriodPayroll() external view returns (euint64) {
        return _periodPayroll;
    }

    function totalPaidOut() external view returns (euint64) {
        return _totalPaidOut;
    }

    /// @notice Encrypted flag: true when the treasury covers one full payroll of active employees.
    function isSolvent() external view returns (ebool) {
        return _solvent;
    }

    function salaryOf(address employee) external view returns (euint64) {
        return _records[employee].salary;
    }

    function totalPaidTo(address employee) external view returns (euint64) {
        return _records[employee].totalPaid;
    }

    function missedPaymentsOf(address employee) external view returns (euint64) {
        return _records[employee].missedPayments;
    }

    function isEmployee(address employee) external view returns (bool) {
        return _records[employee].registered;
    }

    function isActive(address employee) external view returns (bool) {
        return _records[employee].active;
    }

    function employeeCount() external view returns (uint256) {
        return _employees.length;
    }

    function employeeAt(uint256 index) external view returns (address) {
        return _employees[index];
    }

    function employees() external view returns (address[] memory) {
        return _employees;
    }

    /// @notice Re-grants ACL permissions, e.g. after the employer changes through ownership transfer.
    function refreshAccess() external {
        if (msg.sender != owner() && !_records[msg.sender].registered && msg.sender != auditor) {
            revert NotEmployerOrEmployee();
        }
        _allowTreasury();
        FHE.allowThis(_periodPayroll);
        FHE.allow(_periodPayroll, owner());
        FHE.allowThis(_totalPaidOut);
        FHE.allow(_totalPaidOut, owner());
        for (uint256 i = 0; i < _employees.length; i++) {
            _allowSalary(_employees[i]);
            _allowEmployeeTotals(_employees[i]);
        }
        if (FHE.isInitialized(_solvent)) {
            FHE.allowThis(_solvent);
            FHE.makePubliclyDecryptable(_solvent);
        }
    }

    // ---------------------------------------------------------------------
    // Internal ACL helpers
    // ---------------------------------------------------------------------

    function _allowTreasury() private {
        FHE.allowThis(_treasury);
        FHE.allow(_treasury, owner());
        if (auditor != address(0)) FHE.allow(_treasury, auditor);
    }

    function _allowSalary(address employee) private {
        Employee storage e = _records[employee];
        FHE.allowThis(e.salary);
        FHE.allow(e.salary, owner());
        FHE.allow(e.salary, employee);
        if (auditor != address(0)) FHE.allow(e.salary, auditor);
    }

    function _allowEmployeeTotals(address employee) private {
        Employee storage e = _records[employee];
        FHE.allowThis(e.totalPaid);
        FHE.allow(e.totalPaid, owner());
        FHE.allow(e.totalPaid, employee);
        FHE.allowThis(e.missedPayments);
        FHE.allow(e.missedPayments, owner());
        FHE.allow(e.missedPayments, employee);
        if (auditor != address(0)) {
            FHE.allow(e.totalPaid, auditor);
            FHE.allow(e.missedPayments, auditor);
        }
    }

    function _refreshSolvency() private {
        euint64 due = FHE.asEuint64(0);
        for (uint256 i = 0; i < _employees.length; i++) {
            Employee storage e = _records[_employees[i]];
            if (e.active) due = FHE.add(due, e.salary);
        }
        _solvent = FHE.ge(_treasury, due);
        FHE.allowThis(_solvent);
        FHE.makePubliclyDecryptable(_solvent);
    }
}
