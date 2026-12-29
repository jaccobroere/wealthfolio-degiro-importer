/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Account, ImportMappingData, SymbolSearchResult } from '@wealthfolio/addon-sdk';

import { ImporterPage } from '../../src/pages/importer-page';
import { createFakeHost, type FakeHost } from '../wealthfolio/fake-host';
import {
  DEFAULT_SEARCH_RESULTS,
  EXAMPLE_CSV,
  cleanupUi,
  createAddonContext,
  installFileReaderMock,
  installPointerCaptureMock,
  renderPageToReconcile,
} from './helpers';

const LOCATION = {
  pathname: '/addons/degiro-statement-importer',
  search: '',
  hash: '',
  params: {},
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function searchResult(input: {
  symbol: string;
  exchangeName: string;
  exchangeMic: string;
  currency?: string;
  longName?: string;
  quoteType?: string;
  providerId?: string;
}): SymbolSearchResult {
  const longName = input.longName ?? `${input.symbol} synthetic fund`;
  return {
    currency: input.currency ?? 'EUR',
    longName,
    shortName: longName,
    symbol: input.symbol,
    canonicalSymbol: input.symbol,
    exchange: input.exchangeName,
    exchangeName: input.exchangeName,
    exchangeMic: input.exchangeMic,
    canonicalExchangeMic: input.exchangeMic,
    providerId: input.providerId ?? 'YAHOO',
    providerSymbol: input.symbol,
    quoteType: input.quoteType ?? 'ETF',
  } as unknown as SymbolSearchResult;
}

function makeAccount(id: string, name: string): Account {
  return {
    id,
    name,
    accountType: 'SECURITIES',
    balance: 0,
    currency: 'EUR',
    isDefault: id === 'acct-1',
    isActive: true,
    isArchived: false,
    trackingMode: 'TRANSACTIONS',
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as Account;
}

function emptyMapping(
  accountId: string,
  overrides: Partial<ImportMappingData> = {},
): ImportMappingData {
  return {
    accountId,
    fieldMappings: {},
    activityMappings: {},
    symbolMappings: {},
    accountMappings: {},
    ...overrides,
  };
}

function saved(identity: Record<string, unknown>): string {
  return JSON.stringify(identity);
}

let restorers: Array<() => void> = [];

function renderPage(host: FakeHost) {
  installPointerCaptureMock();
  const reader = installFileReaderMock(EXAMPLE_CSV);
  restorers.push(reader.restore);
  const user = userEvent.setup();
  render(<ImporterPage ctx={createAddonContext(host.api)} location={LOCATION} />);
  return { user };
}

async function openPanelAndSelect(
  user: ReturnType<typeof userEvent.setup>,
  optionName: RegExp = /DEGIRO.*EUR/i,
) {
  await user.click(await screen.findByTestId('mappings-settings-toggle'));
  expect(await screen.findByTestId('mappings-settings-panel')).toBeTruthy();
  await user.click(await screen.findByTestId('settings-account-select-trigger'));
  await user.click(await screen.findByRole('option', { name: optionName }));
}

async function uploadAndSelectAccount(
  user: ReturnType<typeof userEvent.setup>,
  optionName: RegExp = /DEGIRO.*EUR/i,
) {
  await user.upload(
    await screen.findByTestId('file-input'),
    new File([EXAMPLE_CSV], 'synthetic.csv', { type: 'text/csv' }),
  );
  await user.click(await screen.findByTestId('account-select-trigger'));
  await user.click(await screen.findByRole('option', { name: optionName }));
}

describe('mappings & settings hardening', () => {
  afterEach(() => {
    for (const restore of restorers) restore();
    restorers = [];
    cleanupUi();
  });

  it('disables preferred exchanges until an account is selected and keeps a failed save retryable', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      saveImportMappingError: new Error('disk full'),
      saveImportMappingErrorCount: 1,
    });
    const { user } = renderPage(host);

    await user.click(await screen.findByTestId('mappings-settings-toggle'));
    expect(screen.getByTestId('preferred-exchanges-no-account').textContent).toMatch(
      /Select an account first/i,
    );
    expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('save-preferred-exchanges') as HTMLButtonElement).disabled).toBe(
      true,
    );

    await user.click(screen.getByTestId('settings-account-select-trigger'));
    await user.click(await screen.findByRole('option', { name: /DEGIRO.*EUR/i }));
    await waitFor(() =>
      expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).disabled).toBe(false),
    );
    await waitFor(() => expect(screen.queryByTestId('saved-mappings-loading')).toBeNull());
    const input = screen.getByTestId('preferred-exchanges') as HTMLInputElement;

    await user.clear(input);
    await user.type(input, 'XETR, XAMS');
    await user.click(screen.getByTestId('save-preferred-exchanges'));

    const error = await screen.findByTestId('settings-save-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('could not save the preferred exchanges');
    expect(input.value).toBe('XETR, XAMS');
    expect((screen.getByTestId('save-preferred-exchanges') as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(host.savedMappingFor('acct-1')).toBeUndefined();
    expect(host.saveImportMappingCalls).toHaveLength(1);

    await user.click(screen.getByTestId('save-preferred-exchanges'));
    await waitFor(() => {
      expect(
        host.savedMappingFor('acct-1')?.fieldMappings?.['degiro-importer::preferredExchanges'],
      ).toEqual(['XETR', 'XAMS']);
    });
    await waitFor(() => expect(screen.queryByTestId('settings-save-error')).toBeNull());
    expect(input.value).toBe('XETR, XAMS');
    expect((screen.getByTestId('save-preferred-exchanges') as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(host.saveImportMappingCalls).toHaveLength(2);
  });

  it('tracks overlapping searches per source and keeps earlier results when another finishes first', async () => {
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    const resultA = searchResult({
      symbol: 'AAA',
      exchangeName: 'Euronext Amsterdam',
      exchangeMic: 'XAMS',
      longName: 'Fund A',
    });
    const resultB = searchResult({
      symbol: 'BBB',
      exchangeName: 'Xetra',
      exchangeMic: 'XETR',
      longName: 'Fund B',
    });
    const host = createFakeHost({
      searchResults: {
        IE00AAAA0001: [resultA],
        IE00BBBB0002: [resultB],
      },
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          symbolMappings: {
            'degiro-importer::IE00AAAA0001': saved({ symbol: 'AAA', exchangeMic: 'XAMS' }),
            'degiro-importer::IE00BBBB0002': saved({ symbol: 'BBB', exchangeMic: 'XETR' }),
          },
        }),
      },
      searchTicker: async (query, _call, fallback) => {
        if (query === 'IE00AAAA0001') await gateA.promise;
        if (query === 'IE00BBBB0002') await gateB.promise;
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await openPanelAndSelect(user);
    await screen.findByTestId('saved-mapping-IE00AAAA0001');
    await screen.findByTestId('saved-mapping-IE00BBBB0002');

    await user.click(screen.getByTestId('change-saved-mapping-IE00AAAA0001'));
    await user.click(screen.getByTestId('change-saved-mapping-IE00BBBB0002'));
    expect(await screen.findByTestId('saved-mapping-searching-IE00AAAA0001')).toBeTruthy();
    expect(screen.getByTestId('saved-mapping-searching-IE00BBBB0002')).toBeTruthy();

    // Finish B first; A must keep its spinner and later still receive its result.
    gateB.resolve();
    await waitFor(() =>
      expect(screen.queryByTestId('saved-mapping-searching-IE00BBBB0002')).toBeNull(),
    );
    await screen.findByTestId('saved-mapping-results-IE00BBBB0002');
    expect(screen.getByTestId('saved-mapping-searching-IE00AAAA0001')).toBeTruthy();
    expect(screen.queryByTestId('saved-mapping-results-IE00AAAA0001')).toBeNull();

    gateA.resolve();
    await waitFor(() =>
      expect(screen.queryByTestId('saved-mapping-searching-IE00AAAA0001')).toBeNull(),
    );
    const resultsA = await screen.findByTestId('saved-mapping-results-IE00AAAA0001');
    expect(resultsA.textContent).toContain('AAA');
    expect(screen.getByTestId('saved-mapping-results-IE00BBBB0002').textContent).toContain('BBB');
  });

  it('does not reuse an old anchor name for a custom search', async () => {
    const oldResult = searchResult({
      symbol: 'OLDX',
      exchangeName: 'Stuttgart',
      exchangeMic: 'XSTU',
      longName: 'Old Anchor Fund',
    });
    const gridResult = searchResult({
      symbol: 'GRID',
      exchangeName: 'Xetra',
      exchangeMic: 'XETR',
      longName: 'Synthetic Grid Infrastructure UCITS ETF',
    });
    const host = createFakeHost({
      searchResults: { IE000J80JTL1: [oldResult], GRID: [gridResult] },
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          symbolMappings: {
            'degiro-importer::IE000J80JTL1': saved({
              symbol: 'IE000J80JTL1',
              exchangeMic: 'XSTU',
            }),
          },
        }),
      },
    });
    const { user } = renderPage(host);

    await openPanelAndSelect(user);
    await screen.findByTestId('saved-mapping-IE000J80JTL1');
    await user.click(screen.getByTestId('change-saved-mapping-IE000J80JTL1'));
    const oldButton = await screen.findByTestId('saved-mapping-result-IE000J80JTL1-0');
    expect(within(oldButton).queryByText('Other instrument?')).toBeNull();

    await waitFor(() =>
      expect(screen.queryByTestId('saved-mapping-searching-IE000J80JTL1')).toBeNull(),
    );
    await user.type(screen.getByTestId('saved-mapping-query-IE000J80JTL1'), 'GRID');
    await user.click(screen.getByTestId('saved-mapping-custom-search-IE000J80JTL1'));

    const gridButton = await screen.findByTestId('saved-mapping-result-IE000J80JTL1-0');
    expect(gridButton.textContent).toContain('GRID');
    expect(within(gridButton).queryByText('Other instrument?')).toBeNull();
  });

  it('guards a custom submission while the broad search for that source is in flight', async () => {
    const gate = deferred<void>();
    let holdBroadSearch = false;
    const result = searchResult({
      symbol: 'AAA',
      exchangeName: 'Euronext Amsterdam',
      exchangeMic: 'XAMS',
      longName: 'Fund A',
    });
    const host = createFakeHost({
      searchResults: { IE00AAAA0001: [result] },
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          symbolMappings: {
            'degiro-importer::IE00AAAA0001': saved({ symbol: 'AAA', exchangeMic: 'XAMS' }),
          },
        }),
      },
      searchTicker: async (query, _call, fallback) => {
        if (holdBroadSearch && query === 'IE00AAAA0001') {
          holdBroadSearch = false;
          await gate.promise;
        }
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await openPanelAndSelect(user);
    await screen.findByTestId('saved-mapping-IE00AAAA0001');
    await user.click(screen.getByTestId('change-saved-mapping-IE00AAAA0001'));
    await screen.findByTestId('saved-mapping-result-IE00AAAA0001-0');
    await waitFor(() =>
      expect(screen.queryByTestId('saved-mapping-searching-IE00AAAA0001')).toBeNull(),
    );

    const query = screen.getByTestId('saved-mapping-query-IE00AAAA0001') as HTMLInputElement;
    await user.type(query, 'GRID');
    holdBroadSearch = true;
    await user.click(screen.getByTestId('change-saved-mapping-IE00AAAA0001'));

    await screen.findByTestId('saved-mapping-searching-IE00AAAA0001');
    expect(query.disabled).toBe(true);
    expect(
      (screen.getByTestId('saved-mapping-custom-search-IE00AAAA0001') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    const callsBeforeSubmit = host.searchTickerCalls.length;
    fireEvent.submit(query.closest('form')!);
    await Promise.resolve();
    expect(host.searchTickerCalls).toHaveLength(callsBeforeSubmit);
    expect(host.searchTickerCalls).not.toContain('GRID');

    gate.resolve();
    await waitFor(() =>
      expect(screen.queryByTestId('saved-mapping-searching-IE00AAAA0001')).toBeNull(),
    );
  });

  it('surfaces a custom search rejection in the panel instead of no-results', async () => {
    const host = createFakeHost({
      searchResults: {},
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          symbolMappings: {
            'degiro-importer::IE00AAAA0001': saved({ symbol: 'AAA', exchangeMic: 'XAMS' }),
          },
        }),
      },
      searchTicker: async (query, _call, fallback) => {
        if (query === 'BROKEN') throw new Error('offline');
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await openPanelAndSelect(user);
    await screen.findByTestId('saved-mapping-IE00AAAA0001');
    await user.click(screen.getByTestId('change-saved-mapping-IE00AAAA0001'));
    await waitFor(() =>
      expect(screen.queryByTestId('saved-mapping-searching-IE00AAAA0001')).toBeNull(),
    );
    await user.type(screen.getByTestId('saved-mapping-query-IE00AAAA0001'), 'BROKEN');
    await user.click(screen.getByTestId('saved-mapping-custom-search-IE00AAAA0001'));

    const error = await screen.findByTestId('saved-mapping-search-error-IE00AAAA0001');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toMatch(/Search failed/i);
    expect(screen.queryByTestId('saved-mapping-no-results-IE00AAAA0001')).toBeNull();
  });

  it('surfaces a custom search rejection in the mapping step', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      searchTicker: async (query, _call, fallback) => {
        if (query === 'BROKEN') throw new Error('offline');
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await uploadAndSelectAccount(user);
    await waitFor(() => expect(screen.queryByTestId('mapping-settings-loading')).toBeNull());
    await user.click(screen.getByTestId('search-btn-IE00B3RBWM25'));
    await screen.findByTestId('search-result-IE00B3RBWM25-0');
    await waitFor(() => expect(screen.queryByTestId('searching-IE00B3RBWM25')).toBeNull());
    await user.type(screen.getByTestId('custom-query-IE00B3RBWM25'), 'BROKEN');
    await user.click(screen.getByTestId('custom-search-IE00B3RBWM25'));

    const error = await screen.findByTestId('search-error-IE00B3RBWM25');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toMatch(/Search failed/i);
    expect(screen.queryByTestId('no-results-IE00B3RBWM25')).toBeNull();
  });

  it('shows a load error instead of an empty state, then retries the load', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      getImportMappingError: new Error('host unavailable'),
      getImportMappingErrorCount: 1,
      importMapping: emptyMapping('acct-1', {
        symbolMappings: {
          'degiro-importer::IE00AAAA0001': saved({ symbol: 'AAA', exchangeMic: 'XAMS' }),
        },
      }),
    });
    const { user } = renderPage(host);

    await openPanelAndSelect(user);
    const error = await screen.findByTestId('settings-load-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('could not load the remembered mappings');
    expect(screen.queryByTestId('saved-mappings-empty')).toBeNull();
    expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('save-preferred-exchanges') as HTMLButtonElement).disabled).toBe(
      true,
    );

    await user.click(screen.getByTestId('retry-load-mappings'));
    await screen.findByTestId('saved-mapping-IE00AAAA0001');
    expect(screen.queryByTestId('settings-load-error')).toBeNull();
    expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).disabled).toBe(false);
    expect(host.getImportMappingCalls).toHaveLength(2);
  });

  it('clears stale mappings when switching to an account whose load fails, and retries', async () => {
    let failAcct2 = true;
    const host = createFakeHost({
      accounts: [makeAccount('acct-1', 'DEGIRO'), makeAccount('acct-2', 'Other Broker')],
      searchResults: DEFAULT_SEARCH_RESULTS,
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          symbolMappings: {
            'degiro-importer::IE00AAAA0001': saved({ symbol: 'AAA', exchangeMic: 'XAMS' }),
          },
        }),
        'acct-2': emptyMapping('acct-2', {
          symbolMappings: {
            'degiro-importer::IE00BBBB0002': saved({ symbol: 'BBB', exchangeMic: 'XETR' }),
          },
        }),
      },
      getImportMapping: async (accountId, _context, _call, fallback) => {
        if (accountId === 'acct-2' && failAcct2) {
          failAcct2 = false;
          throw new Error('boom');
        }
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await openPanelAndSelect(user);
    await screen.findByTestId('saved-mapping-IE00AAAA0001');
    await user.click(screen.getByTestId('settings-account-select-trigger'));
    await user.click(await screen.findByRole('option', { name: /Other Broker.*EUR/i }));

    const error = await screen.findByTestId('settings-load-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(screen.queryByTestId('saved-mapping-IE00AAAA0001')).toBeNull();
    expect(screen.queryByTestId('saved-mappings-empty')).toBeNull();

    await user.click(screen.getByTestId('retry-load-mappings'));
    await screen.findByTestId('saved-mapping-IE00BBBB0002');
    expect(screen.queryByTestId('saved-mapping-IE00AAAA0001')).toBeNull();
    expect(screen.queryByTestId('settings-load-error')).toBeNull();
  });

  it('surfaces a mapping load error in the mapping-step summary with retry', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      getImportMappingError: new Error('host unavailable'),
      getImportMappingErrorCount: 1,
    });
    const { user } = renderPage(host);

    await uploadAndSelectAccount(user);
    const error = await screen.findByTestId('mapping-load-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('could not load the remembered mappings');
    expect(screen.queryByText('No remembered mappings for this account yet.')).toBeNull();

    await user.click(screen.getByTestId('retry-load-mappings-summary'));
    await waitFor(() =>
      expect(screen.getByTestId('mapping-settings-summary').textContent).toContain(
        'No remembered mappings for this account yet.',
      ),
    );
    expect(screen.queryByTestId('mapping-load-error')).toBeNull();
    expect(host.getImportMappingCalls).toHaveLength(2);
  });

  it('shows loading synchronously after selecting an account without an empty-state flash', async () => {
    const gate = deferred<void>();
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      getImportMapping: async (_accountId, _context, _call, fallback) => {
        await gate.promise;
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await user.click(await screen.findByTestId('mappings-settings-toggle'));
    await user.click(await screen.findByTestId('settings-account-select-trigger'));
    await user.click(await screen.findByRole('option', { name: /DEGIRO.*EUR/i }));

    const loading = screen.getByTestId('saved-mappings-loading');
    expect(loading.getAttribute('role')).toBe('status');
    expect(screen.queryByTestId('saved-mappings-empty')).toBeNull();

    gate.resolve();
    await screen.findByTestId('saved-mappings-empty');
    expect(screen.queryByTestId('saved-mappings-loading')).toBeNull();
  });

  it('resets panel row/confirmation state and clears search results on account switch', async () => {
    const resultA = searchResult({
      symbol: 'AAA',
      exchangeName: 'Euronext Amsterdam',
      exchangeMic: 'XAMS',
      longName: 'Fund A',
    });
    const host = createFakeHost({
      accounts: [makeAccount('acct-1', 'DEGIRO'), makeAccount('acct-2', 'Other Broker')],
      searchResults: { IE00AAAA0001: [resultA] },
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          fieldMappings: { 'degiro-importer::preferredExchanges': ['XAMS'] },
          symbolMappings: {
            'degiro-importer::IE00AAAA0001': saved({ symbol: 'AAA', exchangeMic: 'XAMS' }),
          },
        }),
        'acct-2': emptyMapping('acct-2', {
          fieldMappings: { 'degiro-importer::preferredExchanges': ['XETR'] },
          symbolMappings: {
            'degiro-importer::IE00BBBB0002': saved({ symbol: 'BBB', exchangeMic: 'XETR' }),
          },
        }),
      },
    });
    const { user } = renderPage(host);

    await openPanelAndSelect(user);
    await screen.findByTestId('saved-mapping-IE00AAAA0001');
    await waitFor(() =>
      expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).value).toBe('XAMS'),
    );

    await user.click(screen.getByTestId('change-saved-mapping-IE00AAAA0001'));
    await screen.findByTestId('saved-mapping-results-IE00AAAA0001');
    await user.click(screen.getByTestId('forget-all-mappings'));
    expect(screen.getByTestId('confirm-forget-all-mappings')).toBeTruthy();

    await user.click(screen.getByTestId('settings-account-select-trigger'));
    await user.click(await screen.findByRole('option', { name: /Other Broker.*EUR/i }));
    await screen.findByTestId('saved-mapping-IE00BBBB0002');
    expect(screen.queryByTestId('saved-mapping-IE00AAAA0001')).toBeNull();
    expect(screen.queryByTestId('confirm-forget-all-mappings')).toBeNull();
    expect(screen.queryByTestId('saved-mapping-results-IE00AAAA0001')).toBeNull();
    await waitFor(() =>
      expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).value).toBe('XETR'),
    );

    await user.click(screen.getByTestId('settings-account-select-trigger'));
    await user.click(await screen.findByRole('option', { name: /DEGIRO.*EUR/i }));
    await screen.findByTestId('saved-mapping-IE00AAAA0001');
    expect(screen.queryByTestId('saved-mapping-results-IE00AAAA0001')).toBeNull();
    expect(screen.queryByTestId('saved-mapping-query-IE00AAAA0001')).toBeNull();
    expect(screen.queryByTestId('confirm-forget-all-mappings')).toBeNull();
    await waitFor(() =>
      expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).value).toBe('XAMS'),
    );
  });

  it('ignores an in-flight save from the previous account after switching accounts', async () => {
    const saveGate = deferred<void>();
    const host = createFakeHost({
      accounts: [makeAccount('acct-1', 'DEGIRO'), makeAccount('acct-2', 'Other Broker')],
      searchResults: DEFAULT_SEARCH_RESULTS,
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          fieldMappings: { 'degiro-importer::preferredExchanges': ['XAMS'] },
          symbolMappings: {
            'degiro-importer::IE00AAAA0001': saved({ symbol: 'AAA', exchangeMic: 'XAMS' }),
          },
        }),
        'acct-2': emptyMapping('acct-2', {
          fieldMappings: { 'degiro-importer::preferredExchanges': ['XETR'] },
          symbolMappings: {
            'degiro-importer::IE00BBBB0002': saved({ symbol: 'BBB', exchangeMic: 'XETR' }),
          },
        }),
      },
      saveImportMapping: async (mapping, _call, fallback) => {
        if (mapping.accountId === 'acct-1') await saveGate.promise;
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await openPanelAndSelect(user);
    await screen.findByTestId('saved-mapping-IE00AAAA0001');
    await waitFor(() =>
      expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).value).toBe('XAMS'),
    );
    const preferredA = screen.getByTestId('preferred-exchanges') as HTMLInputElement;
    await user.clear(preferredA);
    await user.type(preferredA, 'XETR, XAMS');
    await user.click(screen.getByTestId('save-preferred-exchanges'));
    await waitFor(() => expect(host.saveImportMappingCalls).toHaveLength(1));

    await user.click(screen.getByTestId('settings-account-select-trigger'));
    await user.click(await screen.findByRole('option', { name: /Other Broker.*EUR/i }));
    await screen.findByTestId('saved-mapping-IE00BBBB0002');
    await waitFor(() =>
      expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).value).toBe('XETR'),
    );

    saveGate.resolve();
    await waitFor(() =>
      expect(
        host.savedMappingFor('acct-1')?.fieldMappings?.['degiro-importer::preferredExchanges'],
      ).toEqual(['XETR', 'XAMS']),
    );
    expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).value).toBe('XETR');
    expect(screen.queryByTestId('saved-mapping-IE00AAAA0001')).toBeNull();
    expect(screen.getByTestId('saved-mapping-IE00BBBB0002')).toBeTruthy();
    expect(screen.queryByTestId('settings-save-error')).toBeNull();
  });

  it('ignores an in-flight search from the previous account and keeps the new account spinner', async () => {
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    const resultA = searchResult({
      symbol: 'AAA',
      exchangeName: 'Euronext Amsterdam',
      exchangeMic: 'XAMS',
      longName: 'Fund A',
    });
    const resultB = searchResult({
      symbol: 'BBB',
      exchangeName: 'Xetra',
      exchangeMic: 'XETR',
      longName: 'Fund B',
    });
    const host = createFakeHost({
      accounts: [makeAccount('acct-1', 'DEGIRO'), makeAccount('acct-2', 'Other Broker')],
      searchResults: { IE00AAAA0001: [resultA], IE00BBBB0002: [resultB] },
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          symbolMappings: {
            'degiro-importer::IE00AAAA0001': saved({ symbol: 'AAA', exchangeMic: 'XAMS' }),
          },
        }),
        'acct-2': emptyMapping('acct-2', {
          symbolMappings: {
            'degiro-importer::IE00BBBB0002': saved({ symbol: 'BBB', exchangeMic: 'XETR' }),
          },
        }),
      },
      searchTicker: async (query, _call, fallback) => {
        if (query === 'IE00AAAA0001') await gateA.promise;
        if (query === 'IE00BBBB0002') await gateB.promise;
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await openPanelAndSelect(user);
    await screen.findByTestId('saved-mapping-IE00AAAA0001');
    await user.click(screen.getByTestId('change-saved-mapping-IE00AAAA0001'));
    await screen.findByTestId('saved-mapping-searching-IE00AAAA0001');

    await user.click(screen.getByTestId('settings-account-select-trigger'));
    await user.click(await screen.findByRole('option', { name: /Other Broker.*EUR/i }));
    await screen.findByTestId('saved-mapping-IE00BBBB0002');
    expect(screen.queryByTestId('saved-mapping-IE00AAAA0001')).toBeNull();
    expect(screen.queryByTestId('saved-mapping-searching-IE00AAAA0001')).toBeNull();

    await user.click(screen.getByTestId('change-saved-mapping-IE00BBBB0002'));
    await screen.findByTestId('saved-mapping-searching-IE00BBBB0002');
    gateA.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getByTestId('saved-mapping-searching-IE00BBBB0002')).toBeTruthy();
    expect(screen.queryByTestId('saved-mapping-results-IE00AAAA0001')).toBeNull();

    gateB.resolve();
    await waitFor(() =>
      expect(screen.queryByTestId('saved-mapping-searching-IE00BBBB0002')).toBeNull(),
    );
    const resultsB = await screen.findByTestId('saved-mapping-results-IE00BBBB0002');
    expect(resultsB.textContent).toContain('BBB');
  });

  it('re-verifies remembered mappings when returning to mapping after import', async () => {
    const searchResults = { ...DEFAULT_SEARCH_RESULTS };
    const vwce = DEFAULT_SEARCH_RESULTS.IE00B3RBWM25[0];
    const iwda = DEFAULT_SEARCH_RESULTS.IE00B4L5Y983[0];
    const host = createFakeHost({
      searchResults,
      importMapping: emptyMapping('acct-1', {
        symbolMappings: {
          'degiro-importer::IE00B3RBWM25': saved({
            symbol: 'VWCE',
            exchangeMic: 'XETR',
            providerId: 'wf-vwce',
          }),
          'degiro-importer::IE00B4L5Y983': saved({
            symbol: 'IWDA',
            exchangeMic: 'XAMS',
            providerId: 'wf-iwda',
          }),
        },
      }),
      checkImportError: new Error('host unavailable'),
    });
    const { user } = renderPage(host);

    await user.upload(
      await screen.findByTestId('file-input'),
      new File([EXAMPLE_CSV], 'synthetic.csv', { type: 'text/csv' }),
    );
    await user.click(await screen.findByTestId('account-select-trigger'));
    await user.click(await screen.findByRole('option', { name: /DEGIRO.*EUR/i }));
    const continueButton = (await screen.findByTestId('mapping-continue')) as HTMLButtonElement;
    await waitFor(() => expect(continueButton.disabled).toBe(false));

    const initialGetCalls = host.getImportMappingCalls.length;
    const initialSearchCalls = host.searchTickerCalls.length;

    await user.click(continueButton);
    await user.click(await screen.findByTestId('review-continue'));
    await user.click(await screen.findByTestId('acknowledge-checkbox'));
    await user.click(await screen.findByTestId('import-button'));
    await screen.findByRole('heading', { name: 'Import complete' });

    // The remembered mapping is no longer current when the reviewer returns.
    searchResults.IE00B3RBWM25 = [
      { ...vwce, symbol: 'OTHER', canonicalSymbol: 'OTHER', providerId: 'wf-other' },
    ];
    expect(iwda).toBeDefined();

    await user.click(await screen.findByTestId('review-mappings-button'));
    await waitFor(() => {
      expect(host.getImportMappingCalls.length).toBeGreaterThan(initialGetCalls);
      expect(host.searchTickerCalls.length).toBeGreaterThan(initialSearchCalls);
      expect(screen.getByText(/remembered mapping belongs to this account/i)).toBeTruthy();
      expect((screen.getByTestId('mapping-continue') as HTMLButtonElement).disabled).toBe(true);
    });
  });

  it('keeps the mapping chooser open and the wizard unchanged when saving a change fails', async () => {
    const host = createFakeHost({
      searchResults: {
        ...DEFAULT_SEARCH_RESULTS,
        IE00B3RBWM25: DEFAULT_SEARCH_RESULTS.IE00B3RBWM25,
      },
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          symbolMappings: {
            'degiro-importer::IE00B3RBWM25': saved({
              symbol: 'OUTDATED',
              exchangeMic: 'XETR',
              providerId: 'old-provider',
            }),
            'degiro-importer::IE00B4L5Y983': saved({
              symbol: 'IWDA',
              exchangeMic: 'XAMS',
              providerId: 'wf-iwda',
            }),
          },
        }),
      },
      saveImportMappingError: new Error('disk full'),
      saveImportMappingErrorCount: 1,
    });
    const { user } = renderPage(host);

    await uploadAndSelectAccount(user);
    expect(await screen.findByText(/remembered mapping belongs to this account/i)).toBeTruthy();
    const continueButton = screen.getByTestId('mapping-continue') as HTMLButtonElement;
    expect(continueButton.disabled).toBe(true);

    await user.click(screen.getByTestId('manage-mappings-settings'));
    await screen.findByTestId('saved-mapping-IE00B3RBWM25');
    await user.click(screen.getByTestId('change-saved-mapping-IE00B3RBWM25'));
    const result = await screen.findByTestId('saved-mapping-result-IE00B3RBWM25-0');
    expect(result.textContent).toContain('VWCE');
    await user.click(result);

    const error = await screen.findByTestId('settings-save-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('could not save this mapping');
    expect(error.textContent).toContain('previous mapping was kept');
    expect(screen.getByTestId('saved-mapping-results-IE00B3RBWM25')).toBeTruthy();
    expect(screen.getByTestId('cancel-saved-mapping-IE00B3RBWM25')).toBeTruthy();
    expect(host.saveImportMappingCalls).toHaveLength(1);
    expect(
      host.savedMappingFor('acct-1')?.symbolMappings['degiro-importer::IE00B3RBWM25'],
    ).toContain('OUTDATED');
    expect(continueButton.disabled).toBe(true);
    expect(within(screen.getByTestId('symbol-row-IE00B3RBWM25')).getByText('Pending')).toBeTruthy();

    // Retry succeeds and only then updates persisted + wizard state.
    await user.click(screen.getByTestId('saved-mapping-result-IE00B3RBWM25-0'));
    await waitFor(() => {
      expect(host.saveImportMappingCalls).toHaveLength(2);
      expect(
        host.savedMappingFor('acct-1')?.symbolMappings['degiro-importer::IE00B3RBWM25'],
      ).toContain('VWCE');
    });
    await waitFor(() => {
      expect(screen.queryByTestId('saved-mapping-results-IE00B3RBWM25')).toBeNull();
      expect(continueButton.disabled).toBe(false);
      expect(screen.getByTestId('symbol-row-IE00B3RBWM25').textContent).toContain('VWCE');
    });
  });

  it('confirms or cancels an individual mapping removal inline', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          symbolMappings: {
            'degiro-importer::IE00AAAA0001': saved({ symbol: 'AAA', exchangeMic: 'XAMS' }),
            'degiro-importer::IE00BBBB0002': saved({ symbol: 'BBB', exchangeMic: 'XETR' }),
            'revolut-importer::SYNC': saved({ symbol: 'SYNC' }),
          },
        }),
      },
    });
    const { user } = renderPage(host);

    await openPanelAndSelect(user);
    await screen.findByTestId('saved-mapping-IE00AAAA0001');

    await user.click(screen.getByTestId('remove-saved-mapping-IE00AAAA0001'));
    expect(screen.getByTestId('confirm-remove-saved-mapping-IE00AAAA0001')).toBeTruthy();
    expect(screen.getByTestId('cancel-remove-saved-mapping-IE00AAAA0001')).toBeTruthy();
    expect(host.saveImportMappingCalls).toHaveLength(0);
    expect(
      host.savedMappingFor('acct-1')?.symbolMappings['degiro-importer::IE00AAAA0001'],
    ).toBeDefined();

    await user.click(screen.getByTestId('cancel-remove-saved-mapping-IE00AAAA0001'));
    expect(screen.queryByTestId('confirm-remove-saved-mapping-IE00AAAA0001')).toBeNull();
    expect(screen.getByTestId('saved-mapping-IE00AAAA0001')).toBeTruthy();
    expect(host.saveImportMappingCalls).toHaveLength(0);

    await user.click(screen.getByTestId('remove-saved-mapping-IE00AAAA0001'));
    await user.click(screen.getByTestId('confirm-remove-saved-mapping-IE00AAAA0001'));
    await waitFor(() => expect(screen.queryByTestId('saved-mapping-IE00AAAA0001')).toBeNull());
    expect(Object.keys(host.savedMappingFor('acct-1')?.symbolMappings ?? {}).sort()).toEqual([
      'degiro-importer::IE00BBBB0002',
      'revolut-importer::SYNC',
    ]);
    expect(host.saveImportMappingCalls).toHaveLength(1);
  });

  it('disables panel edits while accepting suggested mappings', async () => {
    const gate = deferred<void>();
    let holdFirstSearch = true;
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          symbolMappings: {
            'degiro-importer::IE00EXTRA001': saved({ symbol: 'EXTRA', exchangeMic: 'XAMS' }),
          },
        }),
      },
      searchTicker: async (query, _call, fallback) => {
        if (holdFirstSearch && query === 'IE00B3RBWM25') {
          holdFirstSearch = false;
          await gate.promise;
        }
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await uploadAndSelectAccount(user);
    await waitFor(() => expect(screen.queryByTestId('mapping-settings-loading')).toBeNull());
    await user.click(screen.getByTestId('manage-mappings-settings'));
    await screen.findByTestId('saved-mapping-IE00EXTRA001');

    const acceptAll = screen.getByTestId('accept-all-suggested') as HTMLButtonElement;
    await waitFor(() => expect(acceptAll.disabled).toBe(false));
    await user.click(acceptAll);
    await waitFor(() =>
      expect(screen.getByTestId('mappings-settings-panel').getAttribute('aria-busy')).toBe('true'),
    );
    expect(
      (screen.getByTestId('change-saved-mapping-IE00EXTRA001') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByTestId('remove-saved-mapping-IE00EXTRA001') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('forget-all-mappings') as HTMLButtonElement).disabled).toBe(true);
    expect(
      (screen.getByTestId('settings-account-select-trigger') as HTMLButtonElement).disabled,
    ).toBe(true);

    gate.resolve();
    await waitFor(() =>
      expect(screen.getByTestId('mappings-settings-panel').getAttribute('aria-busy')).toBe('false'),
    );
    expect(
      (screen.getByTestId('change-saved-mapping-IE00EXTRA001') as HTMLButtonElement).disabled,
    ).toBe(false);
    expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).disabled).toBe(false);
  });

  it('disables panel edits while importing', async () => {
    const importGate = deferred<void>();
    const { host, user, restoreFileReader } = await renderPageToReconcile({
      importMapping: emptyMapping('acct-1', {
        symbolMappings: {
          'degiro-importer::IE00EXTRA001': saved({ symbol: 'EXTRA', exchangeMic: 'XAMS' }),
        },
      }),
    });
    restorers.push(restoreFileReader);
    try {
      await user.click(await screen.findByTestId('mappings-settings-toggle'));
      await screen.findByTestId('saved-mapping-IE00EXTRA001');

      const originalImport = host.api.activities.import.bind(host.api.activities);
      let gated = false;
      host.api.activities.import = async (imports) => {
        if (!gated) {
          gated = true;
          await importGate.promise;
        }
        return originalImport(imports);
      };

      await user.click(screen.getByTestId('acknowledge-checkbox'));
      await user.click(await screen.findByTestId('import-button'));
      await screen.findByText('Importing…');

      expect(screen.getByTestId('mappings-settings-panel').getAttribute('aria-busy')).toBe('true');
      expect(
        (screen.getByTestId('change-saved-mapping-IE00EXTRA001') as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(
        (screen.getByTestId('remove-saved-mapping-IE00EXTRA001') as HTMLButtonElement).disabled,
      ).toBe(true);
      expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).disabled).toBe(true);

      importGate.resolve();
      await screen.findByRole('heading', { name: 'Import complete' });
      expect(screen.getByTestId('mappings-settings-panel').getAttribute('aria-busy')).toBe('false');
      expect(
        (screen.getByTestId('change-saved-mapping-IE00EXTRA001') as HTMLButtonElement).disabled,
      ).toBe(false);
    } finally {
      // restored by afterEach
    }
  });

  it('keeps mapping save errors visible when the panel is closed on the page or mapping step', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      saveImportMappingError: new Error('disk full'),
    });
    const { user } = renderPage(host);

    await user.click(await screen.findByTestId('mappings-settings-toggle'));
    await user.click(await screen.findByTestId('settings-account-select-trigger'));
    await user.click(await screen.findByRole('option', { name: /DEGIRO.*EUR/i }));
    await waitFor(() =>
      expect((screen.getByTestId('preferred-exchanges') as HTMLInputElement).disabled).toBe(false),
    );
    const input = screen.getByTestId('preferred-exchanges') as HTMLInputElement;
    await user.clear(input);
    await user.type(input, 'XETR');
    await user.click(screen.getByTestId('save-preferred-exchanges'));
    await screen.findByTestId('settings-save-error');

    await user.click(screen.getByTestId('mappings-settings-close'));
    const pageError = await screen.findByTestId('page-mapping-error');
    expect(pageError.getAttribute('role')).toBe('alert');
    expect(pageError.textContent).toContain('could not save the preferred exchanges');

    await user.upload(
      await screen.findByTestId('file-input'),
      new File([EXAMPLE_CSV], 'synthetic.csv', { type: 'text/csv' }),
    );
    const mappingError = await screen.findByTestId('mapping-error');
    expect(mappingError.getAttribute('role')).toBe('alert');
    expect(mappingError.textContent).toContain('could not save the preferred exchanges');
    expect(screen.queryByTestId('page-mapping-error')).toBeNull();
  });

  it('labels the panel account selector distinctly, moves focus to the heading, and keeps toggle ARIA coherent', async () => {
    const host = createFakeHost({ searchResults: DEFAULT_SEARCH_RESULTS });
    const { user } = renderPage(host);

    const toggle = await screen.findByTestId('mappings-settings-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe('mappings-settings-panel');
    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const panelTrigger = await screen.findByTestId('settings-account-select-trigger');
    expect(screen.getByLabelText('Account for mappings & settings')).toBe(panelTrigger);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('mappings-settings-heading')),
    );

    await user.upload(
      await screen.findByTestId('file-input'),
      new File([EXAMPLE_CSV], 'synthetic.csv', { type: 'text/csv' }),
    );
    const mappingTrigger = await screen.findByTestId('account-select-trigger');
    expect(screen.getByLabelText('Destination account')).toBe(mappingTrigger);
    await user.click(mappingTrigger);
    await user.click(await screen.findByRole('option', { name: /DEGIRO.*EUR/i }));

    screen.getByTestId('mappings-settings-close').focus();
    await user.click(await screen.findByTestId('manage-mappings-settings'));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('mappings-settings-heading')),
    );

    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('mappings-settings-panel')).toBeNull();
  });

  it('highlights the current listing, badges other instruments, and shows a selecting state', async () => {
    const saveGate = deferred<void>();
    const current = searchResult({
      symbol: 'AAA',
      exchangeName: 'Euronext Amsterdam',
      exchangeMic: 'XAMS',
      longName: 'Anchor Fund',
    });
    const other = searchResult({
      symbol: 'BBB',
      exchangeName: 'Xetra',
      exchangeMic: 'XETR',
      longName: 'Different Fund',
    });
    const host = createFakeHost({
      searchResults: { IE00AAAA0001: [current, other] },
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          symbolMappings: {
            'degiro-importer::IE00AAAA0001': saved({
              symbol: 'AAA',
              exchangeMic: 'XAMS',
              providerId: 'YAHOO',
            }),
          },
        }),
      },
      saveImportMapping: async (_mapping, _call, fallback) => {
        await saveGate.promise;
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await openPanelAndSelect(user);
    await screen.findByTestId('saved-mapping-IE00AAAA0001');
    await user.click(screen.getByTestId('change-saved-mapping-IE00AAAA0001'));
    const currentButton = await screen.findByTestId('saved-mapping-result-IE00AAAA0001-0');
    const otherButton = screen.getByTestId('saved-mapping-result-IE00AAAA0001-1');
    expect(within(currentButton).getByText('Current mapping')).toBeTruthy();
    expect(currentButton.getAttribute('aria-current')).toBe('true');
    expect(within(otherButton).getByText('Other instrument?')).toBeTruthy();
    expect(otherButton.getAttribute('aria-current')).toBeNull();

    await user.click(currentButton);
    const selecting = await screen.findByTestId('saved-mapping-selecting-IE00AAAA0001');
    expect(selecting.getAttribute('role')).toBe('status');
    expect(currentButton.getAttribute('aria-busy')).toBe('true');

    saveGate.resolve();
    await waitFor(() => {
      expect(screen.queryByTestId('saved-mapping-selecting-IE00AAAA0001')).toBeNull();
      expect(screen.queryByTestId('saved-mapping-results-IE00AAAA0001')).toBeNull();
    });
    expect(host.saveImportMappingCalls).toHaveLength(1);
  });
  it('clears stale results and disables result buttons while accept-all is pending', async () => {
    const gate = deferred<void>();
    let holdAcceptAll = false;
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      searchTicker: async (query, _call, fallback) => {
        if (holdAcceptAll && query === 'IE00B3RBWM25') {
          holdAcceptAll = false;
          await gate.promise;
        }
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await uploadAndSelectAccount(user);
    await waitFor(() => expect(screen.queryByTestId('mapping-settings-loading')).toBeNull());
    await user.click(screen.getByTestId('search-btn-IE00B4L5Y983'));
    await screen.findByTestId('search-results-IE00B4L5Y983');
    expect(screen.getByTestId('search-result-IE00B4L5Y983-0')).toBeTruthy();

    holdAcceptAll = true;
    await user.click(screen.getByTestId('accept-all-suggested'));
    await waitFor(() => expect(screen.queryByTestId('search-results-IE00B4L5Y983')).toBeNull());
    expect(screen.queryByTestId('search-result-IE00B4L5Y983-0')).toBeNull();
    expect((screen.getByTestId('accept-all-suggested') as HTMLButtonElement).disabled).toBe(true);

    gate.resolve();
    await waitFor(() => {
      expect(
        host.savedMappingFor('acct-1')?.symbolMappings['degiro-importer::IE00B3RBWM25'],
      ).toContain('VWCE');
      expect(
        host.savedMappingFor('acct-1')?.symbolMappings['degiro-importer::IE00B4L5Y983'],
      ).toContain('IWDA');
    });
  });

  it('lets a manual result override and abort a pending accept-all without stale persistence', async () => {
    const gate = deferred<void>();
    let holdAcceptAll = false;
    const AMSTERDAM = searchResult({
      symbol: 'IWDA.AS',
      exchangeName: 'Euronext Amsterdam',
      exchangeMic: 'XAMS',
      longName: 'Fund IWDA',
      providerId: 'p-ams',
    });
    const MILAN = searchResult({
      symbol: 'IWDA.MI',
      exchangeName: 'Borsa Italiana',
      exchangeMic: 'XMIL',
      longName: 'Fund IWDA',
      providerId: 'p-mil',
    });
    const host = createFakeHost({
      searchResults: {
        ...DEFAULT_SEARCH_RESULTS,
        IE00B4L5Y983: [AMSTERDAM, MILAN],
      },
      searchTicker: async (query, _call, fallback) => {
        if (holdAcceptAll && query === 'IE00B3RBWM25') {
          holdAcceptAll = false;
          await gate.promise;
        }
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await uploadAndSelectAccount(user);
    await waitFor(() => expect(screen.queryByTestId('mapping-settings-loading')).toBeNull());
    await user.click(screen.getByTestId('search-btn-IE00B4L5Y983'));
    await screen.findByTestId('search-result-IE00B4L5Y983-1');

    holdAcceptAll = true;
    const acceptAll = screen.getByTestId('accept-all-suggested');
    const manualResult = screen.getByTestId('search-result-IE00B4L5Y983-1');
    // Simulate the user's manual click racing into the same event batch as the
    // bulk action, before React removes the stale result buttons.
    act(() => {
      acceptAll.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      manualResult.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    await waitFor(() => {
      const row = screen.getByTestId('symbol-row-IE00B4L5Y983');
      expect(row.textContent).toContain('IWDA.MI');
      expect(row.textContent).toContain('XMIL');
    });

    gate.resolve();
    await waitFor(() => {
      const saved = host.savedMappingFor('acct-1')?.symbolMappings['degiro-importer::IE00B4L5Y983'];
      expect(saved).toContain('IWDA.MI');
      expect(saved).toContain('XMIL');
      expect(saved).not.toContain('IWDA.AS');
    });
    // No stale bulk suggestion was persisted after the manual choice won.
    expect(host.saveImportMappingCalls).toHaveLength(1);
    expect(
      host.saveImportMappingCalls[0]?.symbolMappings['degiro-importer::IE00B3RBWM25'],
    ).toBeUndefined();
    expect(
      host.savedMappingFor('acct-1')?.symbolMappings['degiro-importer::IE00B3RBWM25'],
    ).toBeUndefined();
  });

  it('ignores a pending search response after Back returns to upload', async () => {
    const gate = deferred<void>();
    let holdSearch = false;
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      searchTicker: async (query, _call, fallback) => {
        if (holdSearch && query === 'IE00B4L5Y983') {
          holdSearch = false;
          await gate.promise;
        }
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await uploadAndSelectAccount(user);
    await waitFor(() => expect(screen.queryByTestId('mapping-settings-loading')).toBeNull());
    holdSearch = true;
    await user.click(screen.getByTestId('search-btn-IE00B4L5Y983'));
    await screen.findByTestId('searching-IE00B4L5Y983');
    await user.click(screen.getByTestId('mapping-back'));
    await screen.findByTestId('file-input');
    expect(screen.queryByTestId('symbol-row-IE00B4L5Y983')).toBeNull();

    gate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getByTestId('file-input')).toBeTruthy();
    expect(screen.queryByTestId('search-error-IE00B4L5Y983')).toBeNull();
    expect(host.saveImportMappingCalls).toHaveLength(0);
  });

  it('aborts pending accept-all work when Back is pressed', async () => {
    const gate = deferred<void>();
    let holdAcceptAll = false;
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      searchTicker: async (query, _call, fallback) => {
        if (holdAcceptAll && query === 'IE00B3RBWM25') {
          holdAcceptAll = false;
          await gate.promise;
        }
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await uploadAndSelectAccount(user);
    await waitFor(() => expect(screen.queryByTestId('mapping-settings-loading')).toBeNull());
    holdAcceptAll = true;
    await user.click(screen.getByTestId('accept-all-suggested'));
    await waitFor(() =>
      expect((screen.getByTestId('accept-all-suggested') as HTMLButtonElement).disabled).toBe(true),
    );
    await user.click(screen.getByTestId('mapping-back'));
    await screen.findByTestId('file-input');

    gate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(host.saveImportMappingCalls).toHaveLength(0);
    expect(host.savedMappingFor('acct-1')).toBeUndefined();
    expect(screen.queryByTestId('mapping-error')).toBeNull();
    expect(screen.getByTestId('file-input')).toBeTruthy();
  });

  it('clears loading state and ignores a late mapping load after Back', async () => {
    const gate = deferred<void>();
    let holdLoad = true;
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      getImportMapping: async (_accountId, _context, _call, fallback) => {
        if (holdLoad) {
          holdLoad = false;
          await gate.promise;
        }
        return fallback();
      },
    });
    const { user } = renderPage(host);

    await uploadAndSelectAccount(user);
    await screen.findByTestId('mapping-settings-loading');
    await user.click(screen.getByTestId('mapping-back'));
    await screen.findByTestId('file-input');
    gate.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await user.upload(
      await screen.findByTestId('file-input'),
      new File([EXAMPLE_CSV], 'again.csv', { type: 'text/csv' }),
    );
    await user.click(await screen.findByTestId('account-select-trigger'));
    await user.click(await screen.findByRole('option', { name: /DEGIRO.*EUR/i }));
    await waitFor(() => expect(screen.queryByTestId('mapping-settings-loading')).toBeNull());
    expect(screen.getByTestId('mapping-settings-summary').textContent).toContain(
      'No remembered mappings for this account yet.',
    );
  });

  it('Reset clears page-level async state and does not persist an in-flight save', async () => {
    const saveGate = deferred<void>();
    let holdNextGetMapping = false;
    const { host, user, restoreFileReader } = await renderPageToReconcile({
      importMapping: emptyMapping('acct-1', {
        symbolMappings: {
          'degiro-importer::IE00EXTRA001': saved({ symbol: 'EXTRA', exchangeMic: 'XAMS' }),
        },
      }),
      getImportMapping: async (_accountId, _context, _call, fallback) => {
        if (holdNextGetMapping) {
          holdNextGetMapping = false;
          await saveGate.promise;
        }
        return fallback();
      },
    });
    restorers.push(restoreFileReader);

    await waitFor(() => {
      expect(
        host.savedMappingFor('acct-1')?.symbolMappings['degiro-importer::IE00B4L5Y983'],
      ).toBeDefined();
    });
    await user.click(screen.getByTestId('acknowledge-checkbox'));
    await user.click(await screen.findByTestId('import-button'));
    await screen.findByRole('heading', { name: 'Import complete' });

    await user.click(await screen.findByTestId('mappings-settings-toggle'));
    await screen.findByTestId('saved-mapping-IE00EXTRA001');
    const input = screen.getByTestId('preferred-exchanges') as HTMLInputElement;
    await waitFor(() => expect(input.value).not.toBe(''));
    await user.clear(input);
    await user.type(input, 'XETR, XAMS');

    const savesBefore = host.saveImportMappingCalls.length;
    const getsBefore = host.getImportMappingCalls.length;
    holdNextGetMapping = true;
    await user.click(screen.getByTestId('save-preferred-exchanges'));
    await waitFor(() => expect(host.getImportMappingCalls.length).toBeGreaterThan(getsBefore));

    await user.click(screen.getByTestId('reset-button'));
    await screen.findByTestId('file-input');
    expect(screen.queryByTestId('mappings-settings-panel')).toBeNull();

    saveGate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(host.saveImportMappingCalls).toHaveLength(savesBefore);
    expect(
      host.savedMappingFor('acct-1')?.fieldMappings?.['degiro-importer::preferredExchanges'],
    ).toBeUndefined();
  });

  it('returns focus to the settings toggle when closing via close button or Escape', async () => {
    const host = createFakeHost({ searchResults: DEFAULT_SEARCH_RESULTS });
    const { user } = renderPage(host);

    const toggle = await screen.findByTestId('mappings-settings-toggle');
    await user.click(toggle);
    await screen.findByTestId('mappings-settings-panel');
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('mappings-settings-heading')),
    );
    await user.click(screen.getByTestId('mappings-settings-close'));
    expect(screen.queryByTestId('mappings-settings-panel')).toBeNull();
    expect(document.activeElement).toBe(toggle);

    await user.click(toggle);
    await screen.findByTestId('mappings-settings-panel');
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('mappings-settings-heading')),
    );
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('mappings-settings-panel')).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it('resets mapping-step row query and result state on account change', async () => {
    const host = createFakeHost({
      accounts: [makeAccount('acct-1', 'DEGIRO'), makeAccount('acct-2', 'Other Broker')],
      searchResults: DEFAULT_SEARCH_RESULTS,
    });
    const { user } = renderPage(host);

    await uploadAndSelectAccount(user);
    await waitFor(() => expect(screen.queryByTestId('mapping-settings-loading')).toBeNull());
    await user.click(screen.getByTestId('search-btn-IE00B4L5Y983'));
    const query = await screen.findByTestId('custom-query-IE00B4L5Y983');
    await user.type(query, 'KEEP');

    await user.click(screen.getByTestId('account-select-trigger'));
    await user.click(await screen.findByRole('option', { name: /Other Broker.*EUR/i }));
    await waitFor(() => expect(screen.queryByTestId('mapping-settings-loading')).toBeNull());
    expect(screen.queryByTestId('custom-query-IE00B4L5Y983')).toBeNull();
    expect(screen.queryByTestId('search-results-IE00B4L5Y983')).toBeNull();

    await user.click(screen.getByTestId('search-btn-IE00B4L5Y983'));
    const freshQuery = (await screen.findByTestId('custom-query-IE00B4L5Y983')) as HTMLInputElement;
    expect(freshQuery.value).toBe('');
  });

  it('keeps the mapping and shows an error when removal persistence fails', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          symbolMappings: {
            'degiro-importer::IE00AAAA0001': saved({ symbol: 'AAA', exchangeMic: 'XAMS' }),
          },
        }),
      },
      saveImportMappingError: new Error('disk full'),
    });
    const { user } = renderPage(host);

    await openPanelAndSelect(user);
    await screen.findByTestId('saved-mapping-IE00AAAA0001');
    await user.click(screen.getByTestId('remove-saved-mapping-IE00AAAA0001'));
    await user.click(screen.getByTestId('confirm-remove-saved-mapping-IE00AAAA0001'));

    const error = await screen.findByTestId('settings-save-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('could not remove');
    expect(screen.getByTestId('saved-mapping-IE00AAAA0001')).toBeTruthy();
    expect(
      host.savedMappingFor('acct-1')?.symbolMappings['degiro-importer::IE00AAAA0001'],
    ).toBeDefined();
    expect(host.saveImportMappingCalls).toHaveLength(1);
  });

  it('keeps mappings and shows an error when forget-all persistence fails', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          symbolMappings: {
            'degiro-importer::IE00AAAA0001': saved({ symbol: 'AAA', exchangeMic: 'XAMS' }),
          },
        }),
      },
      saveImportMappingError: new Error('disk full'),
    });
    const { user } = renderPage(host);

    await openPanelAndSelect(user);
    await screen.findByTestId('saved-mapping-IE00AAAA0001');
    const forget = screen.getByTestId('forget-all-mappings') as HTMLButtonElement;
    await waitFor(() => expect(forget.disabled).toBe(false));
    await user.click(forget);
    await user.click(screen.getByTestId('confirm-forget-all-mappings'));

    const error = await screen.findByTestId('settings-save-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('could not clear the remembered mappings');
    expect(screen.getByTestId('saved-mapping-IE00AAAA0001')).toBeTruthy();
    expect(
      host.savedMappingFor('acct-1')?.symbolMappings['degiro-importer::IE00AAAA0001'],
    ).toBeDefined();
    expect(host.saveImportMappingCalls).toHaveLength(1);
  });

  it('shows a mapping error when forgetting a stale saved mapping fails', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      importMappings: {
        'acct-1': emptyMapping('acct-1', {
          symbolMappings: {
            'degiro-importer::IE00B3RBWM25': saved({
              symbol: 'OUTDATED',
              exchangeMic: 'XETR',
              providerId: 'old-provider',
            }),
            'degiro-importer::IE00B4L5Y983': saved({
              symbol: 'IWDA',
              exchangeMic: 'XAMS',
              providerId: 'wf-iwda',
            }),
          },
        }),
      },
      saveImportMappingError: new Error('disk full'),
    });
    const { user } = renderPage(host);

    await uploadAndSelectAccount(user);
    expect(await screen.findByText(/remembered mapping belongs to this account/i)).toBeTruthy();
    await user.click(screen.getByTestId('forget-saved-mapping-IE00B3RBWM25'));

    const error = await screen.findByTestId('mapping-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('could not remove the remembered mapping');
    expect(screen.getByText(/remembered mapping belongs to this account/i)).toBeTruthy();
    expect(
      host.savedMappingFor('acct-1')?.symbolMappings['degiro-importer::IE00B3RBWM25'],
    ).toContain('OUTDATED');
    expect(host.saveImportMappingCalls).toHaveLength(1);
  });
});
