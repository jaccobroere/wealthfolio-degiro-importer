/**
 * Adapter between host activities / prepared drafts and the pure-core
 * content matcher (`src/duplicates/existing-match.ts`).
 */
import type { ActivityDetails, AssetResolutionInput } from '@wealthfolio/addon-sdk';

import type { ActivityDraft } from '../domain/activity-draft';
import { isInstrumentSymbol } from '../domain/activity-draft';
import type { ExistingActivityLike, MatchableActivity } from '../duplicates/existing-match';
import { readActivityMetadata } from './duplicate-index';

/** Map a host activity to the matcher's minimal shape. Voided rows are dropped. */
export function toExistingActivities(activities: ActivityDetails[]): ExistingActivityLike[] {
  return activities
    .filter((a) => a.status !== 'VOID')
    .map((a) => {
      const meta = readActivityMetadata(a);
      const sourceTickerOrIsin = meta?.sourceTickerOrIsin;
      const sourceGroupId = meta?.sourceGroupId;
      return {
        id: a.id,
        activityType: a.activityType,
        date: a.date,
        quantity: a.quantity,
        unitPrice: a.unitPrice,
        amount: a.amount,
        currency: a.currency,
        assetSymbol: a.assetSymbol,
        assetId: a.assetId,
        assetName: a.assetName ?? null,
        exchangeMic: a.exchangeMic ?? null,
        sourceTickerOrIsin: typeof sourceTickerOrIsin === 'string' ? sourceTickerOrIsin : null,
        sourceGroupId: typeof sourceGroupId === 'string' ? sourceGroupId : null,
      };
    });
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
    ...(draft.group?.orderId ? { sourceGroupId: draft.group.orderId } : {}),
    ...(draft.isin
      ? { sourceTickerOrIsin: draft.isin }
      : isInstrumentSymbol(draft.symbol)
        ? { sourceTickerOrIsin: draft.symbol }
        : {}),
  };
}
