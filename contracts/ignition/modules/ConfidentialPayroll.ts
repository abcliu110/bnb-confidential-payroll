import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

/** Zama cUSDCMock (ERC-7984 wrapper of USDCMock) on BNB Smart Chain testnet. */
const CUSDC_MOCK_BSC_TESTNET = '0xbD875FBC6048461f703691793049Da082CeF9e78';

export default buildModule('ConfidentialPayrollModule', (m) => {
  const token = m.getParameter('token', CUSDC_MOCK_BSC_TESTNET);
  const employer = m.getParameter('employer', m.getAccount(0));
  const payroll = m.contract('ConfidentialPayroll', [token, employer]);
  return { payroll };
});
