import assert from "node:assert/strict";
import {
  UniswapApiError,
  UniswapClient,
  type ApiResult,
  type Transport,
} from "../src/uniswap/client.js";

const SWAPPER = "0xde824722D4515661824727D3e457419d95d842A2";
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const NATIVE = "0x0000000000000000000000000000000000000000";

const approvalTx = {
  to: WETH,
  from: SWAPPER,
  data: "0x095ea7b3",
  value: "0x00",
  chainId: 1,
};
const swapTx = {
  to: "0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85",
  from: SWAPPER,
  data: "0x3593564c",
  value: "0x0",
  chainId: 1,
};
const quoteBody = {
  requestId: "req-1",
  routing: "CLASSIC",
  permitData: null,
  permitTransaction: null,
  swapTransaction: swapTx,
  quote: {
    quoteId: "q-1",
    chainId: 1,
    swapper: SWAPPER,
    tradeType: "EXACT_INPUT",
    input: { amount: "1000", token: WETH },
    output: { amount: "2000", token: USDT, recipient: SWAPPER },
  },
};

function fakeTransport(handler: (command: string, payload: any) => ApiResult<unknown>): {
  transport: Transport;
  calls: { command: string; payload: any }[];
} {
  const calls: { command: string; payload: any }[] = [];
  const transport: Transport = async (command, payload) => {
    calls.push({ command, payload });
    return handler(command, payload);
  };
  return { transport, calls };
}

// ERC20 input: planSwap runs approval check, quote, then swap, in that order,
// and /swap receives the inner quote object from the quote response.
{
  const { transport, calls } = fakeTransport((command) => {
    if (command === "check_approval") {
      return { status: 200, body: { requestId: "a-1", approval: approvalTx, cancel: null } };
    }
    if (command === "quote") return { status: 200, body: quoteBody };
    if (command === "swap") return { status: 200, body: { swap: swapTx } };
    throw new Error(`unexpected command ${command}`);
  });
  const client = new UniswapClient(transport);
  const plan = await client.planSwap({
    tokenIn: WETH,
    tokenOut: USDT,
    tokenInChainId: 1,
    tokenOutChainId: 1,
    type: "EXACT_INPUT",
    amount: "1000",
    swapper: SWAPPER,
  });
  assert.deepEqual(
    calls.map((c) => c.command),
    ["check_approval", "quote", "swap"],
  );
  assert.equal(plan.approval?.approval?.to, WETH);
  assert.equal(plan.quote.routing, "CLASSIC");
  assert.equal(plan.swap?.swap.to, swapTx.to);
  const swapPayload = calls[2].payload as { quote: { quoteId: string } };
  assert.equal(swapPayload.quote.quoteId, "q-1");
}

// Native input: the approval check is skipped because native currency
// needs no allowance.
{
  const { transport, calls } = fakeTransport((command) => {
    if (command === "quote") return { status: 200, body: quoteBody };
    if (command === "swap") return { status: 200, body: { swap: swapTx } };
    throw new Error(`unexpected command ${command}`);
  });
  const client = new UniswapClient(transport);
  const plan = await client.planSwap({
    tokenIn: NATIVE,
    tokenOut: USDT,
    tokenInChainId: 1,
    tokenOutChainId: 1,
    type: "EXACT_INPUT",
    amount: "1000",
    swapper: SWAPPER,
  });
  assert.deepEqual(
    calls.map((c) => c.command),
    ["quote", "swap"],
  );
  assert.equal(plan.approval, null);
}

// UniswapX routing: no /swap call, because those quotes go through the
// order flow instead.
{
  const { transport, calls } = fakeTransport((command) => {
    if (command === "quote") {
      return { status: 200, body: { ...quoteBody, routing: "DUTCH_V2" } };
    }
    throw new Error(`unexpected command ${command}`);
  });
  const client = new UniswapClient(transport);
  const plan = await client.planSwap({
    tokenIn: NATIVE,
    tokenOut: USDT,
    tokenInChainId: 1,
    tokenOutChainId: 1,
    type: "EXACT_INPUT",
    amount: "1000",
    swapper: SWAPPER,
  });
  assert.deepEqual(
    calls.map((c) => c.command),
    ["quote"],
  );
  assert.equal(plan.swap, null);
}

// A non 2xx response surfaces as UniswapApiError with the status attached.
{
  const { transport } = fakeTransport(() => ({
    status: 401,
    body: { error: "unauthorized" },
  }));
  const client = new UniswapClient(transport);
  await assert.rejects(
    () =>
      client.getQuote({
        tokenIn: NATIVE,
        tokenOut: USDT,
        tokenInChainId: 1,
        tokenOutChainId: 1,
        type: "EXACT_INPUT",
        amount: "1000",
        swapper: SWAPPER,
      }),
    (err: unknown) => err instanceof UniswapApiError && err.status === 401,
  );
}

console.log("uniswap client tests: all passed");
