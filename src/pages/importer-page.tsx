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
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactElement,
} from 'react';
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
import { AlertCircle, Settings2 } from 'lucide-react';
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
  /** The Wealthfolio 3.12 addon context. */
  ctx: AddonContext | null;
  /** Route location supplied by the host on each render. */
  location: AddonRouteLocation;
}

export function ImporterPage({ ctx }: ImporterPageProps): ReactElement {
  const [state, dispatch] = useReducer(importReducer, undefined, initialImportState);
  // Per-security search state: concurrent searches never clear each other's
  // spinner, and a per-source token ignores stale out-of-order responses.
  const [searchingSources, setSearchingSources] = useState<Record<string, boolean>>({});
  const searchingSourcesRef = useRef<Record<string, boolean>>({});
  const searchTokensRef = useRef<Record<string, number>>({});
  const searchSequenceRef = useRef(0);
  const [searchErrors, setSearchErrors] = useState<Record<string, string>>({});
  // Raw search results per security (re-ranked when preferences change).
  const [rawResults, setRawResults] = useState<Record<string, RawSearch>>({});
  const [preferredExchanges, setPreferredExchanges] = useState<string[]>([
    ...DEFAULT_PREFERRED_EXCHANGES,
  ]);
  /** Persisted mappings for the selected account, keyed by source ISIN/ticker. */
  const [savedMappings, setSavedMappings] = useState<Record<string, CanonicalIdentity>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsFocusNonce, setSettingsFocusNonce] = useState(0);
  const [loadingMappings, setLoadingMappings] = useState(false);
  const [mappingsLoadError, setMappingsLoadError] = useState<string | null>(null);
  const [mappingReloadNonce, setMappingReloadNonce] = useState(0);
  const [acceptingSuggestedMappings, setAcceptingSuggestedMappings] = useState(false);
  const acceptingSuggestedMappingsRef = useRef(false);
  const acceptAllRunRef = useRef(0);
  const [rebuilding, setRebuilding] = useState(false);
  const [mappingError, setMappingError] = useState<string | null>(null);
  // Bumped whenever the destination account changes (or mapping is explicitly
  // re-reviewed), so completions from an older account cannot overwrite the
  // current account's saved mappings, errors, or resolutions.
  const accountGenerationRef = useRef(0);
  // Bumped on every manual/other mapping mutation. Bulk acceptance captures
  // this at start and aborts its stale snapshot/persistence if it changes.
  const mappingRevisionRef = useRef(0);
  const settingsToggleRef = useRef<HTMLButtonElement>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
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
    const generation = accountGenerationRef.current;
    let cancelled = false;
    const isCurrent = () => !cancelled && generation === accountGenerationRef.current;

    // Load what is already on the account: legacy fingerprints plus the
    // activities themselves, for the "already in Wealthfolio" preview.
    getActivities(ctx.api, accountId)
      .then((activities) => {
        if (!isCurrent()) return;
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
    setMappingsLoadError(null);
    getImportMapping(ctx.api, accountId, IMPORTER_ID)
      .then(async (mapping) => {
        if (!isCurrent()) return;
        const saved = readSavedMappings(mapping);
        setSavedMappings(Object.fromEntries(saved));
        setMappingsLoadError(null);
        setPreferredExchanges(readPreferredExchanges(mapping) ?? [...DEFAULT_PREFERRED_EXCHANGES]);
        const resolutions: Record<string, SymbolResolution> = {};
        for (const sym of state.instrumentSymbols) {
          if (!isCurrent()) return;
          const savedIdentity = saved.get(sym);
          if (savedIdentity) {
            try {
              const direct = await searchTicker(
                ctx.api,
                savedIdentity.providerSymbol ?? savedIdentity.symbol,
              );
              if (!isCurrent()) return;
              let outcome = resolveSymbol(sym, saved, direct);
              if (outcome.status !== 'resolved' || direct.length === 0) {
                // Not confirmed by its own listing: verify against the broad
                // search. Only when nothing at all is found (offline) is the
                // saved mapping trusted as-is.
                const broad = await broadSearch(ctx.api, searchInputFor(sym, contexts[sym]));
                if (!isCurrent()) return;
                outcome = resolveSymbol(sym, saved, [...direct, ...broad.results]);
              }
              resolutions[sym] = outcomeToResolution(sym, outcome);
            } catch {
              if (!isCurrent()) return;
              resolutions[sym] = { status: 'pending' };
            }
          } else {
            resolutions[sym] = { status: 'pending' };
          }
        }
        if (!isCurrent()) return;
        dispatch({ type: 'SYMBOL_RESOLUTIONS', resolutions });
      })
      .catch(() => {
        if (!isCurrent()) return;
        // Non-fatal: all symbols stay pending, and the settings panel says why
        // no remembered mappings are shown. Drop stale saved mappings so they
        // are not presented as current after a failed reload.
        setSavedMappings({});
        setMappingsLoadError(
          'Wealthfolio could not load the remembered mappings for this account.',
        );
      })
      .finally(() => {
        if (isCurrent()) setLoadingMappings(false);
      });

    return () => {
      cancelled = true;
    };
    // `contexts` derives from the same pipeline as `instrumentSymbols`.
  }, [ctx, state.accountId, state.instrumentSymbols, mappingReloadNonce]);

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
      previewRowOutcome(
        parsed?.rows ?? [],
        overrides,
        rowIndex,
        candidate,
        parsed?.structuralErrors,
      ),
    [parsed, overrides],
  );

  // Derived data.
  const reviewRows = useMemo(() => buildReviewRows(state), [state]);
  const sourceRows = useMemo(
    () => new Map((parsed?.rows ?? []).map((r) => [r.rowIndex, r])),
    [parsed],
  );
  const malformedLines = useMemo(
    () => new Map((parsed?.structuralErrors ?? []).map((e) => [e.row.rowIndex, e])),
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

  function cancelBulkAcceptance(): void {
    // Invalidate the current bulk run; its async continuation checks both the
    // run id and mutation revision before dispatching or persisting anything.
    acceptAllRunRef.current += 1;
    if (acceptingSuggestedMappingsRef.current) {
      acceptingSuggestedMappingsRef.current = false;
      setAcceptingSuggestedMappings(false);
    }
  }

  function bumpMappingRevision(): void {
    mappingRevisionRef.current += 1;
    cancelBulkAcceptance();
  }

  function cleanupForPageExit(): void {
    // Leaving mapping/review/done invalidates everything bound to the current
    // wizard session and clears page-level async state.
    accountGenerationRef.current += 1;
    bumpMappingRevision();
    clearAllSearchState();
    setLoadingMappings(false);
    setMappingsLoadError(null);
    setMappingError(null);
    setSavedMappings({});
    setPreferredExchanges([...DEFAULT_PREFERRED_EXCHANGES]);
  }

  function nextSearchToken(source: string): number {
    searchSequenceRef.current += 1;
    const token = searchSequenceRef.current;
    searchTokensRef.current = { ...searchTokensRef.current, [source]: token };
    return token;
  }

  function updateSourceSearching(source: string, value: boolean): void {
    const next = { ...searchingSourcesRef.current };
    if (value) next[source] = true;
    else delete next[source];
    searchingSourcesRef.current = next;
    setSearchingSources(next);
  }

  function clearSourceSearchState(source: string): void {
    // Invalidate any in-flight response for this source.
    nextSearchToken(source);
    if (searchingSourcesRef.current[source]) updateSourceSearching(source, false);
    setSearchErrors((prev) => {
      if (!(source in prev)) return prev;
      const next = { ...prev };
      delete next[source];
      return next;
    });
    setRawResults((prev) => {
      if (!(source in prev)) return prev;
      const next = { ...prev };
      delete next[source];
      return next;
    });
  }

  function clearAllSearchState(): void {
    searchingSourcesRef.current = {};
    searchTokensRef.current = {};
    setSearchingSources({});
    setSearchErrors({});
    setRawResults({});
  }

  /** Change the selected account and clear the previous account's state. */
  function handleSelectAccount(accountId: string): void {
    if (accountId !== state.accountId) {
      // Invalidate every async operation bound to the previous account.
      accountGenerationRef.current += 1;
      bumpMappingRevision();
      setSavedMappings({});
      setMappingsLoadError(null);
      setMappingError(null);
      setPreferredExchanges([...DEFAULT_PREFERRED_EXCHANGES]);
      clearAllSearchState();
      // Set synchronously so the panel never flashes an empty state before
      // the load effect starts.
      setLoadingMappings(true);
    }
    dispatch({ type: 'SELECT_ACCOUNT', accountId });
  }

  /** Re-run the mapping-document load for the selected account. */
  function handleRetryLoadMappings(): void {
    if (!state.accountId) return;
    setMappingsLoadError(null);
    setLoadingMappings(true);
    setMappingReloadNonce((nonce) => nonce + 1);
  }

  /** Re-verify remembered mappings after import (same account). */
  function handleReviewMappings(): void {
    if (!state.accountId) return;
    accountGenerationRef.current += 1;
    bumpMappingRevision();
    clearAllSearchState();
    setMappingError(null);
    setMappingsLoadError(null);
    setLoadingMappings(true);
    dispatch({ type: 'SELECT_ACCOUNT', accountId: state.accountId });
    setMappingReloadNonce((nonce) => nonce + 1);
    dispatch({ type: 'GOTO_STEP', step: 'mapping' });
  }

  /** Leave mapping for a fresh upload, invalidating all in-flight work. */
  function handleBackToUpload(): void {
    cleanupForPageExit();
    dispatch({ type: 'RESET_UPLOAD' });
  }

  /** Start completely over from the result screen. */
  function handleReset(): void {
    cleanupForPageExit();
    setSettingsOpen(false);
    dispatch({ type: 'RESET' });
  }

  /** Close the settings panel and return focus to its toggle. */
  function handleCloseSettings(): void {
    setSettingsOpen(false);
    settingsToggleRef.current?.focus();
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
    // Guard against a second request while this source is already searching
    // (including Enter during Change's in-flight broad search).
    if (searchingSourcesRef.current[sourceTickerOrIsin]) return;

    const generation = accountGenerationRef.current;
    const token = nextSearchToken(sourceTickerOrIsin);
    const isCurrent = () =>
      generation === accountGenerationRef.current &&
      searchTokensRef.current[sourceTickerOrIsin] === token;

    // Clear stale results/errors for this source at request start.
    updateSourceSearching(sourceTickerOrIsin, true);
    setSearchErrors((prev) => {
      if (!(sourceTickerOrIsin in prev)) return prev;
      const next = { ...prev };
      delete next[sourceTickerOrIsin];
      return next;
    });
    setRawResults((prev) => {
      if (!(sourceTickerOrIsin in prev)) return prev;
      const next = { ...prev };
      delete next[sourceTickerOrIsin];
      return next;
    });

    const custom = query?.trim();
    const search: Promise<RawSearch> = custom
      ? searchTicker(ctx.api, custom).then((results) => ({ results }))
      : broadSearch(ctx.api, searchInputFor(sourceTickerOrIsin, contexts[sourceTickerOrIsin]));
    search
      .then((raw) => {
        if (!isCurrent()) return;
        setRawResults((prev) => ({ ...prev, [sourceTickerOrIsin]: raw }));
        // A saved mapping outside the current statement is only being edited
        // from the settings panel; it does not own a wizard resolution.
        const current = stateRef.current;
        if (!current.instrumentSymbols.includes(sourceTickerOrIsin)) return;
        // A confirmed mapping stays until the reviewer picks another listing.
        if (current.symbolResolutions[sourceTickerOrIsin]?.status === 'resolved') return;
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
        if (!isCurrent()) return;
        setSearchErrors((prev) => ({
          ...prev,
          [sourceTickerOrIsin]: 'Search failed. Check your connection and try again.',
        }));
        const current = stateRef.current;
        if (!current.instrumentSymbols.includes(sourceTickerOrIsin)) return;
        if (current.symbolResolutions[sourceTickerOrIsin]?.status === 'resolved') return;
        dispatch({
          type: 'RESOLVE_SYMBOL',
          sourceTickerOrIsin,
          resolution: { status: 'blocked', reason: 'Search failed' },
        });
      })
      .finally(() => {
        if (!isCurrent()) return;
        updateSourceSearching(sourceTickerOrIsin, false);
      });
  }

  function persistMapping(sourceTickerOrIsin: string, identity: CanonicalIdentity): void {
    const accountId = state.accountId;
    if (!mappingPersistence || !accountId) return;
    const generation = accountGenerationRef.current;
    setMappingError(null);
    void mappingPersistence
      .update(
        accountId,
        (mapping) => withSavedMapping(mapping, sourceTickerOrIsin, identity),
        () => generation !== accountGenerationRef.current,
      )
      .then((updated) => {
        if (generation !== accountGenerationRef.current) return;
        setSavedMappings(savedMappingsRecord(updated));
      })
      .catch(() => {
        if (generation !== accountGenerationRef.current) return;
        setMappingError('Wealthfolio could not save this mapping. It applies only to this import.');
      });
  }

  function handleConfirmSymbol(sourceTickerOrIsin: string, resultIndex: number): void {
    const view = rankedResults[sourceTickerOrIsin]?.[resultIndex];
    if (!ctx || !view) return;
    // A manual choice cancels any in-flight bulk acceptance so its stale
    // snapshot/persistence cannot overwrite this decision.
    bumpMappingRevision();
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
    const accountId = state.accountId;
    if (!mappingPersistence || !accountId) return;
    const generation = accountGenerationRef.current;
    setMappingError(null);
    try {
      const updated = await mappingPersistence.update(
        accountId,
        (mapping) => withoutSavedMapping(mapping, sourceTickerOrIsin),
        () => generation !== accountGenerationRef.current,
      );
      if (generation !== accountGenerationRef.current) return;
      bumpMappingRevision();
      setSavedMappings(savedMappingsRecord(updated));
      dispatch({
        type: 'RESOLVE_SYMBOL',
        sourceTickerOrIsin,
        resolution: { status: 'pending' },
      });
      handleSearchSymbol(sourceTickerOrIsin);
    } catch {
      if (generation !== accountGenerationRef.current) return;
      setMappingError('Wealthfolio could not remove the remembered mapping. Try again.');
    }
  }

  /** Replace a remembered mapping from the settings panel (CSV or not). */
  async function handleChangeSavedMapping(
    sourceTickerOrIsin: string,
    resultIndex: number,
  ): Promise<boolean> {
    const accountId = state.accountId;
    const view = rankedResults[sourceTickerOrIsin]?.[resultIndex];
    if (!view || !mappingPersistence || !accountId) return false;
    const generation = accountGenerationRef.current;
    const identity = viewToIdentity(view);
    setMappingError(null);
    try {
      const updated = await mappingPersistence.update(
        accountId,
        (mapping) => withSavedMapping(mapping, sourceTickerOrIsin, identity),
        () => generation !== accountGenerationRef.current,
      );
      if (generation !== accountGenerationRef.current) return false;
      bumpMappingRevision();
      setSavedMappings(savedMappingsRecord(updated));
      if (stateRef.current.instrumentSymbols.includes(sourceTickerOrIsin)) {
        dispatch({
          type: 'RESOLVE_SYMBOL',
          sourceTickerOrIsin,
          resolution: {
            status: 'resolved',
            mapping: toResolvedMapping(sourceTickerOrIsin, identity, false),
          },
        });
      }
      return true;
    } catch {
      if (generation === accountGenerationRef.current) {
        setMappingError('Wealthfolio could not save this mapping. The previous mapping was kept.');
      }
      return false;
    }
  }

  /** Remove one remembered mapping from the settings panel. */
  async function handleRemoveSavedMapping(sourceTickerOrIsin: string): Promise<void> {
    const accountId = state.accountId;
    if (!mappingPersistence || !accountId) return;
    const generation = accountGenerationRef.current;
    setMappingError(null);
    try {
      const updated = await mappingPersistence.update(
        accountId,
        (mapping) => withoutSavedMapping(mapping, sourceTickerOrIsin),
        () => generation !== accountGenerationRef.current,
      );
      if (generation !== accountGenerationRef.current) return;
      bumpMappingRevision();
      setSavedMappings(savedMappingsRecord(updated));
      clearSourceSearchState(sourceTickerOrIsin);
      if (stateRef.current.instrumentSymbols.includes(sourceTickerOrIsin)) {
        dispatch({
          type: 'RESOLVE_SYMBOL',
          sourceTickerOrIsin,
          resolution: { status: 'pending' },
        });
      }
    } catch {
      if (generation !== accountGenerationRef.current) return;
      setMappingError('Wealthfolio could not remove the remembered mapping. Try again.');
    }
  }

  /**
   * Forget every mapping this add-on remembers for the selected account.
   * Other importers' mappings are kept. All securities return to pending.
   */
  async function handleForgetAllMappings(): Promise<void> {
    const accountId = state.accountId;
    if (!mappingPersistence || !accountId) return;
    const generation = accountGenerationRef.current;
    setMappingError(null);
    try {
      const verified = await mappingPersistence.updateAndRead(
        accountId,
        withoutAllSavedMappings,
        () => generation !== accountGenerationRef.current,
      );
      if (generation !== accountGenerationRef.current) return;
      if (countSavedMappings(verified) !== 0) {
        setMappingError('Wealthfolio did not clear the remembered mappings. Nothing was reset.');
        return;
      }
      bumpMappingRevision();
      setSavedMappings({});
      clearAllSearchState();
      const resolutions: Record<string, SymbolResolution> = {};
      for (const sym of state.instrumentSymbols) resolutions[sym] = { status: 'pending' };
      dispatch({ type: 'SYMBOL_RESOLUTIONS', resolutions });
    } catch {
      if (generation !== accountGenerationRef.current) return;
      setMappingError('Wealthfolio could not clear the remembered mappings. Nothing was reset.');
    }
  }

  /** Save the exchange preference for this account and re-rank results. */
  async function handleSavePreferredExchanges(exchanges: string[]): Promise<void> {
    const accountId = state.accountId;
    if (!mappingPersistence || !accountId) {
      if (!accountId) setMappingError('Select an account before saving preferred exchanges.');
      return;
    }
    const next = exchanges.length > 0 ? exchanges : [...DEFAULT_PREFERRED_EXCHANGES];
    const generation = accountGenerationRef.current;
    setMappingError(null);
    try {
      // Persist first: keep the input dirty/retryable if the save fails.
      const updated = await mappingPersistence.update(
        accountId,
        (mapping) => withPreferredExchanges(mapping, next),
        () => generation !== accountGenerationRef.current,
      );
      if (generation !== accountGenerationRef.current) return;
      setPreferredExchanges(readPreferredExchanges(updated) ?? next);
    } catch {
      if (generation !== accountGenerationRef.current) return;
      setMappingError(
        'Wealthfolio could not save the preferred exchanges. Nothing changed; try again.',
      );
    }
  }

  /**
   * Accept the suggested listing for every unresolved security: the same
   * instrument, in the currency the statement traded it in, and strictly
   * first on the exchange preference. Anything else stays for review, with
   * its ranked results shown. Existing confirmed mappings are never replaced.
   */
  async function handleAcceptAllSuggestedMappings(): Promise<void> {
    const accountId = state.accountId;
    if (!ctx || !accountId || acceptingSuggestedMappingsRef.current) return;
    const generation = accountGenerationRef.current;
    const revision = mappingRevisionRef.current;
    const runId = acceptAllRunRef.current + 1;
    acceptAllRunRef.current = runId;
    const isCurrent = () =>
      generation === accountGenerationRef.current &&
      mappingRevisionRef.current === revision &&
      acceptAllRunRef.current === runId;

    acceptingSuggestedMappingsRef.current = true;
    setAcceptingSuggestedMappings(true);
    // Stale per-row results must not remain selectable or visible while the
    // bulk acceptance replaces them.
    clearAllSearchState();

    try {
      const resolutions = { ...state.symbolResolutions };
      const newlyConfirmed: [string, CanonicalIdentity][] = [];
      const fetched: Record<string, RawSearch> = {};
      for (const sym of state.instrumentSymbols) {
        if (!isCurrent()) return;
        if (resolutions[sym]?.status === 'resolved') continue;
        try {
          const raw = await broadSearch(ctx.api, searchInputFor(sym, contexts[sym]));
          if (!isCurrent()) return;
          // A manual choice for this source while its search was pending wins.
          if (stateRef.current.symbolResolutions[sym]?.status === 'resolved') return;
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
          if (!isCurrent()) return;
          resolutions[sym] = { status: 'blocked', reason: 'Search failed' };
        }
      }

      if (!isCurrent()) return;
      // Do not persist a mapping for a source that was already resolved
      // manually before the bulk persistence runs.
      const persisting = newlyConfirmed.filter(
        ([source]) => stateRef.current.symbolResolutions[source]?.status !== 'resolved',
      );
      setRawResults((prev) => ({ ...prev, ...fetched }));
      dispatch({ type: 'SYMBOL_RESOLUTIONS', resolutions });

      if (mappingPersistence && persisting.length > 0) {
        try {
          const updated = await mappingPersistence.update(
            accountId,
            (mapping) => {
              if (!isCurrent()) return mapping;
              return persisting.reduce(
                (next, [sourceTickerOrIsin, identity]) =>
                  withSavedMapping(next, sourceTickerOrIsin, identity),
                mapping,
              );
            },
            () => !isCurrent(),
          );
          if (!isCurrent()) return;
          setSavedMappings(savedMappingsRecord(updated));
        } catch {
          if (!isCurrent()) return;
          setMappingError(
            'Wealthfolio could not save the suggested mappings. They apply only to this import.',
          );
        }
      }
    } finally {
      if (acceptAllRunRef.current === runId) {
        acceptingSuggestedMappingsRef.current = false;
        setAcceptingSuggestedMappings(false);
      }
    }
  }

  async function handleImport(): Promise<void> {
    if (!ctx || !state.accountId || !state.pipeline || !gate.enabled) return;
    const generation = accountGenerationRef.current;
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
      if (generation !== accountGenerationRef.current) return;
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
      if (generation !== accountGenerationRef.current) return;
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
          <h1 className="text-xl font-bold">DEGIRO Statement Importer</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Import DEGIRO account-statement CSV exports with symbol review and duplicate-safe
            writes.
          </p>
        </div>
        <Button
          ref={settingsToggleRef}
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
          onRetryLoadMappings={handleRetryLoadMappings}
          mappingError={mappingError}
          preferredExchanges={preferredExchanges}
          onSavePreferredExchanges={handleSavePreferredExchanges}
          onForgetAllMappings={handleForgetAllMappings}
          searchingSources={searchingSources}
          rankedResults={rankedResults}
          searchErrors={searchErrors}
          onSearchMapping={handleSearchSymbol}
          onChangeMapping={handleChangeSavedMapping}
          onRemoveMapping={handleRemoveSavedMapping}
          disabled={acceptingSuggestedMappings || state.importing}
          focusRequest={settingsFocusNonce}
          onClose={handleCloseSettings}
        />
      ) : null}

      {mappingError && !settingsOpen && state.step !== 'mapping' ? (
        <p
          className="text-sm text-destructive flex items-start gap-1.5"
          role="alert"
          data-testid="page-mapping-error"
        >
          <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
          {mappingError}
        </p>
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
          searchingSources={searchingSources}
          rankedResults={rankedResults}
          searchErrors={searchErrors}
          securityContexts={contexts}
          rememberedCount={rememberedCount}
          onOpenSettings={() => {
            setSettingsOpen(true);
            setSettingsFocusNonce((nonce) => nonce + 1);
          }}
          mappingError={settingsOpen ? null : mappingError}
          loadingMappings={loadingMappings}
          mappingsLoadError={mappingsLoadError}
          onRetryLoadMappings={handleRetryLoadMappings}
          acceptingSuggestedMappings={acceptingSuggestedMappings}
          onContinue={() => dispatch({ type: 'GOTO_STEP', step: 'review' })}
          onBack={handleBackToUpload}
        />
      ) : null}

      {state.step === 'review' ? (
        <ReviewStep
          rows={reviewRows}
          filters={state.filters}
          onFiltersChange={(f) => dispatch({ type: 'SET_FILTERS', filters: f })}
          sourceRows={sourceRows}
          malformedLines={malformedLines}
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
          onReset={handleReset}
          onReviewMappings={handleReviewMappings}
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
