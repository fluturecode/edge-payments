import type { AssetId } from '@edge-payments/domain';
import { createAccount, findAccount, type Account, type Tx } from '@edge-payments/ledger';

/** Account codes from docs/flows/accounting-policy.md, section 3. Wallet accounts carry the customer wallet id; provider accounts the provider name. */
export const chart = {
  available: (wallet: string) => `liabilities:wallet:available:${wallet}`,
  pending: (wallet: string) => `liabilities:wallet:pending:${wallet}`,
  reserved: (wallet: string) => `liabilities:wallet:reserved:${wallet}`,
  inFlight: 'liabilities:payout_in_flight',
  cash: 'assets:cash_bank',
  receivable: (provider: string) => `assets:provider_receivable:${provider}`,
  fees: (provider: string) => `expenses:processing_fees:${provider}`,
} as const;

export interface WalletAccounts {
  readonly available: Account;
  readonly pending: Account;
  readonly reserved: Account;
  readonly inFlight: Account;
  readonly cash: Account;
  readonly receivable: Account;
  readonly fees: Account;
}

interface Spec {
  readonly key: keyof WalletAccounts;
  readonly code: string;
  readonly kind: Account['kind'];
  readonly nonNegative?: boolean;
  readonly reservedPool?: boolean;
}

function specs(wallet: string, provider: string): Spec[] {
  return [
    { key: 'available', code: chart.available(wallet), kind: 'liability', nonNegative: true },
    { key: 'pending', code: chart.pending(wallet), kind: 'liability', nonNegative: true },
    { key: 'reserved', code: chart.reserved(wallet), kind: 'liability', reservedPool: true },
    { key: 'inFlight', code: chart.inFlight, kind: 'liability' },
    { key: 'cash', code: chart.cash, kind: 'asset' },
    { key: 'receivable', code: chart.receivable(provider), kind: 'asset' },
    { key: 'fees', code: chart.fees(provider), kind: 'expense' },
  ];
}

/** Find the standard accounts for a wallet, creating any that are missing. Onboarding calls this; it is safe to call again. */
export async function ensureWalletAccounts(tx: Tx, tenantId: string, wallet: string, provider: string, asset: AssetId): Promise<WalletAccounts> {
  const found: Partial<Record<keyof WalletAccounts, Account>> = {};
  for (const s of specs(wallet, provider)) {
    found[s.key] =
      (await findAccount(tx, tenantId, s.code, asset)) ??
      (await createAccount(tx, {
        tenantId,
        code: s.code,
        asset,
        kind: s.kind,
        ...(s.nonNegative !== undefined ? { nonNegative: s.nonNegative } : {}),
        ...(s.reservedPool !== undefined ? { reservedPool: s.reservedPool } : {}),
      }));
  }
  return found as WalletAccounts;
}

/** Find the standard accounts for a wallet. A missing account is an error: posting to a guessed account would be worse than refusing. */
export async function loadWalletAccounts(tx: Tx, tenantId: string, wallet: string, provider: string, asset: AssetId): Promise<WalletAccounts> {
  const found: Partial<Record<keyof WalletAccounts, Account>> = {};
  for (const s of specs(wallet, provider)) {
    const account = await findAccount(tx, tenantId, s.code, asset);
    if (!account) throw new Error(`account ${s.code} does not exist for this tenant; onboard the wallet first`);
    found[s.key] = account;
  }
  return found as WalletAccounts;
}
