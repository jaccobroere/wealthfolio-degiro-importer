/**
 * Adapter between host activities / prepared drafts and the pure-core
 * content matcher (`src/duplicates/existing-match.ts`).
 */
import type { ActivityDetails, AssetResolutionInput } from '@wealthfolio/addon-sdk';

import type { ActivityDraft } from '../domain/activity-draft';
import { isInstrumentSymbol } from '../domain/activity-draft';
import {
  draftSourceIdentity,
  type ExistingActivityLike,
  type MatchableActivity,
} from '../duplicates/existing-match';
import { isOwnedByThisImporter, readActivityMetadata } from './duplicate-index';

/** Read a non-empty string field from owned importer metadata. */
function ownedString(meta: Record<string, unknown> | undefined, key: string): string | null {
  const value = meta?.[key];
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * Pick the single non-empty value in an asset group, or `undefined` when the
 * field is absent or ambiguous (conflicting values).
 */
function uniqueOwnedValue(values: readonly (string | null)[]): string | undefined {
  const present = values.filter((value): value is string => value !== null);
  if (present.length === 0) return undefined;
  const normalized = new Set(present.map((value) => value.trim().toUpperCase()));
  if (normalized.size !== 1) return undefined;
  return present[0];
}

/**
 * Map a host activity to the matcher's minimal shape.
 *
 * Source metadata is trusted only when `metadata.importerId` is this add-on's
 * id, the same isolation policy used by `buildDuplicateIndex`. VOID rows are
 * kept so a voided copy suppresses re-import matching; the matcher excludes
 * them from extra copies.
 *
 * Sibling propagation: most rows persisted through `activities.import` carry
 * no metadata, while seed rows (and FX pairs) persisted through `saveMany` do.
 * Within an `assetId`, the unique owned `sourceTickerOrIsin` is propagated to
 * siblings that lack their own value, so a re-import can still prove the
 * source identity when the metadata-bearing seed row is outside the current
 * import range. `sourceGroupId` identifies a specific order/event, not an
 * asset property, so it is never propagated to siblings. Explicit owned
 * metadata is never overwritten, asset groups with conflicting ticker/ISIN
 * values propagate nothing for that field, and activities carrying foreign
 * importer metadata are excluded from propagation as both sources and targets.
 */
export function toExistingActivities(activities: ActivityDetails[]): ExistingActivityLike[] {
  interface Entry {
    mapped: ExistingActivityLike;
    ownTickerOrIsin: string | null;
    foreignMetadata: boolean;
  }

  const entries: Entry[] = activities.map((a) => {
    const meta = readActivityMetadata(a);
    const owned = isOwnedByThisImporter(meta) ? meta : undefined;
    const foreignMetadata = meta !== undefined && owned === undefined;
    const sourceTickerOrIsin = ownedString(owned, 'sourceTickerOrIsin');
    const sourceGroupId = ownedString(owned, 'sourceGroupId');
    return {
      mapped: {
        id: a.id,
        activityType: a.activityType,
        status: a.status ?? null,
        date: a.date,
        quantity: a.quantity,
        unitPrice: a.unitPrice,
        amount: a.amount,
        currency: a.currency,
        assetSymbol: a.assetSymbol,
        assetId: a.assetId,
        assetName: a.assetName ?? null,
        exchangeMic: a.exchangeMic ?? null,
        sourceTickerOrIsin,
        sourceGroupId,
      },
      ownTickerOrIsin: sourceTickerOrIsin,
      foreignMetadata,
    };
  });

  const byAssetId = new Map<string, Entry[]>();
  for (const entry of entries) {
    if (entry.foreignMetadata) continue;
    const assetId = (entry.mapped.assetId ?? '').trim();
    if (!assetId) continue;
    const group = byAssetId.get(assetId) ?? [];
    group.push(entry);
    byAssetId.set(assetId, group);
  }

  for (const group of byAssetId.values()) {
    if (group.length < 2) continue;
    const tickerOrIsin = uniqueOwnedValue(group.map((entry) => entry.ownTickerOrIsin));
    if (tickerOrIsin === undefined) continue;
    for (const entry of group) {
      if (entry.mapped.sourceTickerOrIsin === null) {
        entry.mapped.sourceTickerOrIsin = tickerOrIsin;
      }
    }
  }

  return entries.map((entry) => entry.mapped);
}

/**
 * Map a draft to the matcher's shape. Instrument drafts carry their reviewed
 * canonical symbol when one is known, otherwise their source identifier.
 */
export function toMatchable(
  draft: ActivityDraft,
  asset?: Pick<AssetResolutionInput, 'symbol'>,
): MatchableActivity {
  return {
    activityType: draft.activityType,
    date: draft.date,
    quantity: draft.quantity,
    unitPrice: draft.unitPrice,
    amount: draft.amount,
    currency: draft.currency,
    ...(isInstrumentSymbol(draft.symbol) ? { assetSymbol: asset?.symbol ?? draft.symbol } : {}),
    ...(draft.symbolName ? { sourceName: draft.symbolName } : {}),
    ...draftSourceIdentity(draft),
  };
}
