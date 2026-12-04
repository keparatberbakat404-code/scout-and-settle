// Uniswap Trading API client.
//
// The API key never enters this process. Every call is delegated to the
// Muse custom connector helper for `custom.uniswap-trading-api`, which
// attaches the registered credential as the `x-api-key` header through the
// surrogate exchange. The helper path can be overridden with the
// UNISWAP_CONNECTOR_HELPER environment variable.
//
// This client only reads quotes and builds unsigned transactions. Signing
// and broadcasting stay with the caller and its own wallet keys.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_HELPER_PATH =
  "/home/hatch/workspace/custom-connectors/custom.uniswap-trading-api/bin/uniswap_call.py";

export type ApiResult<T> = { status: number; body: T };

export type Transport = (
  command: "quote" | "check_approval" | "swap",
  payload: unknown,
) => Promise<ApiResult<unknown>>;

export class UniswapApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super(`Uniswap Trading API request failed with HTTP ${status}`);
    this.name = "UniswapApiError";
    this.status = status;
    this.body = body;
  }
}

/** Transport that runs the connector helper as a subprocess. */
export function connectorTransport(helperPath: string = DEFAULT_HELPER_PATH): Transport {
  return async (command, payload) => {
    const { stdout } = await execFileAsync(
      "python3",
      [helperPath, command, JSON.stringify(payload)],
      { maxBuffer: 16 * 1024 * 1024, timeout: 90_000 },
    );
    const parsed = JSON.parse(stdout) as ApiResult<unknown>;
    return parsed;
  };
}

export interface EvmTransaction {
  to: string;
  from: string;
  data: string;
  value: string;
  chainId: number;
  gasLimit?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
}

export interface CheckApprovalRequest {
  walletAddress: string;
  token: string;
  amount: string;
  chainId: number;
  includeGasInfo?: boolean;
}

export interface CheckApprovalResponse {
  requestId: string;
  approval: EvmTransaction | null;
  cancel: EvmTransaction | null;
}

export interface QuoteRequest {
  tokenIn: string;
  tokenOut: string;
  tokenInChainId: number;
  tokenOutChainId: number;
  type: "EXACT_INPUT" | "EXACT_OUTPUT";
  amount: string;
  swapper: string;
  slippageTolerance?: number;
  routingPreference?: "BEST_PRICE" | "FASTEST";
  protocols?: string[];
}

export interface QuoteResponse {
  requestId: string;
  routing: string;
  permitData: unknown;
  permitTransaction: EvmTransaction | null;
  swapTransaction: EvmTransaction | null;
  quote: {
    quoteId: string;
    chainId: number;
    swapper: string;
    tradeType: string;
    input: { amount: string; token: string; maximumAmount?: string };
    output: { amount: string; token: string; recipient: string; minimumAmount?: string };
    routeString?: string;
    priceImpact?: number;
    gasFeeUSD?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface CreateSwapRequest {
  quote: QuoteResponse["quote"];
  permitData?: unknown;
  signature?: string;
  simulateTransaction?: boolean;
  refreshGasPrice?: boolean;
}

export interface CreateSwapResponse {
  requestId?: string;
  swap: EvmTransaction;
  gasFee?: string;
  [key: string]: unknown;
}

export interface SwapPlan {
  approval: CheckApprovalResponse | null;
  quote: QuoteResponse;
  /** Unsigned swap transaction, present for CLASSIC-style routes. */
  swap: CreateSwapResponse | null;
}

export class UniswapClient {
  private readonly transport: Transport;

  constructor(transport: Transport = connectorTransport()) {
    this.transport = transport;
  }

  private async call<T>(command: "quote" | "check_approval" | "swap", payload: unknown): Promise<T> {
    const { status, body } = await this.transport(command, payload);
    if (status < 200 || status >= 300) {
      throw new UniswapApiError(status, body);
    }
    return body as T;
  }

  checkApproval(req: CheckApprovalRequest): Promise<CheckApprovalResponse> {
    return this.call<CheckApprovalResponse>("check_approval", req);
  }

  getQuote(req: QuoteRequest): Promise<QuoteResponse> {
    return this.call<QuoteResponse>("quote", req);
  }

  /**
   * Build the unsigned swap transaction for a quote. The quote response
   * carries everything the /swap endpoint needs: the inner quote object,
   * plus permitData and a signature when the quote asked for a Permit2
   * signature first.
   */
  createSwap(quoteResponse: QuoteResponse, opts: Omit<CreateSwapRequest, "quote"> = {}): Promise<CreateSwapResponse> {
    const payload: CreateSwapRequest = { quote: quoteResponse.quote, ...opts };
    if (payload.permitData === undefined && quoteResponse.permitData != null) {
      payload.permitData = quoteResponse.permitData;
    }
    return this.call<CreateSwapResponse>("swap", payload);
  }

  /**
   * The documented three step flow: check_approval, then quote, then swap.
   * The approval check runs only for ERC20 inputs, because native currency
   * needs no allowance. Nothing is signed or broadcast here.
   */
  async planSwap(req: QuoteRequest): Promise<SwapPlan> {
    const isNativeIn = req.tokenIn === "0x0000000000000000000000000000000000000000";
    const approval = isNativeIn
      ? null
      : await this.checkApproval({
          walletAddress: req.swapper,
          token: req.tokenIn,
          amount: req.amount,
          chainId: req.tokenInChainId,
        });
    const quote = await this.getQuote(req);
    const swap =
      quote.routing === "CLASSIC" || quote.routing === "WRAP" || quote.routing === "UNWRAP" || quote.routing === "BRIDGE"
        ? await this.createSwap(quote)
        : null;
    return { approval, quote, swap };
  }
}
