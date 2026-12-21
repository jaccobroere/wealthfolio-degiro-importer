/**
 * Importer page — four-step review/reconciliation wizard.
 *
 * State machine: upload → mapping → review → reconcile → importing → done
 *
 * Runs inside the sandbox iframe using the single add-on-owned React root
 * Uses React state/effects + direct `ctx.api` calls. No host query
 * client wrapper and no router-hook dependency (React Router is unavailable in
 * the sandbox).
 *
 * Privacy: the UI never displays raw rows, balances, or order IDs by default.
 * Review shows normalized values + source row number/type only. Money is
 * displayed via decimal strings (no floating point).
 *
 * Import is disabled until ALL of: account selected; zero fatal/unknown rows;
 * all traded securities resolved; reconciliation residual rules pass; user
 * acknowledgement checkbox checked. A final confirmation precedes the single
 * import call. Upload, mapping, review, and reconciliation never write.
 */
import { useCallback, useEffect, useMemo, useReducer, useState, type ReactElement } from 'react';
import type {
  AddonContext,
  AddonRouteLocation,
  ImportMappingData,
  SymbolSearchResult,
} from '@wealthfolio/addon-sdk';

import { Button } from '@wealthfolio/ui';

import { UploadStep } from '../components/upload-step';
import { MappingStep } from '../components/mapping-step';
import { MappingSettingsPanel } from '../components/mapping-settings-panel';
import { ReviewStep } from '../components/review-step';
import { ReconciliationPanel } from '../components/reconciliation-panel';
import { ImportResult } from '../components/import-result';
import { Settings2 } from 'lucide-react';
import {
  initialImportState,
  importReducer,
  buildReviewRows,
  computeConservation,
  computeReconciliationResiduals,
  computeImportGate,
  computeAccountMatch,
  securityContexts,
  type ImportState,
  type SecurityContext,
  type UploadSummary,
  type SymbolResolution,
  type ResolvedMapping,
} from '../state/import-state';
import { rebuildWithOverrides, type PipelineResultWithFingerprints } from '../parser/parse-and-map';
import type { RowOverride } from '../domain/row-override';
import { previewRowOutcome } from '../validation/preview-row';
import { getAllAccounts, getActivities, getImportMapping, searchTicker } from '../wealthfolio/api';
import { buildDuplicateIndex } from '../wealthfolio/duplicate-index';
import { toExistingActivities } from '../wealthfolio/existing-activities';
import {
  countSavedMappings,
  readPreferredExchanges,
  readSavedMappings,
  resolveSymbol,
  resultToIdentity,
  identityToAsset,
  withPreferredExchanges,
  withSavedMapping,
  withoutAllSavedMappings,
  withoutSavedMapping,
  type CanonicalIdentity,
} from '../wealthfolio/symbol-mappings';
import { MappingPersistence } from '../wealthfolio/mapping-persistence';
import { broadSearch } from '../wealthfolio/broad-search';
import {
  DEFAULT_PREFERRED_EXCHANGES,
  rankListings,
  suggestListing,
  type RankedListing,
} from '../mapping/listing-choice';
import type { RankedResultView } from '../components/mapping-step';
import { runImport } from '../wealthfolio/import';
import type { ImportFlowResult } from '../wealthfolio/types';
import { isInstrumentSymbol } from '../domain/activity-draft';
import { IMPORTER_ID } from '../wealthfolio/types';

export interface ImporterPageProps {
  /** The 3.6.1 addon context. */
  ctx: AddonContext | null;
  /** Route location supplied by the host on each render. */
  location: AddonRouteLocation;
}

export function ImporterPage({ ctx }: ImporterPageProps): ReactElement {
  const [state, dispatch] = useReducer(importReducer, undefined, initialImportState);
  const [searchingFor, setSearchingFor] = useState<string | null>(null);
  // Raw search results per security (re-ranked when preferences change).
  const [rawResults, setRawResults] = useState<Record<string, RawSearch>>({});
  const [preferredExchanges, setPreferredExchanges] = useState<string[]>([
    ...DEFAULT_PREFERRED_EXCHANGES,
  ]);
  /** Persisted mappings for the selected account, keyed by source ISIN/ticker. */
  const [savedMappings, setSavedMappings] = useState<Record<string, CanonicalIdentity>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [loadingMappings, setLoadingMappings] = useState(false);
  const [mappingsLoadError, setMappingsLoadError] = useState<string | null>(null);
  const [acceptingSuggestedMappings, setAcceptingSuggestedMappings] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [mappingError, setMappingError] = useState<string | null>(null);
  const rememberedCount = Object.keys(savedMappings).length;
  const mappingPersistence = useMemo(
    () => (ctx ? new MappingPersistence(ctx.api, IMPORTER_ID) : null),
    [ctx],
  );

  // Load accounts on mount.
  useEffect(() => {
    if (!ctx) return;
    let cancelled = false;
    getAllAccounts(ctx.api)
      .then((accounts) => {
        if (cancelled) return;
        dispatch({
          type: 'ACCOUNTS_LOADED',
          accounts: accounts.map((a) => ({ id: a.id, name: a.name, currency: a.currency })),
        });
      })
      .catch(() => {
        // Non-fatal: user sees "no accounts".
      });
    return () => {
      cancelled = true;
    };
  }, [ctx]);

  // When an account is selected, load the duplicate index + saved mappings.
  useEffect(() => {
    if (!ctx || !state.accountId) return;
    const accountId = state.accountId;
    let cancelled = false;

    // Load what is already on the account: legacy fingerprints plus the
    // activities themselves, for the "already in Wealthfolio" preview.
    getActivities(ctx.api, accountId)
      .then((activities) => {
        if (cancelled) return;
        const index = buildDuplicateIndex(activities);
        dispatch({
          type: 'DUPLICATE_INDEX_LOADED',
          fingerprints: index.importedFingerprints,
          existing: toExistingActivities(activities),
        });
      })
      .catch(() => {
        // Non-fatal: empty duplicate index.
      });

    // Load saved mappings and the exchange preference; auto-apply verified
    // mappings. A saved listing is re-verified by searching its own provider
    // symbol (e.g. `IWDA.AS`), falling back to the broad search, because an
    // ISIN search alone only returns the primary listing.
    setLoadingMappings(true);
    getImportMapping(ctx.api, accountId, IMPORTER_ID)
      .then(async (mapping) => {
        if (cancelled) return;
        const saved = readSavedMappings(mapping);
        setSavedMappings(Object.fromEntries(saved));
        setMappingsLoadError(null);
        setPreferredExchanges(readPreferredExchanges(mapping) ?? [...DEFAULT_PREFERRED_EXCHANGES]);
        const resolutions: Record<string, SymbolResolution> = {};
        for (const sym of state.instrumentSymbols) {
          const savedIdentity = saved.get(sym);
          if (savedIdentity) {
            try {
              const direct = await searchTicker(
                ctx.api,
                savedIdentity.providerSymbol ?? savedIdentity.symbol,
              );
              let outcome = resolveSymbol(sym, saved, direct);
              if (outcome.status !== 'resolved' || direct.length === 0) {
                // Not confirmed by its own listing: verify against the broad
                // search. Only when nothing at all is found (offline) is the
                // saved mapping trusted as-is.
                const broad = await broadSearch(ctx.api, searchInputFor(sym, contexts[sym]));
                outcome = resolveSymbol(sym, saved, [...direct, ...broad.results]);
              }
              resolutions[sym] = outcomeToResolution(sym, outcome);
            } catch {
              resolutions[sym] = { status: 'pending' };
            }
          } else {
            resolutions[sym] = { status: 'pending' };
          }
        }
        if (!cancelled) dispatch({ type: 'SYMBOL_RESOLUTIONS', resolutions });
      })
      .catch(() => {
        if (cancelled) return;
        // Non-fatal: all symbols stay pending, and the settings panel says why
        // no remembered mappings are shown.
        setMappingsLoadError(
          'Wealthfolio could not load the remembered mappings for this account.',
        );
      })
      .finally(() => {
        if (!cancelled) setLoadingMappings(false);
      });

    return () => {
      cancelled = true;
    };
    // `contexts` derives from the same pipeline as `instrumentSymbols`.
  }, [ctx, state.accountId, state.instrumentSymbols]);

  // Re-run the pure pipeline whenever the reviewer changes a row decision.
  // `parsed` always holds the pristine CSV rows, so overrides are re-applied
  // from the original values rather than stacked on a previous edit.
  const parsed = state.pipeline?.parsed;
  const overridesVersion = state.overridesVersion;
  const overrides = state.overrides;
  useEffect(() => {
    if (overridesVersion === 0 || !parsed) {
      // A reset clears the decisions; make sure the flag does not stick true
      // when an in-flight rebuild was cancelled before it could settle.
      setRebuilding(false);
      return;
    }
    let cancelled = false;
    setRebuilding(true);
    rebuildWithOverrides(parsed, overrides)
      .then((pipeline) => {
        if (!cancelled) dispatch({ type: 'PIPELINE_REBUILT', pipeline });
      })
      .catch((err) => {
        // The recorded decisions and the pipeline in state have diverged, so
        // the batch must not be imported until a later rebuild succeeds.
        if (cancelled) return;
        // Deliberately does not surface `err.message`: a decimal/parse error
        // can embed the raw source value, which must not reach a rendered
        // surface.
        void err;
        dispatch({ type: 'REBUILD_FAILED', message: 'Could not recalculate the changed rows' });
      })
      .finally(() => {
        if (!cancelled) setRebuilding(false);
      });
    return () => {
      cancelled = true;
    };
  }, [parsed, overrides, overridesVersion]);

  // Exact per-row preview: re-runs the real pipeline with the candidate
  // decision merged in, so a row's order-group siblings are accounted for.
  // `RowEditor` defers the call, so typing is not blocked by it.
  const predictRowOutcome = useCallback(
    (rowIndex: number, candidate: RowOverride | null) =>
      previewRowOutcome(parsed?.rows ?? [], overrides, rowIndex, candidate),
    [parsed, overrides],
  );

  // Derived data.
  const reviewRows = useMemo(() => buildReviewRows(state), [state]);
  const sourceRows = useMemo(
    () => new Map((parsed?.rows ?? []).map((r) => [r.rowIndex, r])),
    [parsed],
  );
  const conservation = useMemo(() => computeConservation(state), [state]);
  const residuals = useMemo(() => computeReconciliationResiduals(state), [state]);
  const gate = useMemo(() => computeImportGate(state), [state]);
  const accountMatch = useMemo(() => computeAccountMatch(state), [state]);
  const batch = state.pipeline?.batch;
  const contexts = useMemo(() => (batch ? securityContexts(batch) : {}), [batch]);
  const reconciliation = state.pipeline?.reconciliation;

  // Handlers.
  function handleParsed(pipeline: PipelineResultWithFingerprints, summary: UploadSummary): void {
    dispatch({ type: 'UPLOAD_SUCCESS', pipeline, summary });
  }

  /** Change the selected account and clear the previous account's state. */
  function handleSelectAccount(accountId: string): void {
    if (accountId !== state.accountId) {
      setSavedMappings({});
      setMappingsLoadError(null);
      setMappingError(null);
      setPreferredExchanges([...DEFAULT_PREFERRED_EXCHANGES]);
    }
    dispatch({ type: 'SELECT_ACCOUNT', accountId });
  }

  /** Rank one security's raw results with the current preferences. */
  function rankFor(sym: string): RankedResultView[] {
    const raw = rawResults[sym];
    if (!raw) return [];
    const ranked = rankListings(raw.results, {
      ...(contexts[sym]?.tradedCurrency ? { tradedCurrency: contexts[sym]?.tradedCurrency } : {}),
      ...(raw.anchorName ? { anchorName: raw.anchorName } : {}),
      preferredExchanges,
    });
    const suggested = suggestListing(ranked);
    return ranked.map((r) => toView(r, r === suggested));
  }

  const rankedResults = useMemo(() => {
    const out: Record<string, RankedResultView[]> = {};
    for (const sym of Object.keys(rawResults)) out[sym] = rankFor(sym);
    return out;
    // rankFor reads exactly these inputs.
  }, [rawResults, preferredExchanges, contexts]);

  /**
   * Search one security. Without a query this is the broad search (ISIN,
   * ticker roots, instrument and product names); with a query it is exactly
   * the reviewer's search, still ranked against the known instrument.
   */
  function handleSearchSymbol(sourceTickerOrIsin: string, query?: string): void {
    if (!ctx) return;
    setSearchingFor(sourceTickerOrIsin);
    const custom = query?.trim();
    const search: Promise<RawSearch> = custom
      ? searchTicker(ctx.api, custom).then((results) => ({
          results,
          ...(rawResults[sourceTickerOrIsin]?.anchorName
            ? { anchorName: rawResults[sourceTickerOrIsin]?.anchorName }
            : {}),
        }))
      : broadSearch(ctx.api, searchInputFor(sourceTickerOrIsin, contexts[sourceTickerOrIsin]));
    search
      .then((raw) => {
        setRawResults((prev) => ({ ...prev, [sourceTickerOrIsin]: raw }));
        // A saved mapping outside the current statement is only being edited
        // from the settings panel; it does not own a wizard resolution.
        if (!state.instrumentSymbols.includes(sourceTickerOrIsin)) return;
        // A confirmed mapping stays until the reviewer picks another listing.
        if (state.symbolResolutions[sourceTickerOrIsin]?.status === 'resolved') return;
        dispatch({
          type: 'RESOLVE_SYMBOL',
          sourceTickerOrIsin,
          resolution:
            raw.results.length === 0
              ? { status: 'no-results' }
              : raw.results.length > 1
                ? { status: 'ambiguous', candidateCount: raw.results.length }
                : { status: 'pending' },
        });
      })
      .catch(() => {
        if (!state.instrumentSymbols.includes(sourceTickerOrIsin)) return;
        dispatch({
          type: 'RESOLVE_SYMBOL',
          sourceTickerOrIsin,
          resolution: { status: 'blocked', reason: 'Search failed' },
        });
      })
      .finally(() => setSearchingFor(null));
  }

  function persistMapping(sourceTickerOrIsin: string, identity: CanonicalIdentity): void {
    if (!mappingPersistence || !state.accountId) return;
    setMappingError(null);
    void mappingPersistence
      .update(state.accountId, (mapping) => withSavedMapping(mapping, sourceTickerOrIsin, identity))
      .then((updated) => {
        setSavedMappings(savedMappingsRecord(updated));
      })
      .catch(() => {
        setMappingError('Wealthfolio could not save this mapping. It applies only to this import.');
      });
  }

  function handleConfirmSymbol(sourceTickerOrIsin: string, resultIndex: number): void {
    const view = rankedResults[sourceTickerOrIsin]?.[resultIndex];
    if (!ctx || !view) return;
    const identity = viewToIdentity(view);
    dispatch({
      type: 'RESOLVE_SYMBOL',
      sourceTickerOrIsin,
      resolution: {
        status: 'resolved',
        mapping: toResolvedMapping(sourceTickerOrIsin, identity, false),
      },
    });
    persistMapping(sourceTickerOrIsin, identity);
  }

  async function handleForgetSavedMapping(sourceTickerOrIsin: string): Promise<void> {
    if (!mappingPersistence || !state.accountId) return;
    setMappingError(null);
    try {
      const updated = await mappingPersistence.update(state.accountId, (mapping) =>
        withoutSavedMapping(mapping, sourceTickerOrIsin),
      );
      setSavedMappings(savedMappingsRecord(updated));
      dispatch({
        type: 'RESOLVE_SYMBOL',
        sourceTickerOrIsin,
        resolution: { status: 'pending' },
      });
      handleSearchSymbol(sourceTickerOrIsin);
    } catch {
      setMappingError('Wealthfolio could not remove the remembered mapping. Try again.');
    }
  }

  /** Replace a remembered mapping from the settings panel (CSV or not). */
  async function handleChangeSavedMapping(
    sourceTickerOrIsin: string,
    resultIndex: number,
  ): Promise<void> {
    const view = rankedResults[sourceTickerOrIsin]?.[resultIndex];
    if (!view || !mappingPersistence || !state.accountId) return;
    const identity = viewToIdentity(view);
    setMappingError(null);
    if (state.instrumentSymbols.includes(sourceTickerOrIsin)) {
      dispatch({
        type: 'RESOLVE_SYMBOL',
        sourceTickerOrIsin,
        resolution: {
          status: 'resolved',
          mapping: toResolvedMapping(sourceTickerOrIsin, identity, false),
        },
      });
    }
    try {
      const updated = await mappingPersistence.update(state.accountId, (mapping) =>
        withSavedMapping(mapping, sourceTickerOrIsin, identity),
      );
      setSavedMappings(savedMappingsRecord(updated));
    } catch {
      setMappingError('Wealthfolio could not save this mapping. It applies only to this import.');
    }
  }

  /** Remove one remembered mapping from the settings panel. */
  async function handleRemoveSavedMapping(sourceTickerOrIsin: string): Promise<void> {
    if (!mappingPersistence || !state.accountId) return;
    setMappingError(null);
    try {
      const updated = await mappingPersistence.update(state.accountId, (mapping) =>
        withoutSavedMapping(mapping, sourceTickerOrIsin),
      );
      setSavedMappings(savedMappingsRecord(updated));
      setRawResults((prev) => {
        if (!(sourceTickerOrIsin in prev)) return prev;
        const next = { ...prev };
        delete next[sourceTickerOrIsin];
        return next;
      });
      if (state.instrumentSymbols.includes(sourceTickerOrIsin)) {
        dispatch({
          type: 'RESOLVE_SYMBOL',
          sourceTickerOrIsin,
          resolution: { status: 'pending' },
        });
      }
    } catch {
      setMappingError('Wealthfolio could not remove the remembered mapping. Try again.');
    }
  }

  /**
   * Forget every mapping this add-on remembers for the selected account.
   * Other importers' mappings are kept. All securities return to pending.
   */
  async function handleForgetAllMappings(): Promise<void> {
    if (!mappingPersistence || !state.accountId) return;
    setMappingError(null);
    try {
      const verified = await mappingPersistence.updateAndRead(
        state.accountId,
        withoutAllSavedMappings,
      );
      if (countSavedMappings(verified) !== 0) {
        setMappingError('Wealthfolio did not clear the remembered mappings. Nothing was reset.');
        return;
      }
      setSavedMappings({});
      setRawResults({});
      const resolutions: Record<string, SymbolResolution> = {};
      for (const sym of state.instrumentSymbols) resolutions[sym] = { status: 'pending' };
      dispatch({ type: 'SYMBOL_RESOLUTIONS', resolutions });
    } catch {
      setMappingError('Wealthfolio could not clear the remembered mappings. Nothing was reset.');
    }
  }

  /** Save the exchange preference for this account and re-rank results. */
  async function handleSavePreferredExchanges(exchanges: string[]): Promise<void> {
    const next = exchanges.length > 0 ? exchanges : [...DEFAULT_PREFERRED_EXCHANGES];
    setPreferredExchanges(next);
    if (!mappingPersistence || !state.accountId) return;
    try {
      await mappingPersistence.update(state.accountId, (mapping) =>
        withPreferredExchanges(mapping, next),
      );
    } catch {
      setMappingError('Wealthfolio could not save the preferred exchanges. They apply only here.');
    }
  }

  /**
   * Accept the suggested listing for every unresolved security: the same
   * instrument, in the currency the statement traded it in, and strictly
   * first on the exchange preference. Anything else stays for review, with
   * its ranked results shown. Existing confirmed mappings are never replaced.
   */
  async function handleAcceptAllSuggestedMappings(): Promise<void> {
    if (!ctx || !state.accountId || acceptingSuggestedMappings) return;

    setAcceptingSuggestedMappings(true);
    try {
      const resolutions = { ...state.symbolResolutions };
      const newlyConfirmed: [string, CanonicalIdentity][] = [];
      const fetched: Record<string, RawSearch> = {};
      for (const sym of state.instrumentSymbols) {
        if (resolutions[sym]?.status === 'resolved') continue;
        try {
          const raw = await broadSearch(ctx.api, searchInputFor(sym, contexts[sym]));
          fetched[sym] = raw;
          const ranked = rankListings(raw.results, {
            ...(contexts[sym]?.tradedCurrency
              ? { tradedCurrency: contexts[sym]?.tradedCurrency }
              : {}),
            ...(raw.anchorName ? { anchorName: raw.anchorName } : {}),
            preferredExchanges,
          });
          const suggested = suggestListing(ranked);
          if (suggested) {
            const identity = resultToIdentity(suggested.candidate);
            resolutions[sym] = {
              status: 'resolved',
              mapping: toResolvedMapping(sym, identity, false),
            };
            newlyConfirmed.push([sym, identity]);
          } else {
            resolutions[sym] =
              raw.results.length === 0
                ? { status: 'no-results' }
                : { status: 'ambiguous', candidateCount: raw.results.length };
          }
        } catch {
          resolutions[sym] = { status: 'blocked', reason: 'Search failed' };
        }
      }

      setRawResults((prev) => ({ ...prev, ...fetched }));
      dispatch({ type: 'SYMBOL_RESOLUTIONS', resolutions });

      if (mappingPersistence && newlyConfirmed.length > 0) {
        try {
          const updated = await mappingPersistence.update(state.accountId, (mapping) =>
            newlyConfirmed.reduce(
              (next, [sourceTickerOrIsin, identity]) =>
                withSavedMapping(next, sourceTickerOrIsin, identity),
              mapping,
            ),
          );
          setSavedMappings(savedMappingsRecord(updated));
        } catch {
          setMappingError(
            'Wealthfolio could not save the suggested mappings. They apply only to this import.',
          );
        }
      }
    } finally {
      setAcceptingSuggestedMappings(false);
    }
  }

  async function handleImport(): Promise<void> {
    if (!ctx || !state.accountId || !state.pipeline || !gate.enabled) return;
    dispatch({ type: 'IMPORT_START' });
    try {
      const accountId = state.accountId;
      const drafts = state.pipeline.batch.activities;

      // Build the asset resolver from confirmed mappings.
      const resolveAsset = async (draft: import('../domain/activity-draft').ActivityDraft) => {
        const key = draft.isin ?? (isInstrumentSymbol(draft.symbol) ? draft.symbol : undefined);
        if (!key) return undefined;
        const res = state.symbolResolutions[key];
        if (res?.status === 'resolved') {
          return identityToAsset({
            symbol: res.mapping.symbol,
            ...(res.mapping.exchangeMic ? { exchangeMic: res.mapping.exchangeMic } : {}),
            ...(res.mapping.providerId ? { providerId: res.mapping.providerId } : {}),
            ...(res.mapping.quoteCcy ? { quoteCcy: res.mapping.quoteCcy } : {}),
            ...(res.mapping.instrumentType ? { instrumentType: res.mapping.instrumentType } : {}),
            ...(res.mapping.providerSymbol ? { providerSymbol: res.mapping.providerSymbol } : {}),
            ...(res.mapping.kind ? { kind: res.mapping.kind } : {}),
          });
        }
        return undefined;
      };

      const flowResult: ImportFlowResult = await runImport(
        ctx.api,
        accountId,
        drafts,
        resolveAsset,
      );
      dispatch({
        type: 'IMPORT_SUCCESS',
        result: {
          attempted: flowResult.attempted,
          created: flowResult.created,
          skippedDuplicates: flowResult.skippedDuplicates,
          alreadyInAccount: flowResult.alreadyInAccount,
          alreadyInAccountUnlinked: flowResult.alreadyInAccountUnlinked,
          assetsCreated: flowResult.assetsCreated,
          blocked: flowResult.blocked,
          failed: flowResult.failedFingerprints.length,
          failures: flowResult.failures,
          chunkSize: flowResult.chunkSize,
          chunks: flowResult.chunks,
          ...(flowResult.fatal ? { fatal: flowResult.fatal } : {}),
        },
      });
    } catch (err) {
      dispatch({
        type: 'IMPORT_ERROR',
        message: err instanceof Error ? err.message : 'Import failed',
      });
    }
  }

  // Render the stepper + current step.
  return (
    <div className="degiro-importer max-w-4xl mx-auto p-6 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold">DEGIRO Importer</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Import DEGIRO account-statement CSV exports with symbol review and duplicate-safe
            writes.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setSettingsOpen((open) => !open)}
          aria-expanded={settingsOpen}
          aria-controls="mappings-settings-panel"
          disabled={!ctx}
          data-testid="mappings-settings-toggle"
        >
          <Settings2 className="h-4 w-4" />
          Mappings &amp; settings
        </Button>
      </div>

      {settingsOpen && ctx ? (
        <MappingSettingsPanel
          accounts={state.accounts}
          accountId={state.accountId}
          onSelectAccount={handleSelectAccount}
          savedMappings={savedMappings}
          loadingMappings={loadingMappings}
          loadError={mappingsLoadError}
          mappingError={mappingError}
          preferredExchanges={preferredExchanges}
          onSavePreferredExchanges={handleSavePreferredExchanges}
          onForgetAllMappings={handleForgetAllMappings}
          searchingFor={searchingFor}
          rankedResults={rankedResults}
          onSearchMapping={handleSearchSymbol}
          onChangeMapping={handleChangeSavedMapping}
          onRemoveMapping={handleRemoveSavedMapping}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}

      <Stepper step={state.step} />

      {!ctx ? (
        <p className="text-sm text-muted-foreground">
          Addon context unavailable. The importer cannot run outside the Wealthfolio sandbox.
        </p>
      ) : null}

      {state.step === 'upload' ? (
        <UploadStep
          onParsed={handleParsed}
          uploadError={state.uploadError}
          uploadSummary={state.uploadSummary}
        />
      ) : null}

      {state.step === 'mapping' ? (
        <MappingStep
          uploadSummary={state.uploadSummary!}
          accounts={state.accounts}
          accountId={state.accountId}
          onSelectAccount={handleSelectAccount}
          instrumentSymbols={state.instrumentSymbols}
          symbolResolutions={state.symbolResolutions}
          onSearchSymbol={handleSearchSymbol}
          onConfirmSymbol={handleConfirmSymbol}
          onForgetSavedMapping={handleForgetSavedMapping}
          onAcceptAllSuggested={handleAcceptAllSuggestedMappings}
          searchingFor={searchingFor}
          rankedResults={rankedResults}
          securityContexts={contexts}
          rememberedCount={rememberedCount}
          onOpenSettings={() => setSettingsOpen(true)}
          mappingError={settingsOpen ? null : mappingError}
          loadingMappings={loadingMappings}
          acceptingSuggestedMappings={acceptingSuggestedMappings}
          onContinue={() => dispatch({ type: 'GOTO_STEP', step: 'review' })}
          onBack={() => dispatch({ type: 'RESET_UPLOAD' })}
        />
      ) : null}

      {state.step === 'review' ? (
        <ReviewStep
          rows={reviewRows}
          filters={state.filters}
          onFiltersChange={(f) => dispatch({ type: 'SET_FILTERS', filters: f })}
          sourceRows={sourceRows}
          overrides={state.overrides}
          onOverrideChange={(rowIndex: number, override: RowOverride | null) =>
            dispatch({ type: 'SET_ROW_OVERRIDE', rowIndex, override })
          }
          onClearOverrides={() => dispatch({ type: 'CLEAR_ROW_OVERRIDES' })}
          rebuilding={rebuilding}
          rebuildError={state.rebuildError}
          predict={predictRowOutcome}
          onContinue={() => dispatch({ type: 'GOTO_STEP', step: 'reconcile' })}
          onBack={() => dispatch({ type: 'GOTO_STEP', step: 'mapping' })}
        />
      ) : null}

      {state.step === 'reconcile' && reconciliation ? (
        <ReconciliationPanel
          state={state}
          reconciliation={reconciliation}
          conservation={conservation}
          residuals={residuals}
          gate={gate}
          accountMatch={accountMatch}
          onAcknowledge={(checked) => dispatch({ type: 'SET_ACKNOWLEDGED', acknowledged: checked })}
          onImport={handleImport}
          onBack={() => dispatch({ type: 'GOTO_STEP', step: 'review' })}
        />
      ) : null}

      {state.step === 'importing' ? (
        <div className="space-y-4">
          <h2 className="text-lg font-semibold">Importing…</h2>
          <p className="text-sm text-muted-foreground">
            Validating and writing activities. Do not close this page.
          </p>
        </div>
      ) : null}

      {state.step === 'done' && state.importResult ? (
        <ImportResult
          result={state.importResult}
          onReset={() => dispatch({ type: 'RESET' })}
          onReviewMappings={() => {
            if (!state.accountId) return;
            // Re-selecting the account clears the reviewed mappings and
            // acknowledgement, then re-verifies every remembered mapping.
            handleSelectAccount(state.accountId);
            dispatch({ type: 'GOTO_STEP', step: 'mapping' });
          }}
        />
      ) : null}
    </div>
  );
}

/** Raw results of one security's search, before ranking. */
interface RawSearch {
  results: SymbolSearchResult[];
  anchorName?: string;
}

/** Persisted mapping document → savedMappings React record. */
function savedMappingsRecord(mapping: ImportMappingData): Record<string, CanonicalIdentity> {
  return Object.fromEntries(readSavedMappings(mapping));
}

const ISIN_PATTERN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;

/** Broad-search input for a DEGIRO source key (ISIN or product name). */
function searchInputFor(sourceKey: string, context: SecurityContext | undefined) {
  return ISIN_PATTERN.test(sourceKey)
    ? { isin: sourceKey, ...(context?.name ? { name: context.name } : {}) }
    : { name: sourceKey };
}

/** A ranked search result as the mapping step shows it. */
function toView(r: RankedListing<SymbolSearchResult>, suggested: boolean): RankedResultView {
  const c = r.candidate;
  return {
    symbol: c.canonicalSymbol ?? c.symbol,
    providerSymbolLabel: c.symbol,
    exchange: c.exchangeName ?? c.exchange,
    ...((c.canonicalExchangeMic ?? c.exchangeMic)
      ? { exchangeMic: c.canonicalExchangeMic ?? c.exchangeMic }
      : {}),
    ...(c.providerId ? { providerId: c.providerId } : {}),
    ...(c.currency ? { quoteCcy: c.currency } : {}),
    ...(c.quoteType ? { instrumentType: c.quoteType } : {}),
    ...(c.providerSymbol ? { providerSymbol: c.providerSymbol } : {}),
    ...(c.assetKind ? { kind: c.assetKind } : {}),
    ...(c.longName || c.shortName ? { name: c.longName || c.shortName } : {}),
    sameInstrument: r.sameInstrument,
    currencyMatch: r.currencyMatch,
    preferredExchange: Number.isFinite(r.exchangeRank),
    suggested,
  };
}

function viewToIdentity(view: RankedResultView): CanonicalIdentity {
  return {
    symbol: view.symbol,
    ...(view.exchangeMic ? { exchangeMic: view.exchangeMic } : {}),
    ...(view.providerId ? { providerId: view.providerId } : {}),
    ...(view.quoteCcy ? { quoteCcy: view.quoteCcy } : {}),
    ...(view.instrumentType ? { instrumentType: view.instrumentType } : {}),
    ...(view.providerSymbol ? { providerSymbol: view.providerSymbol } : {}),
    ...(view.kind ? { kind: view.kind } : {}),
  };
}

/** Convert a `ResolutionOutcome` to a UI `SymbolResolution`. */
function outcomeToResolution(
  sourceTickerOrIsin: string,
  outcome: ReturnType<typeof resolveSymbol>,
): SymbolResolution {
  switch (outcome.status) {
    case 'resolved':
      return {
        status: 'resolved',
        mapping: toResolvedMapping(sourceTickerOrIsin, outcome.identity, outcome.fromSaved),
      };
    case 'ambiguous':
      return { status: 'ambiguous', candidateCount: outcome.results.length };
    case 'no-results':
      return { status: 'no-results' };
    case 'blocked':
      return { status: 'blocked', reason: outcome.reason };
  }
}

/** Convert a verified canonical identity into the wizard's resolved mapping. */
function toResolvedMapping(
  sourceTickerOrIsin: string,
  identity: CanonicalIdentity,
  fromSaved: boolean,
): ResolvedMapping {
  return {
    sourceTickerOrIsin,
    symbol: identity.symbol,
    ...(identity.exchangeMic ? { exchangeMic: identity.exchangeMic } : {}),
    ...(identity.providerId ? { providerId: identity.providerId } : {}),
    ...(identity.quoteCcy ? { quoteCcy: identity.quoteCcy } : {}),
    ...(identity.instrumentType ? { instrumentType: identity.instrumentType } : {}),
    ...(identity.providerSymbol ? { providerSymbol: identity.providerSymbol } : {}),
    ...(identity.kind ? { kind: identity.kind } : {}),
    fromSaved,
  };
}

/** Stepper indicator. */
function Stepper({ step }: { step: ImportState['step'] }): ReactElement {
  const steps: { key: ImportState['step']; label: string }[] = [
    { key: 'upload', label: 'Upload' },
    { key: 'mapping', label: 'Mapping' },
    { key: 'review', label: 'Review' },
    { key: 'reconcile', label: 'Reconcile' },
    { key: 'done', label: 'Done' },
  ];
  const activeIdx = steps.findIndex(
    (s) => s.key === step || (step === 'importing' && s.key === 'reconcile'),
  );

  return (
    <div className="flex items-center gap-1" data-testid="stepper">
      {steps.map((s, i) => {
        const done = i < activeIdx;
        const active = i === activeIdx;
        return (
          <div key={s.key} className="flex items-center gap-1">
            {i > 0 ? <span className="text-muted-foreground">→</span> : null}
            <span
              className={`text-sm px-2 py-0.5 rounded ${
                active
                  ? 'bg-primary text-primary-foreground font-medium'
                  : done
                    ? 'text-success'
                    : 'text-muted-foreground'
              }`}
              data-testid={`step-${s.key}`}
            >
              {done ? '✓ ' : ''}
              {s.label}
            </span>
          </div>
        );
      })}
    </div>
  );
}
