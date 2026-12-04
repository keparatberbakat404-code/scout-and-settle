/**
 * Hedera mirror node reads. Read-only and key-free: balances and account
 * metadata come from the public mirror REST API, so the ledger and the
 * dashboard can show live balances before (and without ever) holding
 * private keys.
 */
import {
  mirrorNodeBaseUrl,
  tinybarToHbar,
  type HederaNetwork,
} from "./accounts.js";

export interface MirrorAccount {
  accountId: string;
  evmAddress: string | null;
  keyType: string | null;
  balanceTinybar: number;
  balanceHbar: string;
  deleted: boolean;
}

interface MirrorAccountResponse {
  account: string;
  evm_address?: string | null;
  key?: { _type?: string } | null;
  balance?: { balance?: number };
  deleted?: boolean;
}

export function parseMirrorAccount(raw: MirrorAccountResponse): MirrorAccount {
  const tinybar = raw.balance?.balance ?? 0;
  return {
    accountId: raw.account,
    evmAddress: raw.evm_address ?? null,
    keyType: raw.key?._type ?? null,
    balanceTinybar: tinybar,
    balanceHbar: tinybarToHbar(tinybar),
    deleted: raw.deleted ?? false,
  };
}

export async function fetchAccount(
  network: HederaNetwork,
  accountId: string,
  fetchFn: typeof fetch = fetch,
): Promise<MirrorAccount> {
  const url = `${mirrorNodeBaseUrl(network)}/api/v1/accounts/${accountId}`;
  const res = await fetchFn(url);
  if (!res.ok) {
    throw new Error(`mirror node ${url} -> HTTP ${res.status}`);
  }
  return parseMirrorAccount((await res.json()) as MirrorAccountResponse);
}
