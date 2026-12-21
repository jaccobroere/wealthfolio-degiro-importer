import { describe, expect, it } from 'vitest';

import {
  contentKey,
  matchExistingActivities,
  type ExistingActivityLike,
  type MatchableActivity,
} from '../../src/duplicates/existing-match';

function draft(opts: Partial<MatchableActivity> = {}): MatchableActivity {
  return {
    activityType: 'DIVIDEND',
    date: '2024-04-30T07:57:00+02:00',
    quantity: '1',
    unitPrice: '4.37',
    amount: '4.37',
    currency: 'EUR',
    assetSymbol: 'SYNB',
    ...opts,
  };
}

function stored(id: string, opts: Partial<ExistingActivityLike> = {}): ExistingActivityLike {
  return {
    id,
    activityType: 'DIVIDEND',
    date: '2024-04-30T05:57:00.000Z',
    quantity: null,
    unitPrice: null,
    amount: '4.37',
    currency: 'EUR',
    assetSymbol: 'SYNB',
    assetId: 'asset-ibgm',
    ...opts,
  };
}

describe('matchExistingActivities', () => {
  it('matches the same event regardless of source row numbers or stored precision', () => {
    const report = matchExistingActivities([draft()], [stored('a', { amount: '4.3700' })]);
    expect(report.matches).toEqual([{ kind: 'existing', existingId: 'a' }]);
    expect(report.counts).toMatchObject({ new: 0, existing: 1, extraCopies: 0 });
  });

  it('compares trades on quantity, not on a price that differs between versions', () => {
    const buy = draft({
      activityType: 'BUY',
      quantity: '37',
      unitPrice: '12.4108108108108',
      amount: '459.20',
      assetSymbol: 'SYNA',
    });
    const copy = stored('a', {
      activityType: 'BUY',
      quantity: '37',
      // Stored by an older version with the rounded display price.
      unitPrice: '12.41',
      amount: null,
      assetSymbol: 'SYNA',
    });
    expect(matchExistingActivities([buy], [copy]).matches[0]).toEqual({
      kind: 'existing',
      existingId: 'a',
    });
    expect(matchExistingActivities([buy], [{ ...copy, quantity: '38' }]).matches[0]?.kind).toBe(
      'new',
    );
  });

  it('accepts a stored copy that has no security linked, and reports it as unlinked', () => {
    const report = matchExistingActivities(
      [draft()],
      [stored('orphan', { assetSymbol: '', assetId: '' })],
    );
    expect(report.matches).toEqual([{ kind: 'existing-unlinked', existingId: 'orphan' }]);
  });

  it('prefers the linked copy and reports the unlinked one as an extra copy', () => {
    const orphan = stored('orphan', { assetSymbol: '', assetId: '' });
    const linked = stored('linked');
    const report = matchExistingActivities([draft()], [orphan, linked]);
    expect(report.matches).toEqual([{ kind: 'existing', existingId: 'linked' }]);
    expect(report.extraCopies.map((e) => e.id)).toEqual(['orphan']);
  });

  it('never matches a same-value activity on a different security', () => {
    const report = matchExistingActivities(
      [draft()],
      [stored('other', { assetSymbol: 'SYNC', assetId: 'asset-eun1' })],
    );
    expect(report.matches[0]?.kind).toBe('new');
    expect(report.extraCopies).toEqual([]);
  });

  it('matches the same trade across a changed listing symbol via stored source identity', () => {
    const buy = draft({
      activityType: 'BUY',
      date: '2026-11-09T11:49:00+01:00',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'IE000J80JTL1',
      sourceTickerOrIsin: 'IE000J80JTL1',
      sourceGroupId: 'order-9nov',
    });
    const copy = stored('grid', {
      activityType: 'BUY',
      date: '2026-11-09T10:49:00.000Z',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'GRID',
      assetId: 'asset-grid',
      sourceTickerOrIsin: 'IE000J80JTL1',
      sourceGroupId: 'order-9nov',
    });
    const report = matchExistingActivities([buy], [copy]);
    expect(report.matches).toEqual([{ kind: 'existing', existingId: 'grid' }]);
    expect(report.counts).toMatchObject({ new: 0, existing: 1 });
  });

  it('matches a standalone event by source ISIN even when the symbol changed', () => {
    const div = draft({
      date: '2025-04-03T07:33:00+02:00',
      quantity: '1',
      unitPrice: '13.79',
      amount: '13.79',
      currency: 'USD',
      assetSymbol: 'VUSA',
      sourceTickerOrIsin: 'IE00B3XXRP09',
    });
    const copy = stored('other-listing', {
      date: '2025-04-03T05:33:00.000Z',
      quantity: null,
      unitPrice: null,
      amount: '13.79',
      currency: 'USD',
      assetSymbol: 'VUSA.AS',
      assetId: 'asset-vusa',
      sourceTickerOrIsin: 'IE00B3XXRP09',
    });
    expect(matchExistingActivities([div], [copy]).matches[0]).toEqual({
      kind: 'existing',
      existingId: 'other-listing',
    });
  });

  it('does not match different securities when stored order ids conflict', () => {
    const buy = draft({
      activityType: 'BUY',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'GRID',
      sourceTickerOrIsin: 'IE000J80JTL1',
      sourceGroupId: 'order-new',
    });
    const copy = stored('old', {
      activityType: 'BUY',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'IE000J80JTL1',
      assetId: 'asset-other',
      sourceTickerOrIsin: 'IE000J80JTL1',
      sourceGroupId: 'order-old',
    });
    expect(matchExistingActivities([buy], [copy]).matches[0]?.kind).toBe('new');
  });

  it('requires both sides to carry a group id when either side has one', () => {
    const incomingWithGroup = draft({
      activityType: 'BUY',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'GRID',
      sourceTickerOrIsin: 'IE000J80JTL1',
      sourceGroupId: 'order-9nov',
    });
    const existingWithoutGroup = stored('no-group', {
      activityType: 'BUY',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'IE000J80JTL1',
      assetId: 'asset-other',
      sourceTickerOrIsin: 'IE000J80JTL1',
      sourceGroupId: null,
    });
    expect(
      matchExistingActivities([incomingWithGroup], [existingWithoutGroup]).matches[0]?.kind,
    ).toBe('new');

    const incomingWithoutGroup = draft({
      activityType: 'BUY',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'GRID',
      sourceTickerOrIsin: 'IE000J80JTL1',
    });
    const existingWithGroup = stored('with-group', {
      activityType: 'BUY',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'IE000J80JTL1',
      assetId: 'asset-other',
      sourceTickerOrIsin: 'IE000J80JTL1',
      sourceGroupId: 'order-9nov',
    });
    expect(
      matchExistingActivities([incomingWithoutGroup], [existingWithGroup]).matches[0]?.kind,
    ).toBe('new');
  });

  it('does not match when equal group ids carry conflicting source tickers', () => {
    const incoming = draft({
      activityType: 'BUY',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'GRID',
      sourceTickerOrIsin: 'IE000J80JTL1',
      sourceGroupId: 'order-9nov',
    });
    const existing = stored('conflict', {
      activityType: 'BUY',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'IE000J80JT99',
      assetId: 'asset-other',
      sourceTickerOrIsin: 'IE000OTHER',
      sourceGroupId: 'order-9nov',
    });
    expect(matchExistingActivities([incoming], [existing]).matches[0]?.kind).toBe('new');
  });

  it('matches equal group ids when neither side carries a source ticker', () => {
    const incoming = draft({
      activityType: 'BUY',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'GRID',
      sourceGroupId: 'order-9nov',
    });
    const existing = stored('group-only', {
      activityType: 'BUY',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'IE000J80JTL1',
      assetId: 'asset-other',
      sourceGroupId: 'order-9nov',
    });
    expect(matchExistingActivities([incoming], [existing]).matches[0]).toEqual({
      kind: 'existing',
      existingId: 'group-only',
    });
  });

  it('propagates a matched source identity to other rows of the same existing asset', () => {
    const buy = draft({
      activityType: 'BUY',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'NEW',
      sourceTickerOrIsin: 'IE000J80JTL1',
      sourceGroupId: 'order-9nov',
    });
    const dividend = draft({
      activityType: 'DIVIDEND',
      quantity: '1',
      unitPrice: '4.37',
      amount: '4.37',
      assetSymbol: 'NEW',
      sourceTickerOrIsin: 'IE000J80JTL1',
    });
    const storedBuy = stored('buy-old', {
      activityType: 'BUY',
      quantity: '21',
      unitPrice: '48.35523809523809',
      amount: '1018.46',
      assetSymbol: 'OLD',
      assetId: 'asset-old',
      sourceTickerOrIsin: 'IE000J80JTL1',
      sourceGroupId: 'order-9nov',
    });
    // The dividend copy carries no importer metadata (activities.import does
    // not persist metadata), only the linked asset.
    const storedDividend = stored('div-old', {
      assetSymbol: 'OLD',
      assetId: 'asset-old',
    });
    const report = matchExistingActivities([buy, dividend], [storedBuy, storedDividend]);
    expect(report.matches).toEqual([
      { kind: 'existing', existingId: 'buy-old' },
      { kind: 'existing', existingId: 'div-old' },
    ]);
  });

  it('matches a legacy cross-symbol activity when the product names corroborate', () => {
    const incoming = draft({
      assetSymbol: 'NEWETF',
      sourceName: 'Vanguard FTSE All-World UCITS ETF',
    });
    const existing = stored('legacy', {
      assetSymbol: 'OLDETF',
      assetId: 'asset-old',
      assetName: 'VANGUARD FTSE ALL-WORLD UCITS ETF USD ACC',
    });
    const report = matchExistingActivities([incoming], [existing]);
    expect(report.matches).toEqual([{ kind: 'existing', existingId: 'legacy' }]);
  });

  it('does not cross-symbol match when product names are absent, dissimilar, or too thin', () => {
    const incoming = draft({
      assetSymbol: 'NEWETF',
      sourceName: 'Vanguard FTSE All-World UCITS ETF',
    });
    const existing = stored('legacy', {
      assetSymbol: 'OLDETF',
      assetId: 'asset-old',
      assetName: 'VANGUARD FTSE ALL-WORLD UCITS ETF',
    });

    // Both names absent.
    expect(
      matchExistingActivities(
        [{ ...incoming, sourceName: undefined }],
        [{ ...existing, assetName: null }],
      ).matches[0]?.kind,
    ).toBe('new');
    // One name absent.
    expect(
      matchExistingActivities([incoming], [{ ...existing, assetName: null }]).matches[0]?.kind,
    ).toBe('new');
    // Dissimilar names (different index/fund).
    expect(
      matchExistingActivities(
        [incoming],
        [{ ...existing, assetName: 'iShares Core MSCI World UCITS ETF' }],
      ).matches[0]?.kind,
    ).toBe('new');
    // A single generic token is not enough corroboration.
    expect(
      matchExistingActivities(
        [{ ...incoming, sourceName: 'Vanguard' }],
        [{ ...existing, assetName: 'Vanguard FTSE All-World UCITS ETF' }],
      ).matches[0]?.kind,
    ).toBe('new');
  });

  it('does not cross-symbol match when either side has multiple symbols for the content key', () => {
    const name = 'Vanguard FTSE All-World UCITS ETF';
    const existing = stored('legacy', {
      assetSymbol: 'OLDETF',
      assetId: 'asset-old',
      assetName: name,
    });
    const multipleIncoming = matchExistingActivities(
      [
        draft({ assetSymbol: 'NEWA', sourceName: name }),
        draft({ assetSymbol: 'NEWB', sourceName: name }),
      ],
      [existing],
    );
    expect(multipleIncoming.matches.map((m) => m.kind)).toEqual(['new', 'new']);

    const multipleExisting = matchExistingActivities(
      [draft({ assetSymbol: 'NEWETF', sourceName: name })],
      [
        stored('legacy-a', { assetSymbol: 'OLDA', assetId: 'asset-a', assetName: name }),
        stored('legacy-b', { assetSymbol: 'OLDB', assetId: 'asset-b', assetName: name }),
      ],
    );
    expect(multipleExisting.matches[0]?.kind).toBe('new');
    expect(multipleExisting.extraCopies).toEqual([]);
  });

  it('does not cross-symbol match when the old symbol still appears in the statement', () => {
    const name = 'Vanguard FTSE All-World UCITS ETF';
    const incoming = draft({ assetSymbol: 'NEWETF', sourceName: name });
    // Another row in the same statement still trades the old symbol.
    const otherRow = draft({
      date: '2024-05-01T07:57:00+02:00',
      assetSymbol: 'OLDETF',
      sourceName: name,
    });
    const existing = stored('legacy', {
      assetSymbol: 'OLDETF',
      assetId: 'asset-old',
      assetName: name,
    });
    const report = matchExistingActivities([incoming, otherRow], [existing]);
    expect(report.matches[0]?.kind).toBe('new');
  });

  it('does not name-match when both sides carry conflicting group ids', () => {
    const name = 'Vanguard FTSE All-World UCITS ETF';
    const incoming = draft({
      assetSymbol: 'NEWETF',
      sourceName: name,
      sourceGroupId: 'order-a',
    });
    const existing = stored('legacy', {
      assetSymbol: 'OLDETF',
      assetId: 'asset-old',
      assetName: name,
      sourceGroupId: 'order-b',
    });
    const report = matchExistingActivities([incoming], [existing]);
    expect(report.matches[0]?.kind).toBe('new');
    expect(report.extraCopies).toEqual([]);
  });

  it('does not name-match when both sides carry conflicting source ISINs', () => {
    const name = 'Vanguard FTSE All-World UCITS ETF';
    const incoming = draft({
      assetSymbol: 'NEWETF',
      sourceName: name,
      sourceTickerOrIsin: 'IE00AAA00001',
    });
    const existing = stored('legacy', {
      assetSymbol: 'OLDETF',
      assetId: 'asset-old',
      assetName: name,
      sourceTickerOrIsin: 'IE00BBB00002',
    });
    const report = matchExistingActivities([incoming], [existing]);
    expect(report.matches[0]?.kind).toBe('new');
    expect(report.extraCopies).toEqual([]);
  });

  it('does not report a conflicting-identity cross-symbol activity as an extra copy', () => {
    const name = 'Vanguard FTSE All-World UCITS ETF';
    const incoming = draft({
      assetSymbol: 'NEW',
      sourceName: name,
      sourceTickerOrIsin: 'IE00AAA00001',
      sourceGroupId: 'order-a',
    });
    const matched = stored('matched', {
      assetSymbol: 'OLD',
      assetId: 'asset-old',
      assetName: name,
      sourceTickerOrIsin: 'IE00AAA00001',
      sourceGroupId: 'order-a',
    });
    const conflictingIsin = stored('extra-isin', {
      assetSymbol: 'OLD2',
      assetId: 'asset-old2',
      assetName: name,
      sourceTickerOrIsin: 'IE00BBB00002',
      sourceGroupId: 'order-a',
    });
    const conflictingGroup = stored('extra-group', {
      assetSymbol: 'OLD3',
      assetId: 'asset-old3',
      assetName: name,
      sourceTickerOrIsin: 'IE00AAA00001',
      sourceGroupId: 'order-b',
    });
    const report = matchExistingActivities(
      [incoming],
      [matched, conflictingIsin, conflictingGroup],
    );
    expect(report.matches).toEqual([{ kind: 'existing', existingId: 'matched' }]);
    expect(report.extraCopies).toEqual([]);
  });

  it('matches legacy cross-symbol copies as a multiset up to the smaller side', () => {
    const name = 'Vanguard FTSE All-World UCITS ETF';
    const first = draft({ assetSymbol: 'NEWETF', sourceName: name });
    const second = draft({ assetSymbol: 'NEWETF', sourceName: name });
    const existing = stored('legacy', {
      assetSymbol: 'OLDETF',
      assetId: 'asset-old',
      assetName: name,
    });
    const report = matchExistingActivities([first, second], [existing]);
    expect(report.matches.map((m) => m.kind)).toEqual(['existing', 'new']);
  });

  it('reports an unconsumed cross-symbol activity compatible by source identity as an extra copy', () => {
    const incoming = draft({
      assetSymbol: 'NEW',
      sourceTickerOrIsin: 'IE00B3XXRP09',
    });
    const matched = stored('first', {
      assetSymbol: 'OLD',
      assetId: 'asset-old',
      sourceTickerOrIsin: 'IE00B3XXRP09',
    });
    const extra = stored('extra', {
      assetSymbol: 'OLD2',
      assetId: 'asset-old2',
      sourceTickerOrIsin: 'IE00B3XXRP09',
    });
    const report = matchExistingActivities([incoming], [matched, extra]);
    expect(report.matches).toEqual([{ kind: 'existing', existingId: 'first' }]);
    expect(report.extraCopies.map((e) => e.id)).toEqual(['extra']);
  });

  it('reports an unconsumed cross-symbol duplicate compatible by corroborating names', () => {
    const name = 'Vanguard FTSE All-World UCITS ETF';
    const incoming = draft({
      assetSymbol: 'NEW',
      sourceTickerOrIsin: 'IE00B3XXRP09',
      sourceName: name,
    });
    const matched = stored('first', {
      assetSymbol: 'OLD',
      assetId: 'asset-old',
      assetName: name,
      sourceTickerOrIsin: 'IE00B3XXRP09',
    });
    const extra = stored('extra', {
      assetSymbol: 'OLD2',
      assetId: 'asset-old2',
      assetName: 'VANGUARD FTSE ALL-WORLD UCITS ETF USD ACC',
    });
    const report = matchExistingActivities([incoming], [matched, extra]);
    expect(report.matches).toEqual([{ kind: 'existing', existingId: 'first' }]);
    expect(report.extraCopies.map((e) => e.id)).toEqual(['extra']);
  });

  it('keeps voided existing activities in matching but out of extra copies', () => {
    const voided = stored('voided', { status: 'VOID' });
    const report = matchExistingActivities([draft()], [voided]);
    expect(report.matches).toEqual([{ kind: 'existing', existingId: 'voided' }]);
    expect(report.extraCopies).toEqual([]);

    const live = stored('live');
    const extraVoid = stored('extra-void', { status: 'VOID' });
    const report2 = matchExistingActivities([draft()], [live, extraVoid]);
    expect(report2.matches).toEqual([{ kind: 'existing', existingId: 'live' }]);
    expect(report2.extraCopies).toEqual([]);
  });

  it('is a multiset match for genuinely repeated bookkeeping rows', () => {
    const fee = draft({
      activityType: 'FEE',
      amount: '2.50',
      unitPrice: '2.50',
      assetSymbol: undefined,
    });
    const storedFee = (id: string) =>
      stored(id, { activityType: 'FEE', amount: '2.5', assetSymbol: '', assetId: '' });
    const report = matchExistingActivities([fee, fee, fee], [storedFee('f1'), storedFee('f2')]);
    expect(report.matches.map((m) => m.kind)).toEqual(['existing', 'existing', 'new']);
    expect(report.counts.new).toBe(1);
  });

  it('keeps activities on different days or in different currencies apart', () => {
    expect(
      matchExistingActivities([draft()], [stored('a', { date: '2024-05-01T05:57:00Z' })]).matches[0]
        ?.kind,
    ).toBe('new');
    expect(
      matchExistingActivities([draft()], [stored('a', { currency: 'USD' })]).matches[0]?.kind,
    ).toBe('new');
  });

  it('builds no key for unusable values instead of matching everything', () => {
    expect(contentKey({ ...draft(), amount: '', unitPrice: '', quantity: '' })).toBeUndefined();
    expect(contentKey({ ...draft(), date: 'not a date' })).toBeUndefined();
  });
});
