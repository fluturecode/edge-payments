// Violation: a provider adapter importing the ledger (rule providers-isolated).
import { ledgerMarker } from '../../../ledger/src/index.ts';

export const badProvider = ledgerMarker;
