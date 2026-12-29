import { describe, expect, it } from 'vitest';

import { parseAndMap, parseAndMapWithFingerprints } from '../../src/parser/parse-and-map';
import { SOURCE_EDITED_WARNING } from '../../src/validation/validate-batch';

const HEADER = 'Datum,Tijd,Valutadatum,Product,ISIN,Omschrijving,FX,Mutatie,,Saldo,,Order Id';
const DEPOSIT = '02-01-2026,10:00,02-01-2026,,,iDEAL storting,,EUR,"1000,00",EUR,"1000,00",';
const FEE = '03-01-2026,07:00,03-01-2026,,,Flatex Interest,,EUR,"-0,41",EUR,"999,59",';

const CSV = [HEADER, DEPOSIT, '02-01-2026,11:00,truncated', FEE].join('\n');

describe('buildBatch — malformed lines', () => {
  it('accounts a malformed line as invalid, so it blocks the import', () => {
    const { batch, reconciliation } = parseAndMap(CSV);
    expect(batch.summary).toMatchObject({
      sourceRowCount: 3,
      activityCount: 2,
      invalidCount: 1,
      unaccountedCount: 0,
    });
    expect(reconciliation.unaccountedCount).toBe(0);
    expect(batch.outcomes).toContainEqual({
      kind: 'invalid',
      rowIndex: 3,
      reason: 'expected 12 fields, got 3',
    });
  });

  it('turns an ignored malformed line into an accounted user-ignored skip', () => {
    const { batch } = parseAndMap(CSV, { 3: { kind: 'ignore' } });
    expect(batch.summary).toMatchObject({
      sourceRowCount: 3,
      activityCount: 2,
      invalidCount: 0,
      unaccountedCount: 0,
      skipReasons: { 'user-ignored': 1 },
    });
  });

  it('builds an activity from a corrected line and flags it as edited', () => {
    const { batch } = parseAndMap(CSV, {
      3: {
        kind: 'edit',
        patch: {
          description: 'iDEAL storting',
          changeCurrency: 'EUR',
          changeAmountRaw: '25,00',
        },
      },
    });
    expect(batch.summary).toMatchObject({ sourceRowCount: 3, invalidCount: 0, activityCount: 3 });
    const corrected = batch.activities.find((a) => a.sourceRowNumbers.includes(3));
    expect(corrected).toMatchObject({ activityType: 'DEPOSIT', amount: '25' });
    expect(corrected?.warnings).toHaveProperty(SOURCE_EDITED_WARNING);
  });

  it('keeps blocking while the change currency or amount is missing', () => {
    const { batch } = parseAndMap(CSV, {
      3: { kind: 'edit', patch: { description: 'iDEAL storting', changeCurrency: 'EUR' } },
    });
    expect(batch.outcomes).toContainEqual({
      kind: 'invalid',
      rowIndex: 3,
      reason: 'change currency and change amount are required',
    });
  });

  it('accepts a line unchanged only after the reviewer confirms it', () => {
    const csv = [HEADER, DEPOSIT.slice(0, -1)].join('\n'); // no order id field
    expect(parseAndMap(csv).batch.summary.invalidCount).toBe(1);
    const { batch } = parseAndMap(csv, { 1: { kind: 'edit', patch: {} } });
    expect(batch.summary).toMatchObject({ invalidCount: 0, activityCount: 1 });
  });

  it('keeps the fingerprints of the other rows, so re-imports still match', async () => {
    const clean = await parseAndMapWithFingerprints([HEADER, DEPOSIT, FEE].join('\n'));
    const broken = await parseAndMapWithFingerprints(CSV);
    expect(broken.fingerprints).toEqual(clean.fingerprints);
  });
});
