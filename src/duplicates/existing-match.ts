/**
 * Content-based matching of statement activities against the activities that
 * already exist on the destination account.
 *
 * Pure core: no React, no `Wealthfolio addon SDK`. The adapter maps host
 * activities to `ExistingActivityLike` before calling in.
 *
 * Why this exists: a DEGIRO export is usually re-imported as a full history
 * on top of an earlier import. Neither earlier safety net survives that:
 *
 * - the idempotency fingerprint anchors source row numbers, and every new
 *   row at the top of a newer export shifts them all; and
 * - Wealthfolio 3.6.1's import duplicate key hashes the asset reference,
 *   which is `SYMBOL@MIC` while an asset does not exist yet and its UUID once
 *   it does, so the same activity yields two different keys across imports.
 *
 * Matching therefore uses only what is stable across exports and asset
 * states: activity type, UTC day, currency, and the economic value
 * (quantity for BUY/SELL, amount otherwise). It is a multiset
 * match — three identical fees on one day in the file consume at most three
 * identical existing fees — so genuinely repeated bookkeeping rows survive.
 *
 * Asset identity is a tie-breaker, not part of the key: an existing activity
 * linked to the same symbol is preferred; one with no asset at all (left by
 * earlier add-on versions that imported before the security existed) is
 * accepted next; one linked to a different security never matches unless a
 * conservative cross-symbol rule proves the same event:
 *
 * - passes 1-3 use stored source identity (order id / source ISIN) from seed
 *   metadata;
 * - propagation learns a source identity -> existing asset association from
 *   matched seed pairs and applies it to the rest of the statement (most
 *   imported rows carry no metadata);
 * - a guarded, name-corroborated fallback covers legacy rows where neither
 *   side has metadata at all. It only runs on a unique symbol on each side,
 *   only when the old symbol is absent from the statement, and only when the
 *   product names corroborate. Ambiguity stays unmatched.
 *
 * VOID policy: activities the host marked VOID stay in existing matching and
 * the fingerprint duplicate index so a voided copy suppresses re-import (it
 * must not resurrect). They are excluded from extra-copy reporting.
 */

import { Decimal } from 'decimal.js';

import { isInstrumentSymbol, type ActivityType } from '../domain/activity-draft';

/** Minimal view of an activity already stored on the account. */
export interface ExistingActivityLike {
  id: string;
  activityType: string;
  /** Host lifecycle status (`POSTED`, `VOID`, ...). */
  status?: string | null;
  /** ISO timestamp (or anything `new Date()` accepts). */
  date: string | Date;
  quantity?: string | null;
  unitPrice?: string | null;
  amount?: string | null;
  currency: string;
  /** Linked asset symbol; empty or missing when the activity has no asset. */
  assetSymbol?: string | null;
  assetId?: string | null;
  assetName?: string | null;
  exchangeMic?: string | null;
  /** Importer metadata: source broker identifier (usually the ISIN). */
  sourceTickerOrIsin?: string | null;
  /** Importer metadata: source order/group identifier for grouped trades. */
  sourceGroupId?: string | null;
}

/** Minimal view of a statement activity to be matched. */
export interface MatchableActivity {
  activityType: ActivityType;
  date: string;
  quantity: string;
  unitPrice: string;
  amount: string;
  currency: string;
  /** Reviewed canonical symbol for instrument activities; undefined for cash. */
  assetSymbol?: string;
  /** Statement product name for an instrument activity. */
  sourceName?: string;
  /** Source broker identifier carried by the statement row (ISIN/ticker). */
  sourceTickerOrIsin?: string;
  /** Source order/group identifier for grouped trades. */
  sourceGroupId?: string;
}

/**
 * Extract the stable source identity carried by a draft (statement row).
 * Used by both the preview state mapper and the Wealthfolio adapter.
 */
export function draftSourceIdentity(draft: {
  isin?: string;
  symbol?: string;
  sourceGroupId?: string;
  group?: { orderId?: string };
}): Pick<MatchableActivity, 'sourceTickerOrIsin' | 'sourceGroupId'> {
  const groupId = draft.sourceGroupId ?? draft.group?.orderId;
  const isin = draft.isin?.trim();
  const sourceTickerOrIsin = isin || (isInstrumentSymbol(draft.symbol) ? draft.symbol : undefined);
  return {
    ...(groupId ? { sourceGroupId: groupId } : {}),
    ...(sourceTickerOrIsin ? { sourceTickerOrIsin } : {}),
  };
}

/** How one statement activity relates to the account. */
export type ExistingMatch =
  | { kind: 'new' }
  /** Already on the account, linked to the same security (or both cash). */
  | { kind: 'existing'; existingId: string }
  /** Already on the account, but that copy has no security linked. */
  | { kind: 'existing-unlinked'; existingId: string };

export interface ExistingMatchReport {
  /** One entry per input activity, in input order. */
  matches: ExistingMatch[];
  /**
   * Account activities that share type, day, currency and value with an
   * activity in this statement, but are left over after every statement
   * activity has been matched — i.e. extra copies of the same event.
   * VOID activities are never reported here.
   */
  extraCopies: ExistingActivityLike[];
  counts: {
    new: number;
    existing: number;
    existingUnlinked: number;
    extraCopies: number;
  };
}

/** Activity types whose Wealthfolio representation carries a security. */
const ASSET_BACKED_TYPES: ReadonlySet<string> = new Set(['BUY', 'SELL', 'DIVIDEND']);

function dec(value: string | null | undefined): Decimal | undefined {
  if (value === null || value === undefined || value.trim() === '') return undefined;
  try {
    return new Decimal(value).abs();
  } catch {
    return undefined;
  }
}

function utcDay(date: string | Date): string | undefined {
  const d = date instanceof Date ? date : new Date(date);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
}

/**
 * The economic value compared for a given activity type.
 *
 * Trades compare quantity only: the stored unit price differs between
 * importer versions (rounded display price vs. cash-consistent price), so a
 * trade value can be a cent apart for the very same trade. Day, type,
 * currency and the security (as tie-breaker) keep trades apart. Every other
 * type compares its amount to the cent.
 */
function valuePart(
  activityType: string,
  quantity: string | null | undefined,
  unitPrice: string | null | undefined,
  amount: string | null | undefined,
): string | undefined {
  const qty = dec(quantity);
  const price = dec(unitPrice);
  const amt = dec(amount);
  if (activityType === 'BUY' || activityType === 'SELL') {
    if (!qty || qty.isZero()) return undefined;
    return `q=${qty.toString()}`;
  }
  const value = amt && !amt.isZero() ? amt : qty && price ? qty.times(price) : amt;
  if (!value) return undefined;
  return `v=${value.toDecimalPlaces(2).toFixed(2)}`;
}

/** Content key shared by a statement activity and its stored copy. */
export function contentKey(a: {
  activityType: string;
  date: string | Date;
  quantity?: string | null;
  unitPrice?: string | null;
  amount?: string | null;
  currency: string;
}): string | undefined {
  const day = utcDay(a.date);
  const value = valuePart(a.activityType, a.quantity, a.unitPrice, a.amount);
  if (!day || !value) return undefined;
  return [a.activityType.toUpperCase(), day, a.currency.trim().toUpperCase(), value].join('|');
}

function normSymbol(symbol: string | null | undefined): string {
  return (symbol ?? '').trim().toUpperCase();
}

function isVoidStatus(status: string | null | undefined): boolean {
  return (status ?? '').trim().toUpperCase() === 'VOID';
}

function isAssetBackedType(activityType: string): boolean {
  return ASSET_BACKED_TYPES.has(activityType.toUpperCase());
}

/**
 * True when two copies of the same economic event can be proven to share a
 * source identity even though their reviewed listing symbols differ.
 *
 * A later import may resolve an ISIN to a different listing (or a saved
 * mapping may be corrected), so the stored activity and the fresh draft need
 * not use the same ticker. Metadata recorded by this importer at seed time
 * carries the broker order id or source ISIN; those are stable across exports
 * and mappings.
 *
 * Group ids are stricter than tickers: if either side carries a group id,
 * both must carry one and they must be equal. Conflicting group ids or
 * conflicting source tickers always mean two different events, never a match
 * by ticker alone.
 */
function sameSourceIdentity(a: MatchableActivity, e: ExistingActivityLike): boolean {
  const aGroup = normSymbol(a.sourceGroupId);
  const eGroup = normSymbol(e.sourceGroupId);
  const aTicker = normSymbol(a.sourceTickerOrIsin);
  const eTicker = normSymbol(e.sourceTickerOrIsin);

  if (aGroup || eGroup) {
    if (!aGroup || !eGroup || aGroup !== eGroup) return false;
    if (aTicker && eTicker && aTicker !== eTicker) return false;
    return true;
  }
  return !!aTicker && aTicker === eTicker;
}

/**
 * True when both sides carry explicit source identity metadata that proves
 * they are different events: conflicting non-empty group ids or conflicting
 * non-empty source ticker/ISIN values. Such conflicts must never be
 * overridden by the name-based fallback.
 */
function hasConflictingSourceIdentity(a: MatchableActivity, e: ExistingActivityLike): boolean {
  const aGroup = normSymbol(a.sourceGroupId);
  const eGroup = normSymbol(e.sourceGroupId);
  if (aGroup && eGroup && aGroup !== eGroup) return true;
  const aTicker = normSymbol(a.sourceTickerOrIsin);
  const eTicker = normSymbol(e.sourceTickerOrIsin);
  return !!aTicker && !!eTicker && aTicker !== eTicker;
}

/** Lowercased alphanumeric token set of a product name. */
function nameTokens(name: string | null | undefined): Set<string> {
  const normalized = (name ?? '').normalize('NFKC').toLowerCase();
  const tokens = normalized.split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 0);
  return new Set(tokens);
}

/**
 * True when two product names corroborate each other: both are present and
 * the shorter normalized token set is a subset of the longer one, with at
 * least two tokens so a single generic word cannot trigger a match.
 */
function namesCorroborate(
  aName: string | null | undefined,
  eName: string | null | undefined,
): boolean {
  const a = nameTokens(aName);
  const e = nameTokens(eName);
  if (a.size === 0 || e.size === 0) return false;
  const [shorter, longer] = a.size <= e.size ? [a, e] : [e, a];
  if (shorter.size < 2) return false;
  for (const token of shorter) {
    if (!longer.has(token)) return false;
  }
  return true;
}

/** Learned association between a source identity and an existing asset. */
interface AssetRef {
  assetId: string;
  symbol: string;
}

function assetRefOf(e: ExistingActivityLike): AssetRef | undefined {
  const assetId = (e.assetId ?? '').trim();
  const symbol = normSymbol(e.assetSymbol);
  if (!assetId && !symbol) return undefined;
  return { assetId, symbol };
}

function sameAssetRef(e: ExistingActivityLike, ref: AssetRef): boolean {
  const eId = (e.assetId ?? '').trim();
  const eSym = normSymbol(e.assetSymbol);
  if (ref.assetId && eId) return ref.assetId === eId;
  if (ref.symbol && eSym) return ref.symbol === eSym;
  return false;
}

function sameRef(a: AssetRef, b: AssetRef): boolean {
  if (a.assetId && b.assetId) return a.assetId === b.assetId;
  return !!a.symbol && a.symbol === b.symbol;
}

/** True when a stored activity has no security linked. */
export function isUnlinked(e: ExistingActivityLike): boolean {
  return normSymbol(e.assetSymbol) === '' && (e.assetId ?? '').trim() === '';
}

/** True for an asset-backed activity stored without its security. */
export function isOrphanedAssetActivity(e: ExistingActivityLike): boolean {
  return ASSET_BACKED_TYPES.has(e.activityType.toUpperCase()) && isUnlinked(e);
}

/**
 * True when an unconsumed existing activity is a plausible cross-symbol copy
 * of a matched statement activity: same source identity, a learned symbol
 * alias for that source identity, or the same guarded name-corroborated
 * fallback used by matching.
 */
function isCrossSymbolExtraCopy(
  a: MatchableActivity,
  e: ExistingActivityLike,
  batchSymbols: ReadonlySet<string>,
  learnedAssets: ReadonlyMap<string, AssetRef[]>,
): boolean {
  const aSym = normSymbol(a.assetSymbol);
  const eSym = normSymbol(e.assetSymbol);
  if (!aSym || !eSym || aSym === eSym) return false;
  if (!isAssetBackedType(a.activityType) || !isAssetBackedType(e.activityType)) return false;
  if (sameSourceIdentity(a, e)) return true;
  const sourceId = normSymbol(a.sourceTickerOrIsin);
  if (sourceId) {
    const refs = learnedAssets.get(sourceId);
    if (refs?.some((ref) => sameAssetRef(e, ref))) return true;
  }
  if (hasConflictingSourceIdentity(a, e)) return false;
  if (batchSymbols.has(eSym)) return false;
  return namesCorroborate(a.sourceName, e.assetName);
}

/**
 * Match statement activities against the account's existing activities.
 *
 * Deterministic: statement activities are matched in input order, and within
 * a content key existing activities are consumed in their given order.
 * VOID activities participate in matching (a voided copy must not resurrect
 * on re-import) but are excluded from `extraCopies`.
 */
export function matchExistingActivities(
  activities: readonly MatchableActivity[],
  existing: readonly ExistingActivityLike[],
): ExistingMatchReport {
  const byKey = new Map<string, ExistingActivityLike[]>();
  for (const e of existing) {
    const key = contentKey(e);
    if (!key) continue;
    const list = byKey.get(key) ?? [];
    list.push(e);
    byKey.set(key, list);
  }

  const consumed = new Set<string>();
  const matches: ExistingMatch[] = activities.map(() => ({ kind: 'new' }));
  const pairOf = new Map<number, ExistingActivityLike>();
  const keys = activities.map((a) => contentKey(a));

  const consume = (index: number, e: ExistingActivityLike) => {
    consumed.add(e.id);
    pairOf.set(index, e);
    const wanted = normSymbol(activities[index]!.assetSymbol);
    matches[index] =
      wanted !== '' && isUnlinked(e)
        ? { kind: 'existing-unlinked', existingId: e.id }
        : { kind: 'existing', existingId: e.id };
  };

  // Pass 1: same security (or both cash). Pass 2: one side has no security.
  // Pass 3: different mapped symbol, but the stored activity proves it is the
  // same source event through order-id or source-ISIN metadata.
  for (const pass of [1, 2, 3] as const) {
    activities.forEach((a, i) => {
      if (matches[i]!.kind !== 'new') return;
      const key = keys[i];
      if (!key) return;
      const wanted = normSymbol(a.assetSymbol);
      const candidate = byKey.get(key)?.find((e) => {
        if (consumed.has(e.id)) return false;
        const have = isUnlinked(e) ? '' : normSymbol(e.assetSymbol);
        if (pass === 1) return have === wanted;
        if (pass === 2) return (have === '') !== (wanted === '');
        return wanted !== '' && have !== '' && have !== wanted && sameSourceIdentity(a, e);
      });
      if (!candidate) return;
      consume(i, candidate);
    });
  }

  // Pass 4 (propagation): learn source identity -> existing asset from matched
  // pairs. Most rows imported through `activities.import` carry no metadata,
  // so a security whose seed row matched can still match its remaining
  // trades/dividends on the same asset even when their symbols differ.
  const learnedAssets = new Map<string, AssetRef[]>();
  const learn = (sourceId: string, e: ExistingActivityLike) => {
    const ref = assetRefOf(e);
    if (!ref) return;
    const list = learnedAssets.get(sourceId) ?? [];
    if (!list.some((existingRef) => sameRef(existingRef, ref))) list.push(ref);
    learnedAssets.set(sourceId, list);
  };
  activities.forEach((a, i) => {
    if (matches[i]!.kind === 'new') return;
    const e = pairOf.get(i);
    if (!e) return;
    const sourceId = normSymbol(a.sourceTickerOrIsin);
    if (!sourceId) return;
    learn(sourceId, e);
  });
  activities.forEach((a, i) => {
    if (matches[i]!.kind !== 'new') return;
    const key = keys[i];
    if (!key) return;
    const sourceId = normSymbol(a.sourceTickerOrIsin);
    if (!sourceId) return;
    const refs = learnedAssets.get(sourceId);
    if (!refs || refs.length === 0) return;
    const candidate = byKey.get(key)?.find((e) => {
      if (consumed.has(e.id)) return false;
      return refs.some((ref) => sameAssetRef(e, ref));
    });
    if (!candidate) return;
    consume(i, candidate);
  });

  // Pass 5 (guarded fallback for legacy/no-metadata rows): allow a
  // cross-symbol match only when the content key has a unique unmatched
  // incoming symbol and a unique unconsumed existing symbol, the old symbol
  // does not appear anywhere in this statement, and product names corroborate.
  // This stays conservative on ambiguity and never matches a different
  // security on value alone.
  const batchSymbols = new Set<string>();
  for (const a of activities) {
    const symbol = normSymbol(a.assetSymbol);
    if (symbol) batchSymbols.add(symbol);
  }
  const seenKeys = new Set<string>();
  for (let i = 0; i < activities.length; i++) {
    const key = keys[i];
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);

    const incomingIndexes: number[] = [];
    for (let j = 0; j < activities.length; j++) {
      if (keys[j] !== key) continue;
      if (matches[j]!.kind !== 'new') continue;
      const a = activities[j]!;
      if (!isAssetBackedType(a.activityType)) continue;
      if (!normSymbol(a.assetSymbol)) continue;
      incomingIndexes.push(j);
    }
    if (incomingIndexes.length === 0) continue;

    const existingList: ExistingActivityLike[] = [];
    for (const e of byKey.get(key) ?? []) {
      if (consumed.has(e.id)) continue;
      if (!isAssetBackedType(e.activityType)) continue;
      if (isUnlinked(e)) continue;
      if (!normSymbol(e.assetSymbol)) continue;
      existingList.push(e);
    }
    if (existingList.length === 0) continue;

    const incomingSymbols = new Set(
      incomingIndexes.map((j) => normSymbol(activities[j]!.assetSymbol)),
    );
    const existingSymbols = new Set(existingList.map((e) => normSymbol(e.assetSymbol)));
    if (incomingSymbols.size !== 1 || existingSymbols.size !== 1) continue;
    const [incomingSymbol] = [...incomingSymbols];
    const [existingSymbol] = [...existingSymbols];
    if (incomingSymbol === existingSymbol) continue;
    if (batchSymbols.has(existingSymbol!)) continue;

    const pairCount = Math.min(incomingIndexes.length, existingList.length);
    for (let k = 0; k < pairCount; k++) {
      const index = incomingIndexes[k]!;
      const e = existingList[k]!;
      if (consumed.has(e.id)) continue;
      if (hasConflictingSourceIdentity(activities[index]!, e)) continue;
      if (!namesCorroborate(activities[index]!.sourceName, e.assetName)) continue;
      consume(index, e);
    }
  }

  // Extra copies: unconsumed entries sharing a key with a matched activity
  // and compatible with its security. A same-value activity on a different
  // security is a different event, not a copy, unless source identity or the
  // guarded name fallback says it is a prior buggy duplicate on another
  // symbol. Voided entries are never reported.
  interface KeyContext {
    symbols: Set<string>;
    assetIds: Set<string>;
    pairs: { activity: MatchableActivity; existing: ExistingActivityLike }[];
  }
  const contextByKey = new Map<string, KeyContext>();
  activities.forEach((a, i) => {
    const key = keys[i];
    if (!key || matches[i]!.kind === 'new') return;
    const ctx = contextByKey.get(key) ?? {
      symbols: new Set<string>(),
      assetIds: new Set<string>(),
      pairs: [],
    };
    const aSym = normSymbol(a.assetSymbol);
    if (aSym) ctx.symbols.add(aSym);
    const e = pairOf.get(i);
    if (e) {
      if (!isUnlinked(e)) {
        const eSym = normSymbol(e.assetSymbol);
        if (eSym) ctx.symbols.add(eSym);
      }
      const eId = (e.assetId ?? '').trim();
      if (eId) ctx.assetIds.add(eId);
      ctx.pairs.push({ activity: a, existing: e });
    }
    contextByKey.set(key, ctx);
  });

  const extraCopies: ExistingActivityLike[] = [];
  for (const [key, ctx] of contextByKey) {
    for (const e of byKey.get(key) ?? []) {
      if (consumed.has(e.id)) continue;
      if (isVoidStatus(e.status)) continue;
      if (isUnlinked(e)) {
        extraCopies.push(e);
        continue;
      }
      const eSym = normSymbol(e.assetSymbol);
      const eId = (e.assetId ?? '').trim();
      if ((eSym && ctx.symbols.has(eSym)) || (eId && ctx.assetIds.has(eId))) {
        extraCopies.push(e);
        continue;
      }
      if (
        ctx.pairs.some(({ activity }) =>
          isCrossSymbolExtraCopy(activity, e, batchSymbols, learnedAssets),
        )
      ) {
        extraCopies.push(e);
      }
    }
  }

  return {
    matches,
    extraCopies,
    counts: {
      new: matches.filter((m) => m.kind === 'new').length,
      existing: matches.filter((m) => m.kind === 'existing').length,
      existingUnlinked: matches.filter((m) => m.kind === 'existing-unlinked').length,
      extraCopies: extraCopies.length,
    },
  };
}
