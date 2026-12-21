import { describe, expect, it } from 'vitest';

import type { ActivityDraft } from '../../src/domain/activity-draft';
import {
  matchExistingActivities,
  type MatchableActivity,
} from '../../src/duplicates/existing-match';
import { buildDuplicateIndex } from '../../src/wealthfolio/duplicate-index';
import { toExistingActivities, toMatchable } from '../../src/wealthfolio/existing-activities';
import { IMPORTER_ID } from '../../src/wealthfolio/types';
import { seededActivity } from './fake-host';

function matchingDraft(opts: Partial<MatchableActivity> = {}): MatchableActivity {
  return {
    activityType: 'BUY',
    date: '2024-01-01T00:00:00.000Z',
    quantity: '1',
    unitPrice: '100',
    amount: '100',
    currency: 'EUR',
    assetSymbol: 'VUSA',
    sourceTickerOrIsin: 'IE00B3XXRP09',
    ...opts,
  };
}

function baseDraft(opts: Partial<ActivityDraft> = {}): ActivityDraft {
  return {
    date: '2024-01-01T00:00:00.000Z',
    isin: 'IE00B3XXRP09',
    symbol: 'VUSA',
    symbolName: 'Vanguard S&P 500 UCITS ETF',
    quantity: '1',
    activityType: 'BUY',
    unitPrice: '100',
    currency: 'EUR',
    fee: '0',
    amount: '100',
    sourceRowNumbers: [1],
    isValid: true,
    errors: {},
    warnings: {},
    ...opts,
  };
}

describe('existing-activities adapter', () => {
  it('ignores another importer’s source identity metadata', () => {
    const foreign = seededActivity('acct-1', 'foreign-fp', {
      assetSymbol: 'VUSA.AS',
      assetId: 'asset-vusa-as',
      metadata: {
        metadataVersion: 1,
        importerId: 'revolut-importer',
        importerVersion: '0.1.0',
        sourceSchemaVersion: '1',
        sourceType: 'revolut-investment-csv',
        sourceFingerprint: 'foreign-fp',
        sourceRowNumbers: [1],
        sourceTickerOrIsin: 'IE00B3XXRP09',
        sourceGroupId: 'foreign-order',
      },
    });

    const mapped = toExistingActivities([foreign]);
    expect(mapped[0]?.sourceTickerOrIsin).toBeNull();
    expect(mapped[0]?.sourceGroupId).toBeNull();

    // Same content key and matching source ISIN, but the foreign metadata is
    // untrusted, so the differing symbol must not match.
    const report = matchExistingActivities([matchingDraft()], mapped);
    expect(report.matches[0]?.kind).toBe('new');
  });

  it('keeps this importer’s source identity metadata and VOID status', () => {
    const owned = seededActivity('acct-1', 'owned-fp', {
      status: 'VOID',
      metadata: {
        metadataVersion: 1,
        importerId: IMPORTER_ID,
        importerVersion: '1.6.2',
        sourceSchemaVersion: '1',
        sourceType: 'degiro-account-statement-csv',
        sourceFingerprint: 'owned-fp',
        sourceRowNumbers: [1],
        sourceTickerOrIsin: 'IE00B3XXRP09',
        sourceGroupId: 'order-1',
      },
    });

    const mapped = toExistingActivities([owned]);
    expect(mapped).toHaveLength(1);
    expect(mapped[0]).toMatchObject({
      status: 'VOID',
      sourceTickerOrIsin: 'IE00B3XXRP09',
      sourceGroupId: 'order-1',
    });

    // The fingerprint duplicate index also keeps VOID activities so a voided
    // copy cannot resurrect on re-import.
    expect(buildDuplicateIndex([owned]).importedFingerprints.has('owned-fp')).toBe(true);
  });

  it('propagates owned source identity to siblings on the same asset id', () => {
    const seed = seededActivity('acct-1', 'seed-fp', {
      id: 'seed',
      assetId: 'asset-vusa',
      assetSymbol: 'VUSA',
      metadata: {
        metadataVersion: 1,
        importerId: IMPORTER_ID,
        importerVersion: '1.6.2',
        sourceSchemaVersion: '1',
        sourceType: 'degiro-account-statement-csv',
        sourceFingerprint: 'seed-fp',
        sourceRowNumbers: [1],
        sourceTickerOrIsin: 'IE00B3XXRP09',
        sourceGroupId: 'order-1',
      },
    });
    const imported = seededActivity('acct-1', 'imported-fp', {
      id: 'imported',
      assetId: 'asset-vusa',
      assetSymbol: 'VUSA',
      metadata: undefined,
    });
    const otherAsset = seededActivity('acct-1', 'other-fp', {
      id: 'other',
      assetId: 'asset-other',
      assetSymbol: 'VUSA.AS',
      metadata: undefined,
    });

    const mapped = toExistingActivities([seed, imported, otherAsset]);

    expect(mapped[0]).toMatchObject({
      sourceTickerOrIsin: 'IE00B3XXRP09',
      sourceGroupId: 'order-1',
    });
    expect(mapped[1]).toMatchObject({
      id: 'imported',
      sourceTickerOrIsin: 'IE00B3XXRP09',
      sourceGroupId: null,
    });
    expect(mapped[2]?.sourceTickerOrIsin).toBeNull();
    expect(mapped[2]?.sourceGroupId).toBeNull();
  });

  it('does not overwrite explicit owned metadata or propagate group ids to siblings', () => {
    const seed = seededActivity('acct-1', 'seed-fp', {
      id: 'seed',
      assetId: 'asset-vusa',
      metadata: {
        metadataVersion: 1,
        importerId: IMPORTER_ID,
        importerVersion: '1.6.2',
        sourceSchemaVersion: '1',
        sourceType: 'degiro-account-statement-csv',
        sourceFingerprint: 'seed-fp',
        sourceRowNumbers: [1],
        sourceTickerOrIsin: 'IE00SEED0001',
      },
    });
    const sibling = seededActivity('acct-1', 'sibling-fp', {
      id: 'sibling',
      assetId: 'asset-vusa',
      metadata: {
        metadataVersion: 1,
        importerId: IMPORTER_ID,
        importerVersion: '1.6.2',
        sourceSchemaVersion: '1',
        sourceType: 'degiro-account-statement-csv',
        sourceFingerprint: 'sibling-fp',
        sourceRowNumbers: [2],
        sourceGroupId: 'own-order',
      },
    });

    const mapped = toExistingActivities([seed, sibling]);

    // Explicit values stay in place; the seed does not inherit the sibling's
    // order id (group ids identify an event, not the asset).
    expect(mapped[0]).toMatchObject({
      sourceTickerOrIsin: 'IE00SEED0001',
      sourceGroupId: null,
    });
    expect(mapped[1]).toMatchObject({
      sourceTickerOrIsin: 'IE00SEED0001',
      sourceGroupId: 'own-order',
    });
  });

  it('does not leak an order id to a dividend sibling and still matches via source ISIN', () => {
    const seed = seededActivity('acct-1', 'seed-fp', {
      id: 'seed',
      assetId: 'asset-vusa',
      assetSymbol: 'OLD',
      metadata: {
        metadataVersion: 1,
        importerId: IMPORTER_ID,
        importerVersion: '1.6.2',
        sourceSchemaVersion: '1',
        sourceType: 'degiro-account-statement-csv',
        sourceFingerprint: 'seed-fp',
        sourceRowNumbers: [1],
        sourceTickerOrIsin: 'IE00B3XXRP09',
        sourceGroupId: 'order-trade',
      },
    });
    const dividendSibling = seededActivity('acct-1', 'dividend-fp', {
      id: 'dividend',
      activityType: 'DIVIDEND',
      date: new Date('2024-02-01T05:57:00.000Z'),
      quantity: '1',
      unitPrice: '10',
      amount: '10',
      assetSymbol: 'OLD',
      assetId: 'asset-vusa',
      metadata: undefined,
    });

    const mapped = toExistingActivities([seed, dividendSibling]);
    expect(mapped[1]).toMatchObject({
      sourceTickerOrIsin: 'IE00B3XXRP09',
      sourceGroupId: null,
    });

    const incoming: MatchableActivity = {
      activityType: 'DIVIDEND',
      date: '2024-02-01T05:57:00.000Z',
      quantity: '1',
      unitPrice: '10',
      amount: '10',
      currency: 'EUR',
      assetSymbol: 'NEW',
      sourceTickerOrIsin: 'IE00B3XXRP09',
    };
    const report = matchExistingActivities([incoming], mapped);
    expect(report.matches).toEqual([{ kind: 'existing', existingId: 'dividend' }]);
  });

  it('propagates nothing for a field with conflicting values in the same asset group', () => {
    const first = seededActivity('acct-1', 'first-fp', {
      id: 'first',
      assetId: 'asset-vusa',
      metadata: {
        metadataVersion: 1,
        importerId: IMPORTER_ID,
        importerVersion: '1.6.2',
        sourceSchemaVersion: '1',
        sourceType: 'degiro-account-statement-csv',
        sourceFingerprint: 'first-fp',
        sourceRowNumbers: [1],
        sourceTickerOrIsin: 'IE00FIRST001',
        sourceGroupId: 'order-a',
      },
    });
    const second = seededActivity('acct-1', 'second-fp', {
      id: 'second',
      assetId: 'asset-vusa',
      metadata: {
        metadataVersion: 1,
        importerId: IMPORTER_ID,
        importerVersion: '1.6.2',
        sourceSchemaVersion: '1',
        sourceType: 'degiro-account-statement-csv',
        sourceFingerprint: 'second-fp',
        sourceRowNumbers: [2],
        sourceTickerOrIsin: 'IE00SECOND01',
        sourceGroupId: 'order-b',
      },
    });
    const sibling = seededActivity('acct-1', 'sibling-fp', {
      id: 'sibling',
      assetId: 'asset-vusa',
      metadata: undefined,
    });

    const mapped = toExistingActivities([first, second, sibling]);

    expect(mapped[0]).toMatchObject({
      sourceTickerOrIsin: 'IE00FIRST001',
      sourceGroupId: 'order-a',
    });
    expect(mapped[1]).toMatchObject({
      sourceTickerOrIsin: 'IE00SECOND01',
      sourceGroupId: 'order-b',
    });
    expect(mapped[2]?.sourceTickerOrIsin).toBeNull();
    expect(mapped[2]?.sourceGroupId).toBeNull();
  });

  it('does not propagate foreign importer metadata to siblings', () => {
    const foreign = seededActivity('acct-1', 'foreign-fp', {
      id: 'foreign',
      assetId: 'asset-vusa',
      metadata: {
        metadataVersion: 1,
        importerId: 'revolut-importer',
        importerVersion: '0.1.0',
        sourceSchemaVersion: '1',
        sourceType: 'revolut-investment-csv',
        sourceFingerprint: 'foreign-fp',
        sourceRowNumbers: [1],
        sourceTickerOrIsin: 'IE00B3XXRP09',
        sourceGroupId: 'foreign-order',
      },
    });
    const sibling = seededActivity('acct-1', 'sibling-fp', {
      id: 'sibling',
      assetId: 'asset-vusa',
      metadata: undefined,
    });

    const mapped = toExistingActivities([foreign, sibling]);

    expect(mapped[0]?.sourceTickerOrIsin).toBeNull();
    expect(mapped[0]?.sourceGroupId).toBeNull();
    expect(mapped[1]?.sourceTickerOrIsin).toBeNull();
    expect(mapped[1]?.sourceGroupId).toBeNull();
  });

  it('excludes foreign-metadata siblings from propagation as targets and sources', () => {
    const seed = seededActivity('acct-1', 'seed-fp', {
      id: 'seed',
      assetId: 'asset-vusa',
      metadata: {
        metadataVersion: 1,
        importerId: IMPORTER_ID,
        importerVersion: '1.6.2',
        sourceSchemaVersion: '1',
        sourceType: 'degiro-account-statement-csv',
        sourceFingerprint: 'seed-fp',
        sourceRowNumbers: [1],
        sourceTickerOrIsin: 'IE00SEED0001',
      },
    });
    const normalSibling = seededActivity('acct-1', 'normal-fp', {
      id: 'normal',
      assetId: 'asset-vusa',
      metadata: undefined,
    });
    const foreignSibling = seededActivity('acct-1', 'foreign-sibling-fp', {
      id: 'foreign-sibling',
      assetId: 'asset-vusa',
      metadata: {
        metadataVersion: 1,
        importerId: 'revolut-importer',
        importerVersion: '0.1.0',
        sourceSchemaVersion: '1',
        sourceType: 'revolut-investment-csv',
        sourceFingerprint: 'foreign-sibling-fp',
        sourceRowNumbers: [2],
        sourceTickerOrIsin: 'IE00FOREIGN',
        sourceGroupId: 'foreign-order',
      },
    });

    const mapped = toExistingActivities([seed, normalSibling, foreignSibling]);

    expect(mapped[0]?.sourceTickerOrIsin).toBe('IE00SEED0001');
    expect(mapped[1]?.sourceTickerOrIsin).toBe('IE00SEED0001');
    expect(mapped[2]?.sourceTickerOrIsin).toBeNull();
    expect(mapped[2]?.sourceGroupId).toBeNull();
  });

  it('maps draft source identity and product name consistently', () => {
    const mapped = toMatchable(
      baseDraft({
        sourceGroupId: 'pair-1',
        group: {
          orderId: 'order-1',
          tradeSourceRowNumbers: [1],
          feeSourceRowNumbers: [],
          fillCount: 1,
        },
      }),
      { symbol: 'VUSA' },
    );
    expect(mapped).toMatchObject({
      sourceGroupId: 'pair-1',
      sourceTickerOrIsin: 'IE00B3XXRP09',
      sourceName: 'Vanguard S&P 500 UCITS ETF',
    });

    const grouped = toMatchable(
      baseDraft({
        group: {
          orderId: 'order-1',
          tradeSourceRowNumbers: [1],
          feeSourceRowNumbers: [],
          fillCount: 1,
        },
      }),
    );
    expect(grouped.sourceGroupId).toBe('order-1');

    const whitespaceIsin = toMatchable(baseDraft({ isin: '   ', symbol: 'VUSA' }));
    expect(whitespaceIsin.sourceTickerOrIsin).toBe('VUSA');

    const paddedIsin = toMatchable(baseDraft({ isin: '  IE00B3XXRP09  ' }));
    expect(paddedIsin.sourceTickerOrIsin).toBe('IE00B3XXRP09');
  });
});
