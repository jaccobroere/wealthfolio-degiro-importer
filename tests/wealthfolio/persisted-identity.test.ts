/**
 * Locks the persisted importer namespace.
 *
 * The manifest id changed in 1.9.0, but data written by earlier releases is
 * stored under `degiro-importer`. Every stored value below is a literal on
 * purpose: using `IMPORTER_ID` would let a rename pass unnoticed.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { ActivityDraft } from '../../src/domain/activity-draft';
import { buildDuplicateIndex } from '../../src/wealthfolio/duplicate-index';
import { getImportMapping } from '../../src/wealthfolio/api';
import { buildMetadata } from '../../src/wealthfolio/convert-activity';
import { runImport } from '../../src/wealthfolio/import';
import { MappingPersistence } from '../../src/wealthfolio/mapping-persistence';
import {
  readPreferredExchanges,
  readSavedMappings,
  withPreferredExchanges,
  withSavedMapping,
} from '../../src/wealthfolio/symbol-mappings';
import { IMPORTER_ID } from '../../src/wealthfolio/types';
import { createFakeHost, seededActivity } from './fake-host';

const draft: ActivityDraft = {
  date: '2026-01-15T10:00:00+01:00',
  isin: 'IE00SYN00001',
  symbol: 'IE00SYN00001',
  quantity: '10',
  activityType: 'BUY',
  unitPrice: '15',
  currency: 'EUR',
  fee: '0',
  amount: '150',
  sourceRowNumbers: [1],
  isValid: true,
  errors: {},
  warnings: {},
};

describe('persisted importer identity', () => {
  it('keeps the stored namespace although the manifest id is different', () => {
    const manifest = JSON.parse(
      readFileSync(resolve(__dirname, '../../manifest.json'), 'utf8'),
    ) as { id: string };
    expect(manifest.id).toBe('degiro-statement-importer');
    expect(IMPORTER_ID).toBe('degiro-importer');
    expect(buildMetadata(draft, 'fp').importerId).toBe('degiro-importer');
  });

  it('reads mappings and preferred exchanges saved by earlier releases', () => {
    const stored = {
      accountId: 'acct-1',
      activityMappings: {},
      accountMappings: {},
      fieldMappings: { 'degiro-importer::preferredExchanges': ['XETR'] },
      symbolMappings: { 'degiro-importer::IE00SYN00001': JSON.stringify({ symbol: 'SYNA' }) },
    };
    expect(readSavedMappings(stored).get('IE00SYN00001')?.symbol).toBe('SYNA');
    expect(readPreferredExchanges(stored)).toEqual(['XETR']);

    const updated = withPreferredExchanges(
      withSavedMapping(stored, 'IE00SYN00002', { symbol: 'SYNB' }),
      ['XAMS'],
    );
    expect(Object.keys(updated.symbolMappings)).toEqual([
      'degiro-importer::IE00SYN00001',
      'degiro-importer::IE00SYN00002',
    ]);
    expect(updated.fieldMappings).toEqual({ 'degiro-importer::preferredExchanges': ['XAMS'] });
  });

  it('looks the mapping document up under the context earlier releases used', async () => {
    const host = createFakeHost();
    await getImportMapping(host.api, 'acct-1', IMPORTER_ID);
    await new MappingPersistence(host.api, IMPORTER_ID).update('acct-1', (mapping) => mapping);
    expect(host.getImportMappingCalls.map((call) => call.contextKind)).toEqual([
      'degiro-importer',
      'degiro-importer',
    ]);
  });

  it('recognises an activity imported by 1.8.0 after its mapping changed', async () => {
    const stored = seededActivity('acct-1', 'stored-by-1.8.0', {
      activityType: 'BUY',
      date: new Date('2026-01-15T09:00:00.000Z'),
      quantity: '10',
      unitPrice: '15',
      amount: '150',
      fee: '0',
      currency: 'EUR',
      assetSymbol: 'SYNA',
      assetId: 'asset-syna',
      metadata: {
        metadataVersion: 1,
        importerId: 'degiro-importer',
        importerVersion: '1.8.0',
        sourceSchemaVersion: '1',
        sourceType: 'degiro-account-statement-csv',
        sourceFingerprint: 'stored-by-1.8.0',
        sourceRowNumbers: [1],
        sourceTickerOrIsin: 'IE00SYN00001',
      },
    });
    expect(buildDuplicateIndex([stored]).importedFingerprints).toEqual(
      new Set(['stored-by-1.8.0']),
    );

    const host = createFakeHost({
      assets: [
        { id: 'asset-syna', symbol: 'SYNA' },
        { id: 'asset-synb', symbol: 'SYNB' },
      ],
      activities: [stored],
    });
    const result = await runImport(host.api, 'acct-1', [draft], async () => ({ symbol: 'SYNB' }));

    expect(result.alreadyInAccount).toBe(1);
    expect(result.created).toBe(0);
    expect(host.importCalls).toHaveLength(0);
    expect(host.saveManyCalls).toHaveLength(0);
  });
});
