// Live check of the Uniswap Trading API leg through the Muse connector.
// Runs check_approval, quote and the /swap calldata build against the real
// API and records the evidence. Nothing is signed or broadcast.
//
//   npx tsx scripts/check-uniswap.ts [swapperAddress]
//
// Default swapper is the project farming wallet. Amounts are tiny and the
// calls are read only: quotes and calldata construction move no funds.

import { writeFileSync } from "node:fs";
import { UniswapClient } from "../src/uniswap/client.js";

const SWAPPER = process.argv[2] ?? "0xde824722D4515661824727D3e457419d95d842A2";
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const NATIVE = "0x0000000000000000000000000000000000000000";
const AMOUNT = "10000000000000000"; // 0.01 ETH

const client = new UniswapClient();
const lines: string[] = [];
const log = (line: string) => {
  lines.push(line);
  console.log(line);
};

log(`Uniswap Trading API live check, ${new Date().toISOString()}`);
log(`swapper: ${SWAPPER}`);

const approval = await client.checkApproval({
  walletAddress: SWAPPER,
  token: WETH,
  amount: AMOUNT,
  chainId: 1,
});
log(
  `check_approval WETH: approval ${approval.approval ? "REQUIRED (tx returned)" : "not needed"}, cancel ${approval.cancel ? "REQUIRED" : "null"}`,
);

const plan = await client.planSwap({
  tokenIn: NATIVE,
  tokenOut: USDT,
  tokenInChainId: 1,
  tokenOutChainId: 1,
  type: "EXACT_INPUT",
  amount: AMOUNT,
  swapper: SWAPPER,
  slippageTolerance: 0.5,
});
log(`quote routing: ${plan.quote.routing}`);
log(`quote route: ${plan.quote.quote.routeString ?? "n/a"}`);
log(`quote input: ${plan.quote.quote.input.amount} ${plan.quote.quote.input.token}`);
log(`quote output: ${plan.quote.quote.output.amount} ${plan.quote.quote.output.token}`);
log(`quote priceImpact: ${plan.quote.quote.priceImpact ?? "n/a"}, gasFeeUSD: ${plan.quote.quote.gasFeeUSD ?? "n/a"}`);
if (!plan.swap) {
  throw new Error("expected a swap transaction for a CLASSIC route");
}
log(`swap calldata built: to ${plan.swap.swap.to}, chainId ${plan.swap.swap.chainId}, value ${plan.swap.swap.value}`);
log("no transaction was signed or broadcast");

writeFileSync(
  new URL("../docs/evidence/uniswap-check-2026-12-04.txt", import.meta.url),
  lines.join("\n") + "\n",
);
log("evidence written to docs/evidence/uniswap-check-2026-12-04.txt");
