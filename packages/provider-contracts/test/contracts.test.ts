import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CONTRACT_ERRORS, ContractError, isRejection, LEG_KINDS } from '../src/index.ts';

describe('provider contracts (draft v0.1)', () => {
  it('the error set is closed and exactly what the plan lists', () => {
    assert.deepEqual([...CONTRACT_ERRORS], [
      'UnsupportedRail', 'QuoteUnavailable', 'InsufficientFunds', 'PolicyDenied', 'StaleApproval', 'ProviderUnavailable', 'UncertainOutcome', 'EnvironmentRejected', 'TenantViolation',
    ]);
    const error = new ContractError('UncertainOutcome', 'timed out');
    assert.equal(error.code, 'UncertainOutcome');
    assert.equal(error.name, 'UncertainOutcome');
  });

  it('leg kinds are the eight the plan lists', () => {
    assert.deepEqual([...LEG_KINDS], ['card_collection', 'bank_pull', 'fx_conversion', 'onramp', 'chain_transfer', 'offramp', 'local_payout', 'simulated_handoff']);
  });

  it('isRejection tells a rejected webhook from a verified one', () => {
    assert.equal(isRejection({ rejected: true, reason: 'bad_signature' }), true);
    assert.equal(isRejection({ provider: 'p', account: 'a', eventId: 'e', body: {} }), false);
  });
});
