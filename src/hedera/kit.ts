/**
 * Hedera Agent Kit plumbing: run the kit's core-plugin tools directly
 * (no LLM in the loop) against an SDK client whose operator is one of
 * our roles (signing.ts).
 *
 * Kit facts this module relies on (verified against
 * @hashgraph/hedera-agent-kit 4.2.0, 2026-12-04):
 * - A plugin is `{ name, tools: (context) => Tool[] }`; a tool runs as
 *   `tool.execute(client, context, params)` and resolves to
 *   `{ raw, humanMessage }` where raw.status is "SUCCESS" or "ERROR"
 *   (transaction tools do not throw for receipt/precheck failures; the
 *   SDK status lands in raw.errorCode and the id in raw.transactionId).
 * - transfer_hbar_tool params: `{ transfers: [{ accountId, amount }],
 *   sourceAccountId?, transactionMemo? }` with amounts in HBAR; the
 *   kit's normaliser appends the balancing debit on the source account.
 * - The kit ships NO generic contract-call tool (its EVM plugin covers
 *   ERC20/ERC721 only), so the SaucerSwap swap executes as an SDK
 *   ContractExecuteTransaction over the call the custom tool builds
 *   (treasury.ts) — the fallback ARCHITECTURE.md already records.
 */
import {
  AgentMode,
  type Context,
  type Plugin,
  type Tool,
} from "@hashgraph/hedera-agent-kit";
import {
  coreAccountPlugin,
  coreTokenPlugin,
} from "@hashgraph/hedera-agent-kit/plugins";
import type { Client } from "@hiero-ledger/sdk";
import { clientForRole, type SignerRole } from "./signing.js";
import type { HederaConfig } from "./accounts.js";

export interface KitTxResult {
  txId: string;
  status: string;
  /** Newly created account id (create_account_tool), else null. */
  accountId: string | null;
}

export function autonomousContext(accountId: string): Context {
  return { accountId, mode: AgentMode.AUTONOMOUS };
}

function findTool(plugin: Plugin, context: Context, method: string): Tool {
  // Kit tools carry the stable id in `method` (e.g. "transfer_hbar_tool");
  // `name` is a human label ("Transfer HBAR"), so match on method.
  const tool = plugin.tools(context).find((t) => t.method === method);
  if (!tool) throw new Error(`Agent Kit tool not found: ${method}`);
  return tool;
}

interface KitToolOutput {
  raw?: {
    status?: string;
    transactionId?: string;
    accountId?: { toString(): string } | string | null;
    errorCode?: string;
    error?: string;
  };
  humanMessage?: string;
}

/**
 * Execute one kit transaction tool with the given role as operator and
 * return its confirmed transaction id. Throws with the kit's structured
 * error fields when the tool reports anything but SUCCESS.
 */
export async function runKitTransaction(
  config: HederaConfig,
  role: SignerRole,
  plugin: Plugin,
  method: string,
  params: Record<string, unknown>,
): Promise<KitTxResult> {
  const { accountId, client } = openRoleClient(config, role);
  try {
    const context = autonomousContext(accountId);
    const tool = findTool(plugin, context, method);
    const out = (await tool.execute(client, context, params)) as KitToolOutput;
    const raw = out.raw ?? {};
    if (raw.status !== "SUCCESS" || !raw.transactionId) {
      throw new Error(
        `Agent Kit ${method} failed: status=${raw.status ?? "?"} ` +
          `errorCode=${raw.errorCode ?? "?"} error=${raw.error ?? out.humanMessage ?? "?"}`,
      );
    }
    return {
      txId: raw.transactionId,
      status: raw.status,
      accountId: raw.accountId ? raw.accountId.toString() : null,
    };
  } finally {
    client.close();
  }
}

function openRoleClient(
  config: HederaConfig,
  role: SignerRole,
): { accountId: string; client: Client } {
  const client = clientForRole(config, role);
  const operator = client.operatorAccountId;
  if (!operator) throw new Error(`client for role ${role} has no operator`);
  return { accountId: operator.toString(), client };
}

/** HBAR transfer via the kit's core account plugin (transfer_hbar_tool). */
export async function kitTransferHbar(
  config: HederaConfig,
  fromRole: SignerRole,
  transfers: { accountId: string; amountHbar: number }[],
  memo?: string,
): Promise<KitTxResult> {
  return runKitTransaction(config, fromRole, coreAccountPlugin, "transfer_hbar_tool", {
    transfers: transfers.map((t) => ({ accountId: t.accountId, amount: t.amountHbar })),
    ...(memo ? { transactionMemo: memo } : {}),
  });
}

/**
 * Account creation via the kit's core account plugin
 * (create_account_tool). The new account's key is the supplied public
 * key; its private half never leaves the local keys file.
 */
export async function kitCreateAccount(
  config: HederaConfig,
  payerRole: SignerRole,
  args: { publicKeyHex: string; initialBalanceHbar: number; memo?: string },
): Promise<KitTxResult> {
  return runKitTransaction(config, payerRole, coreAccountPlugin, "create_account_tool", {
    publicKey: args.publicKeyHex,
    initialBalance: args.initialBalanceHbar,
    ...(args.memo ? { accountMemo: args.memo } : {}),
  });
}

/** Token association via the kit's core token plugin (associate_token_tool). */
export async function kitAssociateToken(
  config: HederaConfig,
  role: SignerRole,
  accountId: string,
  tokenIds: string[],
): Promise<KitTxResult> {
  return runKitTransaction(config, role, coreTokenPlugin, "associate_token_tool", {
    accountId,
    tokenIds,
  });
}
