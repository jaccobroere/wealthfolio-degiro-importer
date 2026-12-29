/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SymbolSearchResult } from '@wealthfolio/addon-sdk';

import { ImporterPage } from '../../src/pages/importer-page';
import { createFakeHost } from '../wealthfolio/fake-host';
import {
  DEFAULT_SEARCH_RESULTS,
  EXAMPLE_CSV,
  cleanupUi,
  createAddonContext,
  installFileReaderMock,
  installPointerCaptureMock,
} from './helpers';

const GRID = {
  symbol: 'GRID',
  canonicalSymbol: 'GRID',
  exchange: 'Xetra',
  exchangeName: 'Xetra',
  exchangeMic: 'XETR',
  canonicalExchangeMic: 'XETR',
  currency: 'EUR',
  longName: 'Synthetic Grid Infrastructure UCITS ETF',
  shortName: 'Synthetic Grid Infrastructure UCITS ETF',
  quoteType: 'ETF',
  providerId: 'wf-grid',
  providerSymbol: 'GRID.DE',
} as unknown as SymbolSearchResult;

const XSTU_OLD = {
  symbol: 'IE000J80JTL1',
  canonicalSymbol: 'IE000J80JTL1',
  exchange: 'Stuttgart',
  exchangeName: 'Stuttgart',
  exchangeMic: 'XSTU',
  canonicalExchangeMic: 'XSTU',
  currency: 'EUR',
  longName: 'Synthetic Grid Infrastructure UCITS ETF',
  shortName: 'Synthetic Grid Infrastructure UCITS ETF',
  quoteType: 'MUTUALFUND',
  providerId: 'wf-old',
  providerSymbol: 'IE000J80JTL1',
} as unknown as SymbolSearchResult;

const LOCATION = {
  pathname: '/addons/degiro-statement-importer',
  search: '',
  hash: '',
  params: {},
};

function renderPage(host: ReturnType<typeof createFakeHost>) {
  installPointerCaptureMock();
  const reader = installFileReaderMock(EXAMPLE_CSV);
  const user = userEvent.setup();
  render(<ImporterPage ctx={createAddonContext(host.api)} location={LOCATION} />);
  return { user, reader };
}

async function openSettingsAndSelectAccount(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByTestId('mappings-settings-toggle'));
  expect(await screen.findByTestId('mappings-settings-panel')).toBeTruthy();
  await user.click(await screen.findByTestId('settings-account-select-trigger'));
  await user.click(await screen.findByRole('option', { name: /DEGIRO.*EUR/i }));
}

async function uploadAndSelectAccount(user: ReturnType<typeof userEvent.setup>) {
  await user.upload(
    await screen.findByTestId('file-input'),
    new File([EXAMPLE_CSV], 'synthetic.csv', { type: 'text/csv' }),
  );
  await user.click(await screen.findByTestId('account-select-trigger'));
  await user.click(await screen.findByRole('option', { name: /DEGIRO.*EUR/i }));
}

function savedIdentity(identity: Record<string, unknown>): string {
  return JSON.stringify(identity);
}

describe('DEGIRO mappings & settings panel', () => {
  afterEach(() => cleanupUi());

  it('opens from Step 1 before upload, selects an account, and lists its saved mappings', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      importMapping: {
        accountId: 'acct-1',
        fieldMappings: {},
        activityMappings: {},
        accountMappings: {},
        symbolMappings: {
          'degiro-importer::IE000J80JTL1': savedIdentity({
            symbol: 'IE000J80JTL1',
            exchangeMic: 'XSTU',
            providerId: 'wf-old',
            quoteCcy: 'EUR',
            instrumentType: 'MUTUALFUND',
          }),
          'degiro-importer::IE00B3RBWM25': savedIdentity({
            symbol: 'VWCE',
            exchangeMic: 'XETR',
            providerId: 'wf-vwce',
          }),
        },
      },
    });
    const { user, reader } = renderPage(host);

    try {
      await user.click(await screen.findByTestId('mappings-settings-toggle'));
      expect(await screen.findByTestId('mappings-settings-panel')).toBeTruthy();
      expect(screen.getByTestId('saved-mappings-no-account')).toBeTruthy();

      await user.click(await screen.findByTestId('settings-account-select-trigger'));
      await user.click(await screen.findByRole('option', { name: /DEGIRO.*EUR/i }));

      const oldRow = await screen.findByTestId('saved-mapping-IE000J80JTL1');
      expect(oldRow.textContent).toContain('IE000J80JTL1');
      expect(oldRow.textContent).toContain('XSTU');
      expect(oldRow.textContent).toContain('EUR');
      expect(oldRow.textContent).toContain('MUTUALFUND');
      expect(screen.getByTestId('saved-mapping-IE00B3RBWM25').textContent).toContain('VWCE');
      expect(host.savedMapping).toBeUndefined();
      expect(host.saveImportMappingCalls).toHaveLength(0);
    } finally {
      reader.restore();
    }
  });

  it('shows an empty state when the selected account has no remembered mappings', async () => {
    const host = createFakeHost({ searchResults: DEFAULT_SEARCH_RESULTS });
    const { user, reader } = renderPage(host);

    try {
      await openSettingsAndSelectAccount(user);
      const empty = await screen.findByTestId('saved-mappings-empty');
      expect(empty.textContent).toContain('No remembered mappings for this account.');
      expect((screen.getByTestId('forget-all-mappings') as HTMLButtonElement).disabled).toBe(true);
    } finally {
      reader.restore();
    }
  });

  it('shows a load error when the remembered mappings cannot be read', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      getImportMappingError: new Error('host unavailable'),
    });
    const { user, reader } = renderPage(host);

    try {
      await openSettingsAndSelectAccount(user);
      const error = await screen.findByTestId('settings-load-error');
      expect(error.textContent).toContain('could not load the remembered mappings');
    } finally {
      reader.restore();
    }
  });

  it('replaces a saved mapping that is not in the CSV while preserving other mappings', async () => {
    const host = createFakeHost({
      searchResults: {
        ...DEFAULT_SEARCH_RESULTS,
        IE000J80JTL1: [XSTU_OLD],
        GRID: [GRID],
      },
      importMapping: {
        accountId: 'acct-1',
        fieldMappings: {},
        activityMappings: {},
        accountMappings: {},
        symbolMappings: {
          'degiro-importer::IE000J80JTL1': savedIdentity({
            symbol: 'IE000J80JTL1',
            exchangeMic: 'XSTU',
            providerId: 'wf-old',
            quoteCcy: 'EUR',
            instrumentType: 'MUTUALFUND',
          }),
          'degiro-importer::IE00B3RBWM25': savedIdentity({
            symbol: 'VWCE',
            exchangeMic: 'XETR',
            providerId: 'wf-vwce',
          }),
          'revolut-importer::SYNC': savedIdentity({ symbol: 'SYNC' }),
        },
      },
    });
    const { user, reader } = renderPage(host);

    try {
      await openSettingsAndSelectAccount(user);
      await screen.findByTestId('saved-mapping-IE000J80JTL1');

      await user.click(screen.getByTestId('change-saved-mapping-IE000J80JTL1'));
      await user.type(screen.getByTestId('saved-mapping-query-IE000J80JTL1'), 'GRID');
      await user.click(screen.getByTestId('saved-mapping-custom-search-IE000J80JTL1'));
      await screen.findByTestId('saved-mapping-result-IE000J80JTL1-0');
      await user.click(screen.getByTestId('saved-mapping-result-IE000J80JTL1-0'));

      await waitFor(() => {
        const saved = JSON.parse(
          host.savedMapping?.symbolMappings['degiro-importer::IE000J80JTL1'] ?? '{}',
        ) as Record<string, unknown>;
        expect(saved.symbol).toBe('GRID');
        expect(saved.exchangeMic).toBe('XETR');
        expect(host.savedMapping?.symbolMappings['degiro-importer::IE00B3RBWM25']).toContain(
          'VWCE',
        );
        expect(host.savedMapping?.symbolMappings['revolut-importer::SYNC']).toContain('SYNC');
      });

      await waitFor(() => {
        expect(screen.getByTestId('saved-mapping-IE000J80JTL1').textContent).toContain('GRID');
        expect(screen.getByTestId('saved-mapping-IE000J80JTL1').textContent).toContain('XETR');
      });
    } finally {
      reader.restore();
    }
  });

  it('removes one saved mapping while preserving the rest and other importers', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      importMapping: {
        accountId: 'acct-1',
        fieldMappings: {},
        activityMappings: {},
        accountMappings: {},
        symbolMappings: {
          'degiro-importer::IE000J80JTL1': savedIdentity({
            symbol: 'IE000J80JTL1',
            exchangeMic: 'XSTU',
          }),
          'degiro-importer::IE00B3RBWM25': savedIdentity({
            symbol: 'VWCE',
            exchangeMic: 'XETR',
          }),
          'revolut-importer::SYNC': savedIdentity({ symbol: 'SYNC' }),
        },
      },
    });
    const { user, reader } = renderPage(host);

    try {
      await openSettingsAndSelectAccount(user);
      const row = await screen.findByTestId('saved-mapping-IE000J80JTL1');
      expect(row).toBeTruthy();

      await user.click(screen.getByTestId('remove-saved-mapping-IE00B3RBWM25'));
      await user.click(screen.getByTestId('confirm-remove-saved-mapping-IE00B3RBWM25'));

      await waitFor(() => {
        expect(Object.keys(host.savedMapping?.symbolMappings ?? {}).sort()).toEqual([
          'degiro-importer::IE000J80JTL1',
          'revolut-importer::SYNC',
        ]);
      });
      expect(screen.queryByTestId('saved-mapping-IE00B3RBWM25')).toBeNull();
      expect(screen.getByTestId('saved-mapping-IE000J80JTL1')).toBeTruthy();
    } finally {
      reader.restore();
    }
  });

  it('saves preferred exchanges and forgets all mappings from the panel', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      importMapping: {
        accountId: 'acct-1',
        fieldMappings: { 'degiro-importer::preferredExchanges': ['XAMS'] },
        activityMappings: {},
        accountMappings: {},
        symbolMappings: {
          'degiro-importer::IE000J80JTL1': savedIdentity({
            symbol: 'IE000J80JTL1',
            exchangeMic: 'XSTU',
          }),
          'revolut-importer::SYNC': savedIdentity({ symbol: 'SYNC' }),
        },
      },
    });
    const { user, reader } = renderPage(host);

    try {
      await openSettingsAndSelectAccount(user);
      await screen.findByTestId('saved-mapping-IE000J80JTL1');

      const exchanges = screen.getByTestId('preferred-exchanges');
      await waitFor(() => expect((exchanges as HTMLInputElement).value).toBe('XAMS'));
      await user.clear(exchanges);
      await user.type(exchanges, 'XETR, XAMS');
      await user.click(screen.getByTestId('save-preferred-exchanges'));

      await waitFor(() => {
        expect(host.savedMapping?.fieldMappings?.['degiro-importer::preferredExchanges']).toEqual([
          'XETR',
          'XAMS',
        ]);
      });
      expect(host.savedMapping?.symbolMappings['degiro-importer::IE000J80JTL1']).toBeDefined();

      const forget = screen.getByTestId('forget-all-mappings');
      await waitFor(() => expect((forget as HTMLButtonElement).disabled).toBe(false));
      await user.click(forget);
      await user.click(screen.getByTestId('confirm-forget-all-mappings'));

      await waitFor(() => {
        expect(Object.keys(host.savedMapping?.symbolMappings ?? {})).toEqual([
          'revolut-importer::SYNC',
        ]);
        expect(screen.getByTestId('saved-mappings-empty').textContent).toContain(
          'No remembered mappings for this account.',
        );
      });
    } finally {
      reader.restore();
    }
  });

  it('updates a wizard symbol resolution when a mapping for the current statement is changed', async () => {
    const host = createFakeHost({
      searchResults: {
        ...DEFAULT_SEARCH_RESULTS,
        // Direct provider-symbol lookup for the stale mapping finds nothing;
        // the ISIN broad search still returns the correct VWCE listing.
        IE00B3RBWM25: DEFAULT_SEARCH_RESULTS.IE00B3RBWM25,
      },
      importMapping: {
        accountId: 'acct-1',
        fieldMappings: {},
        activityMappings: {},
        accountMappings: {},
        symbolMappings: {
          'degiro-importer::IE00B3RBWM25': savedIdentity({
            symbol: 'OUTDATED',
            exchangeMic: 'XETR',
            providerId: 'old-provider',
          }),
          'degiro-importer::IE00B4L5Y983': savedIdentity({
            symbol: 'IWDA',
            exchangeMic: 'XAMS',
            providerId: 'wf-iwda',
          }),
        },
      },
    });
    const { user, reader } = renderPage(host);

    try {
      await uploadAndSelectAccount(user);
      expect(await screen.findByText(/remembered mapping belongs to this account/i)).toBeTruthy();
      const continueButton = screen.getByTestId('mapping-continue') as HTMLButtonElement;
      expect(continueButton.disabled).toBe(true);

      await user.click(screen.getByTestId('manage-mappings-settings'));
      expect(await screen.findByTestId('mappings-settings-panel')).toBeTruthy();
      await screen.findByTestId('saved-mapping-IE00B3RBWM25');

      await user.click(screen.getByTestId('change-saved-mapping-IE00B3RBWM25'));
      await screen.findByTestId('saved-mapping-result-IE00B3RBWM25-0');
      await user.click(screen.getByTestId('saved-mapping-result-IE00B3RBWM25-0'));

      await waitFor(() => {
        expect(continueButton.disabled).toBe(false);
        expect(screen.getByTestId('symbol-row-IE00B3RBWM25').textContent).toContain('VWCE');
        expect(screen.getByTestId('symbol-row-IE00B3RBWM25').textContent).toContain('XETR');
        expect(host.savedMapping?.symbolMappings['degiro-importer::IE00B3RBWM25']).toContain(
          'VWCE',
        );
      });
    } finally {
      reader.restore();
    }
  });

  it('returns a statement symbol to pending when its mapping is removed from the panel', async () => {
    const host = createFakeHost({
      searchResults: DEFAULT_SEARCH_RESULTS,
      importMapping: {
        accountId: 'acct-1',
        fieldMappings: {},
        activityMappings: {},
        accountMappings: {},
        symbolMappings: {
          'degiro-importer::IE00B3RBWM25': savedIdentity({
            symbol: 'VWCE',
            exchangeMic: 'XETR',
            providerId: 'wf-vwce',
            quoteCcy: 'EUR',
          }),
          'degiro-importer::IE00B4L5Y983': savedIdentity({
            symbol: 'IWDA',
            exchangeMic: 'XAMS',
            providerId: 'wf-iwda',
            quoteCcy: 'EUR',
          }),
        },
      },
    });
    const { user, reader } = renderPage(host);

    try {
      await uploadAndSelectAccount(user);
      const continueButton = (await screen.findByTestId('mapping-continue')) as HTMLButtonElement;
      await waitFor(() => expect(continueButton.disabled).toBe(false));

      await user.click(screen.getByTestId('manage-mappings-settings'));
      await screen.findByTestId('saved-mapping-IE00B4L5Y983');
      await user.click(screen.getByTestId('remove-saved-mapping-IE00B4L5Y983'));
      await user.click(screen.getByTestId('confirm-remove-saved-mapping-IE00B4L5Y983'));

      await waitFor(() => {
        expect(continueButton.disabled).toBe(true);
        const row = screen.getByTestId('symbol-row-IE00B4L5Y983');
        expect(within(row).getByText('Pending')).toBeTruthy();
        expect(host.savedMapping?.symbolMappings['degiro-importer::IE00B4L5Y983']).toBeUndefined();
        expect(host.savedMapping?.symbolMappings['degiro-importer::IE00B3RBWM25']).toContain(
          'VWCE',
        );
      });
    } finally {
      reader.restore();
    }
  });
});
