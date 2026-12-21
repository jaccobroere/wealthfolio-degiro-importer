/**
 * Mapping & settings panel.
 *
 * Always-accessible management surface for the selected account: lists every
 * remembered symbol mapping this add-on owns, lets the reviewer search and
 * replace one mapping (including mappings for securities that are not in the
 * currently uploaded statement), remove one mapping, edit the exchange
 * preference, or forget all of this add-on's mappings.
 *
 * Presentational: every host API call and persistence operation is performed
 * by callbacks supplied by the page. No browser storage is used.
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Badge, Button } from '@wealthfolio/ui';
import { AlertCircle, ArrowRight, Loader2, Search, Settings2, Trash2, X } from 'lucide-react';

import type { CanonicalIdentity } from '../wealthfolio/symbol-mappings';
import { parseExchangeList } from '../mapping/listing-choice';
import { AccountSelect, type AccountOption } from './account-select';
import type { RankedResultView } from './mapping-step';

export interface MappingSettingsPanelProps {
  accounts: AccountOption[];
  accountId: string | null;
  onSelectAccount: (accountId: string) => void;
  /** Every saved canonical identity for the selected account, keyed by source. */
  savedMappings: Record<string, CanonicalIdentity>;
  loadingMappings: boolean;
  /** Failure loading the account's mapping document, if any. */
  loadError: string | null;
  /** Retry loading the selected account's mapping document. */
  onRetryLoadMappings: () => void;
  /** Failure saving a mapping/settings change, if any. */
  mappingError: string | null;
  preferredExchanges: string[];
  onSavePreferredExchanges: (exchanges: string[]) => Promise<void>;
  onForgetAllMappings: () => Promise<void>;
  /** Source keys currently being searched. */
  searchingSources: Record<string, boolean>;
  /** Ranked search results per source key. */
  rankedResults: Record<string, RankedResultView[]>;
  /** Search failures per source key. */
  searchErrors: Record<string, string>;
  /** Broad search when no query is given, else an exact search for the query. */
  onSearchMapping: (sourceTickerOrIsin: string, query?: string) => void;
  /** Replace a saved mapping with one ranked result and persist it. Returns
   * whether persistence succeeded. */
  onChangeMapping: (sourceTickerOrIsin: string, resultIndex: number) => Promise<boolean>;
  /** Remove one saved mapping and persist the change. */
  onRemoveMapping: (sourceTickerOrIsin: string) => Promise<void>;
  /** Disable edits while a bulk action or import is in progress. */
  disabled?: boolean;
  /** Bump to move focus back to the panel heading (e.g. "Manage" clicked again). */
  focusRequest?: number;
  onClose: () => void;
}

export function MappingSettingsPanel({
  accounts,
  accountId,
  onSelectAccount,
  savedMappings,
  loadingMappings,
  loadError,
  onRetryLoadMappings,
  mappingError,
  preferredExchanges,
  onSavePreferredExchanges,
  onForgetAllMappings,
  searchingSources,
  rankedResults,
  searchErrors,
  onSearchMapping,
  onChangeMapping,
  onRemoveMapping,
  disabled = false,
  focusRequest,
  onClose,
}: MappingSettingsPanelProps): ReactElement {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, [focusRequest]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const entries = Object.entries(savedMappings).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const rememberedCount = entries.length;
  const accountKey = accountId ?? 'no-account';
  const panelDisabled = disabled || loadingMappings;

  return (
    <section
      id="mappings-settings-panel"
      className="rounded-md border border-border p-4 space-y-4"
      aria-label="Mappings and settings"
      aria-busy={panelDisabled}
      data-testid="mappings-settings-panel"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="text-base font-semibold flex items-center gap-1.5 outline-none"
            data-testid="mappings-settings-heading"
          >
            <Settings2 className="h-4 w-4" />
            Mappings &amp; settings
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            View and edit remembered symbol mappings, the exchange preference, and reset options for
            the selected account.
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={onClose}
          aria-label="Close mappings and settings"
          data-testid="mappings-settings-close"
        >
          <X className="h-4 w-4" />
        </Button>
      </div>

      <AccountSelect
        accounts={accounts}
        accountId={accountId}
        onChange={onSelectAccount}
        label="Account for mappings & settings"
        disabled={disabled}
        triggerTestId="settings-account-select-trigger"
      />

      {loadError ? (
        <div className="space-y-1.5" data-testid="settings-load-error-block">
          <p
            className="text-sm text-destructive flex items-start gap-1.5"
            role="alert"
            data-testid="settings-load-error"
          >
            <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
            {loadError}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={onRetryLoadMappings}
            disabled={loadingMappings || disabled}
            data-testid="retry-load-mappings"
          >
            Retry
          </Button>
        </div>
      ) : null}

      {mappingError ? (
        <p
          className="text-sm text-destructive flex items-start gap-1.5"
          role="alert"
          data-testid="settings-save-error"
        >
          <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
          {mappingError}
        </p>
      ) : null}

      <div className="space-y-2" data-testid="saved-mappings-section">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium">Remembered mappings</h3>
          {rememberedCount > 0 ? (
            <Badge variant="secondary" data-testid="saved-mapping-count">
              {rememberedCount}
            </Badge>
          ) : null}
        </div>

        {!accountId ? (
          <p className="text-sm text-muted-foreground" data-testid="saved-mappings-no-account">
            Select an account to view its remembered mappings.
          </p>
        ) : null}

        {accountId && loadingMappings ? (
          <p
            className="text-sm text-muted-foreground flex items-center gap-1.5"
            role="status"
            aria-live="polite"
            data-testid="saved-mappings-loading"
          >
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading remembered mappings…
          </p>
        ) : null}

        {accountId && !loadingMappings && !loadError && entries.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="saved-mappings-empty">
            No remembered mappings for this account.
          </p>
        ) : null}

        {accountId && !loadingMappings && !loadError && entries.length > 0 ? (
          <div className="space-y-2" data-testid="saved-mappings-list">
            {entries.map(([source, identity]) => (
              <SavedMappingRow
                key={`${accountKey}:${source}`}
                source={source}
                identity={identity}
                searching={!!searchingSources[source]}
                searchError={searchErrors[source] ?? null}
                searchResults={rankedResults[source] ?? null}
                disabled={disabled}
                onSearch={(query) => onSearchMapping(source, query)}
                onChange={(resultIndex) => onChangeMapping(source, resultIndex)}
                onRemove={() => onRemoveMapping(source)}
              />
            ))}
          </div>
        ) : null}
      </div>

      <PreferredExchangesForm
        key={`${accountKey}:preferred-exchanges`}
        preferredExchanges={preferredExchanges}
        accountSelected={!!accountId}
        onSave={onSavePreferredExchanges}
        disabled={panelDisabled || !!loadError}
      />

      <ForgetAllMappings
        key={`${accountKey}:forget-all`}
        rememberedCount={rememberedCount}
        onForgetAll={onForgetAllMappings}
        disabled={panelDisabled}
      />
    </section>
  );
}

interface SavedMappingRowProps {
  source: string;
  identity: CanonicalIdentity;
  searching: boolean;
  searchError: string | null;
  searchResults: RankedResultView[] | null;
  disabled: boolean;
  onSearch: (query?: string) => void;
  onChange: (resultIndex: number) => Promise<boolean>;
  onRemove: () => Promise<void>;
}

function SavedMappingRow({
  source,
  identity,
  searching,
  searchError,
  searchResults,
  disabled,
  onSearch,
  onChange,
  onRemove,
}: SavedMappingRowProps): ReactElement {
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState('');
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [selectingIndex, setSelectingIndex] = useState<number | null>(null);
  const hasResults = !!searchResults && searchResults.length > 0;
  const busy = disabled || searching || removing || selectingIndex !== null;

  return (
    <div
      className="border border-border rounded-md p-2 space-y-2"
      data-testid={`saved-mapping-${source}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-muted-foreground">{source}</span>
            <ArrowRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
            <span className="font-medium">{identity.symbol}</span>
          </p>
          <div className="flex flex-wrap items-center gap-1.5 mt-1 text-xs text-muted-foreground">
            {identity.exchangeMic ? (
              <Badge variant="secondary">{identity.exchangeMic}</Badge>
            ) : null}
            {identity.quoteCcy ? <span>{identity.quoteCcy}</span> : null}
            {identity.instrumentType ? <span>{identity.instrumentType}</span> : null}
            {identity.providerSymbol ? (
              <span className="font-mono">{identity.providerSymbol}</span>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              setEditing(true);
              onSearch();
            }}
            aria-label={`Change mapping for ${source}`}
            data-testid={`change-saved-mapping-${source}`}
          >
            {searching ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Search className="h-4 w-4" />
            )}
            Change
          </Button>
          {confirmingRemove ? (
            <>
              <span className="text-xs text-muted-foreground">Remove?</span>
              <Button
                variant="destructive"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setRemoving(true);
                  void onRemove().finally(() => {
                    setRemoving(false);
                    setConfirmingRemove(false);
                  });
                }}
                aria-label={`Confirm removal of mapping for ${source}`}
                data-testid={`confirm-remove-saved-mapping-${source}`}
              >
                {removing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4" />
                )}
                Remove
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => setConfirmingRemove(false)}
                data-testid={`cancel-remove-saved-mapping-${source}`}
              >
                Cancel
              </Button>
            </>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setConfirmingRemove(true)}
              aria-label={`Remove mapping for ${source}`}
              data-testid={`remove-saved-mapping-${source}`}
            >
              <Trash2 className="h-4 w-4" />
              Remove
            </Button>
          )}
        </div>
      </div>

      {editing ? (
        <div className="space-y-2 border-t border-border pt-2">
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (busy) return;
              if (query.trim()) onSearch(query.trim());
            }}
          >
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              disabled={busy}
              placeholder="Search another ticker or name, e.g. GRID"
              className="flex-1 h-8 rounded-md border border-input bg-background px-2 text-sm disabled:opacity-50"
              aria-label={`Custom search for saved mapping ${source}`}
              data-testid={`saved-mapping-query-${source}`}
            />
            <Button
              type="submit"
              variant="ghost"
              size="sm"
              disabled={busy || !query.trim()}
              data-testid={`saved-mapping-custom-search-${source}`}
            >
              Search
            </Button>
          </form>

          {searching ? (
            <p
              className="text-xs text-muted-foreground flex items-center gap-1.5"
              role="status"
              aria-live="polite"
              data-testid={`saved-mapping-searching-${source}`}
            >
              <Loader2 className="h-3 w-3 animate-spin" />
              Searching listings…
            </p>
          ) : null}

          {selectingIndex !== null ? (
            <p
              className="text-xs text-muted-foreground flex items-center gap-1.5"
              role="status"
              aria-live="polite"
              data-testid={`saved-mapping-selecting-${source}`}
            >
              <Loader2 className="h-3 w-3 animate-spin" />
              Saving mapping…
            </p>
          ) : null}

          {!searching && searchError ? (
            <p
              className="text-xs text-destructive"
              role="alert"
              data-testid={`saved-mapping-search-error-${source}`}
            >
              {searchError}
            </p>
          ) : null}

          {!searchError && hasResults ? (
            <div className="space-y-1" data-testid={`saved-mapping-results-${source}`}>
              <p className="text-xs text-muted-foreground">
                {searchResults.length} listing(s), best match first — select the one you hold:
              </p>
              {searchResults.map((r, i) => {
                const isCurrent =
                  r.symbol === identity.symbol &&
                  (r.exchangeMic ?? '') === (identity.exchangeMic ?? '');
                return (
                  <button
                    key={`${r.providerSymbolLabel}-${r.exchangeMic ?? r.exchange}-${i}`}
                    type="button"
                    disabled={busy}
                    aria-busy={selectingIndex === i}
                    aria-current={isCurrent ? 'true' : undefined}
                    onClick={() => {
                      setSelectingIndex(i);
                      void onChange(i)
                        .then((saved) => {
                          setSelectingIndex(null);
                          if (saved) setEditing(false);
                        })
                        .catch(() => {
                          setSelectingIndex(null);
                        });
                    }}
                    className={`w-full text-left text-sm border rounded px-2 py-1 hover:bg-accent ${
                      isCurrent
                        ? 'border-primary ring-1 ring-primary'
                        : r.suggested
                          ? 'border-success'
                          : 'border-border'
                    } ${r.sameInstrument ? '' : 'opacity-80'}`}
                    data-testid={`saved-mapping-result-${source}-${i}`}
                  >
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      {selectingIndex === i ? (
                        <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                      ) : null}
                      <span className="font-mono font-medium">{r.providerSymbolLabel}</span>
                      <span className="text-muted-foreground">
                        {r.exchange}
                        {r.exchangeMic ? ` (${r.exchangeMic})` : ''}
                      </span>
                      {r.quoteCcy ? (
                        <span className={r.currencyMatch ? 'font-medium' : 'text-muted-foreground'}>
                          {r.quoteCcy}
                        </span>
                      ) : null}
                      {r.instrumentType ? <span>{r.instrumentType}</span> : null}
                      {isCurrent ? (
                        <Badge
                          variant="outline"
                          data-testid={`saved-mapping-current-${source}-${i}`}
                        >
                          Current mapping
                        </Badge>
                      ) : null}
                      {r.suggested ? <Badge variant="success">Suggested</Badge> : null}
                      {r.currencyMatch ? <Badge variant="secondary">Traded currency</Badge> : null}
                      {!r.sameInstrument ? (
                        <Badge variant="warning">Other instrument?</Badge>
                      ) : null}
                    </span>
                    {r.name ? (
                      <span className="block text-xs text-muted-foreground truncate">{r.name}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}

          {!searching && !searchError && searchResults && searchResults.length === 0 ? (
            <p
              className="text-xs text-destructive"
              data-testid={`saved-mapping-no-results-${source}`}
            >
              No results found. Try another ticker or the name above.
            </p>
          ) : null}

          <Button
            variant="ghost"
            size="sm"
            onClick={() => setEditing(false)}
            disabled={selectingIndex !== null}
            data-testid={`cancel-saved-mapping-${source}`}
          >
            Close search
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function PreferredExchangesForm({
  preferredExchanges,
  accountSelected,
  onSave,
  disabled,
}: {
  preferredExchanges: string[];
  accountSelected: boolean;
  onSave: (exchanges: string[]) => Promise<void>;
  disabled: boolean;
}): ReactElement {
  const [text, setText] = useState(preferredExchanges.join(', '));
  const [saving, setSaving] = useState(false);
  useEffect(() => setText(preferredExchanges.join(', ')), [preferredExchanges]);
  const dirty = parseExchangeList(text).join(',') !== preferredExchanges.join(',');
  const formDisabled = !accountSelected || disabled || saving;

  return (
    <form
      className="space-y-1 border-t border-border pt-3"
      aria-disabled={formDisabled}
      onSubmit={(e) => {
        e.preventDefault();
        if (formDisabled) return;
        setSaving(true);
        void onSave(parseExchangeList(text)).finally(() => setSaving(false));
      }}
    >
      <label className="text-sm font-medium" htmlFor="preferred-exchanges">
        Preferred exchanges
      </label>
      {!accountSelected ? (
        <p className="text-sm text-muted-foreground" data-testid="preferred-exchanges-no-account">
          Select an account first to view and edit its preferred exchanges.
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <input
          id="preferred-exchanges"
          type="text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={formDisabled}
          className="flex-1 h-8 rounded-md border border-input bg-background px-2 text-sm font-mono disabled:opacity-50"
          data-testid="preferred-exchanges"
        />
        <Button
          type="submit"
          variant="outline"
          size="sm"
          disabled={!accountSelected || !dirty || disabled || saving}
          data-testid="save-preferred-exchanges"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          Save
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Exchange codes (MIC) in order of preference, e.g. XAMS (Amsterdam), XETR (Xetra), XPAR
        (Paris), XMIL (Milan), XLON (London). Listings in the currency you traded in always come
        first. Saved for this account.
      </p>
    </form>
  );
}

function ForgetAllMappings({
  rememberedCount,
  onForgetAll,
  disabled,
}: {
  rememberedCount: number;
  onForgetAll: () => Promise<void>;
  disabled: boolean;
}): ReactElement {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
      <p className="text-xs text-muted-foreground flex-1">
        {rememberedCount > 0
          ? `${rememberedCount} remembered mapping(s) for this account are applied automatically.`
          : 'Only mappings saved by this importer are removed; other importers are kept.'}
      </p>
      {confirming ? (
        <>
          <span className="text-xs">Forget all {rememberedCount} for this account?</span>
          <Button
            variant="destructive"
            size="sm"
            disabled={busy || disabled}
            onClick={() => {
              setBusy(true);
              void onForgetAll()
                .catch(() => {
                  // Nothing changed; the button can be used again.
                })
                .finally(() => {
                  setBusy(false);
                  setConfirming(false);
                });
            }}
            data-testid="confirm-forget-all-mappings"
          >
            Forget all
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setConfirming(false)}
            disabled={busy}
            data-testid="cancel-forget-all-mappings"
          >
            Cancel
          </Button>
        </>
      ) : (
        <Button
          variant="outline"
          size="sm"
          disabled={rememberedCount === 0 || disabled || busy}
          onClick={() => setConfirming(true)}
          data-testid="forget-all-mappings"
        >
          Forget remembered mappings
        </Button>
      )}
    </div>
  );
}
