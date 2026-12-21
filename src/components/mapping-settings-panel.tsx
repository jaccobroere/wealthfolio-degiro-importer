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
import { useEffect, useState, type ReactElement } from 'react';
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
  /** Failure saving a mapping/settings change, if any. */
  mappingError: string | null;
  preferredExchanges: string[];
  onSavePreferredExchanges: (exchanges: string[]) => Promise<void>;
  onForgetAllMappings: () => Promise<void>;
  /** Source key currently being searched, if any. */
  searchingFor: string | null;
  /** Ranked search results per source key. */
  rankedResults: Record<string, RankedResultView[]>;
  /** Broad search when no query is given, else an exact search for the query. */
  onSearchMapping: (sourceTickerOrIsin: string, query?: string) => void;
  /** Replace a saved mapping with one ranked result and persist it. */
  onChangeMapping: (sourceTickerOrIsin: string, resultIndex: number) => Promise<void>;
  /** Remove one saved mapping and persist the change. */
  onRemoveMapping: (sourceTickerOrIsin: string) => Promise<void>;
  onClose: () => void;
}

export function MappingSettingsPanel({
  accounts,
  accountId,
  onSelectAccount,
  savedMappings,
  loadingMappings,
  loadError,
  mappingError,
  preferredExchanges,
  onSavePreferredExchanges,
  onForgetAllMappings,
  searchingFor,
  rankedResults,
  onSearchMapping,
  onChangeMapping,
  onRemoveMapping,
  onClose,
}: MappingSettingsPanelProps): ReactElement {
  const entries = Object.entries(savedMappings).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const rememberedCount = entries.length;

  return (
    <section
      id="mappings-settings-panel"
      className="rounded-md border border-border p-4 space-y-4"
      aria-label="Mappings and settings"
      data-testid="mappings-settings-panel"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold flex items-center gap-1.5">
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
        triggerTestId="settings-account-select-trigger"
      />

      {loadError ? (
        <p
          className="text-sm text-destructive flex items-start gap-1.5"
          data-testid="settings-load-error"
        >
          <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
          {loadError}
        </p>
      ) : null}

      {mappingError ? (
        <p
          className="text-sm text-destructive flex items-start gap-1.5"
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
            data-testid="saved-mappings-loading"
          >
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading remembered mappings…
          </p>
        ) : null}

        {accountId && !loadingMappings && entries.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="saved-mappings-empty">
            No remembered mappings for this account.
          </p>
        ) : null}

        {accountId && entries.length > 0 ? (
          <div className="space-y-2" data-testid="saved-mappings-list">
            {entries.map(([source, identity]) => (
              <SavedMappingRow
                key={source}
                source={source}
                identity={identity}
                searching={searchingFor === source}
                searchResults={rankedResults[source] ?? null}
                onSearch={(query) => onSearchMapping(source, query)}
                onChange={(resultIndex) => onChangeMapping(source, resultIndex)}
                onRemove={() => onRemoveMapping(source)}
              />
            ))}
          </div>
        ) : null}
      </div>

      <PreferredExchangesForm
        preferredExchanges={preferredExchanges}
        onSave={onSavePreferredExchanges}
        disabled={loadingMappings}
      />

      <ForgetAllMappings
        rememberedCount={rememberedCount}
        onForgetAll={onForgetAllMappings}
        disabled={loadingMappings}
      />
    </section>
  );
}

interface SavedMappingRowProps {
  source: string;
  identity: CanonicalIdentity;
  searching: boolean;
  searchResults: RankedResultView[] | null;
  onSearch: (query?: string) => void;
  onChange: (resultIndex: number) => Promise<void>;
  onRemove: () => Promise<void>;
}

function SavedMappingRow({
  source,
  identity,
  searching,
  searchResults,
  onSearch,
  onChange,
  onRemove,
}: SavedMappingRowProps): ReactElement {
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState('');
  const [removing, setRemoving] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const hasResults = !!searchResults && searchResults.length > 0;
  const busy = searching || removing || selecting;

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
        <div className="flex items-center gap-1">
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
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => {
              setRemoving(true);
              void onRemove().finally(() => setRemoving(false));
            }}
            aria-label={`Remove mapping for ${source}`}
            data-testid={`remove-saved-mapping-${source}`}
          >
            {removing ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Trash2 className="h-4 w-4" />
            )}
            Remove
          </Button>
        </div>
      </div>

      {editing ? (
        <div className="space-y-2 border-t border-border pt-2">
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (query.trim()) onSearch(query.trim());
            }}
          >
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search another ticker or name, e.g. GRID"
              className="flex-1 h-8 rounded-md border border-input bg-background px-2 text-sm"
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
            <p className="text-xs text-muted-foreground flex items-center gap-1.5">
              <Loader2 className="h-3 w-3 animate-spin" />
              Searching listings…
            </p>
          ) : null}

          {hasResults ? (
            <div className="space-y-1" data-testid={`saved-mapping-results-${source}`}>
              <p className="text-xs text-muted-foreground">
                {searchResults.length} listing(s), best match first — select the one you hold:
              </p>
              {searchResults.map((r, i) => (
                <button
                  key={`${r.providerSymbolLabel}-${r.exchangeMic ?? r.exchange}-${i}`}
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setSelecting(true);
                    void onChange(i).finally(() => {
                      setSelecting(false);
                      setEditing(false);
                    });
                  }}
                  className={`w-full text-left text-sm border rounded px-2 py-1 hover:bg-accent ${
                    r.suggested ? 'border-success' : 'border-border'
                  } ${r.sameInstrument ? '' : 'opacity-70'}`}
                  data-testid={`saved-mapping-result-${source}-${i}`}
                >
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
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
                    {r.suggested ? <Badge variant="success">Suggested</Badge> : null}
                    {r.currencyMatch ? <Badge variant="secondary">Traded currency</Badge> : null}
                  </span>
                  {r.name ? (
                    <span className="block text-xs text-muted-foreground truncate">{r.name}</span>
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}

          {!searching && searchResults && searchResults.length === 0 ? (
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
  onSave,
  disabled,
}: {
  preferredExchanges: string[];
  onSave: (exchanges: string[]) => Promise<void>;
  disabled: boolean;
}): ReactElement {
  const [text, setText] = useState(preferredExchanges.join(', '));
  const [saving, setSaving] = useState(false);
  useEffect(() => setText(preferredExchanges.join(', ')), [preferredExchanges]);
  const dirty = parseExchangeList(text).join(',') !== preferredExchanges.join(',');

  return (
    <form
      className="space-y-1 border-t border-border pt-3"
      onSubmit={(e) => {
        e.preventDefault();
        setSaving(true);
        void onSave(parseExchangeList(text)).finally(() => setSaving(false));
      }}
    >
      <label className="text-sm font-medium" htmlFor="preferred-exchanges">
        Preferred exchanges
      </label>
      <div className="flex items-center gap-2">
        <input
          id="preferred-exchanges"
          type="text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          className="flex-1 h-8 rounded-md border border-input bg-background px-2 text-sm font-mono"
          data-testid="preferred-exchanges"
        />
        <Button
          type="submit"
          variant="outline"
          size="sm"
          disabled={!dirty || disabled || saving}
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
          <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
            Cancel
          </Button>
        </>
      ) : (
        <Button
          variant="outline"
          size="sm"
          disabled={rememberedCount === 0 || disabled}
          onClick={() => setConfirming(true)}
          data-testid="forget-all-mappings"
        >
          Forget remembered mappings
        </Button>
      )}
    </div>
  );
}
