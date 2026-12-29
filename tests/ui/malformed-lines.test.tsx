/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { ImporterPage } from '../../src/pages/importer-page';
import { createFakeHost } from '../wealthfolio/fake-host';
import {
  cleanupUi,
  createAddonContext,
  installFileReaderMock,
  installPointerCaptureMock,
} from './helpers';

const HEADER = 'Datum,Tijd,Valutadatum,Product,ISIN,Omschrijving,FX,Mutatie,,Saldo,,Order Id';
const DEPOSIT = '02-01-2026,10:00,02-01-2026,,,iDEAL storting,,EUR,"1000,00",EUR,"1000,00",';
const FEE = '03-01-2026,07:00,03-01-2026,,,Flatex Interest,,EUR,"-0,41",EUR,"999,59",';

const MIXED_CSV = [HEADER, DEPOSIT, '', 'SYNTHETIC-SECRET,truncated', FEE, '', ''].join('\n');
const ALL_MALFORMED_CSV = [HEADER, 'SYNTHETIC-SECRET,a', 'b', 'c,d,e'].join('\n');

let restoreFileReader = () => {};

/** Drive the wizard to the review step for one CSV. */
async function renderToReview(csv: string) {
  const host = createFakeHost();
  const user = userEvent.setup();
  restoreFileReader = installFileReaderMock(csv).restore;
  installPointerCaptureMock();
  render(
    <ImporterPage
      ctx={createAddonContext(host.api)}
      location={{
        pathname: '/addons/degiro-statement-importer',
        search: '',
        hash: '',
        params: {},
      }}
    />,
  );
  await user.upload(
    await screen.findByTestId('file-input'),
    new File([csv], 'statement.csv', { type: 'text/csv' }),
  );
  await user.click(await screen.findByTestId('account-select-trigger'));
  await user.click(await screen.findByRole('option', { name: /DEGIRO.*EUR/i }));
  await user.click(await screen.findByTestId('mapping-continue'));
  await screen.findByTestId('review-continue');
  return { host, user };
}

/** Continue to reconciliation, acknowledge, and return the Import button. */
async function acknowledge(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByTestId('review-continue'));
  await user.click(await screen.findByTestId('acknowledge-checkbox'));
  return screen.getByTestId('import-button') as HTMLButtonElement;
}

function expandLine(user: ReturnType<typeof userEvent.setup>, line: number) {
  return user.click(
    screen.getByRole('button', { name: `Reviewer actions for source row Line ${line}` }),
  );
}

describe('review step — malformed CSV lines', () => {
  afterEach(() => {
    cleanupUi();
    restoreFileReader();
    vi.restoreAllMocks();
  });

  it('lists the line in file order with its number, field count and reason', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level),
    );
    const { user } = await renderToReview(MIXED_CSV);

    const rows = screen.getAllByTestId(/^review-row-\d+$/).map((row) => row.textContent ?? '');
    expect(rows).toHaveLength(3);
    expect(rows[1]).toContain('Line 4');
    expect(rows[1]).toContain('expected 12 fields, got 2');
    expect(screen.getByText('Fatal/invalid: 1')).toBeTruthy();
    expect(screen.getByText('1 blocking row(s) present.')).toBeTruthy();

    // The line itself is shown only once the reviewer opens it, and never logged.
    expect(document.body.textContent).not.toContain('SYNTHETIC-SECRET');
    await expandLine(user, 4);
    expect(screen.getByTestId('malformed-text-4').textContent).toBe('SYNTHETIC-SECRET,truncated');
    expect(JSON.stringify(logs.flatMap((spy) => spy.mock.calls))).not.toContain('SYNTHETIC-SECRET');
  });

  it('blocks the import until the line is excluded', async () => {
    const { host, user } = await renderToReview(MIXED_CSV);

    expect((await acknowledge(user)).disabled).toBe(true);
    expect(screen.getAllByText('1 invalid row(s)').length).toBeGreaterThan(0);

    await user.click(screen.getByTestId('reconcile-back'));
    await expandLine(user, 4);
    await user.click(screen.getByTestId('row-ignore-3'));
    await waitFor(() => expect(screen.getByText('Fatal/invalid: 0')).toBeTruthy());
    expect(screen.getByText('Skips: 1')).toBeTruthy();
    expect(screen.getByTestId('override-summary').textContent).toContain('1 row changed by you');

    const importButton = await acknowledge(user);
    expect(screen.getByTestId('override-audit').textContent).toContain('1 row(s) ignored');
    expect(importButton.disabled).toBe(false);
    await user.click(importButton);
    await screen.findByText('2 activity(ies) created successfully.');
    expect(host.storedActivities).toHaveLength(2);
  });

  it('blocks again when an excluded line is restored', async () => {
    const { user } = await renderToReview(MIXED_CSV);
    await expandLine(user, 4);
    await user.click(screen.getByTestId('row-ignore-3'));
    await waitFor(() => expect(screen.getByText('Fatal/invalid: 0')).toBeTruthy());

    await user.click(screen.getByTestId('row-restore-3'));
    await waitFor(() => expect(screen.getByText('Fatal/invalid: 1')).toBeTruthy());
    expect(screen.queryByTestId('override-summary')).toBeNull();
  });

  it('lets the reviewer correct the line in place and import it', async () => {
    const { host, user } = await renderToReview(MIXED_CSV);
    await expandLine(user, 4);
    await user.click(screen.getByTestId('row-edit-3'));
    for (const [field, value] of [
      ['date', '02-01-2026'],
      ['time', '11:00'],
      ['description', 'iDEAL storting'],
      ['changeCurrency', 'EUR'],
      ['changeAmountRaw', '25,00'],
    ]) {
      const input = screen.getByTestId(`row-field-3-${field}`);
      await user.clear(input);
      await user.type(input, value);
    }
    await waitFor(() =>
      expect(screen.getByTestId('row-preview-3').textContent).toContain('Recognized as DEPOSIT'),
    );
    await user.click(screen.getByTestId('row-apply-3'));
    await waitFor(() => expect(screen.getByText('Fatal/invalid: 0')).toBeTruthy());

    // The corrected line stays in its place, still labelled by line number.
    const rows = screen.getAllByTestId(/^review-row-\d+$/).map((row) => row.textContent ?? '');
    expect(rows[1]).toContain('Line 4');
    expect(rows[1]).toContain('Edited');

    const importButton = await acknowledge(user);
    expect(importButton.disabled).toBe(false);
    await user.click(importButton);
    await screen.findByText('3 activity(ies) created successfully.');
    expect(host.storedActivities).toHaveLength(3);
  });

  it('accepts a line whose shown values are already right', async () => {
    const { user } = await renderToReview([HEADER, DEPOSIT.slice(0, -1)].join('\n'));
    await expandLine(user, 2);
    await user.click(screen.getByTestId('row-edit-1'));
    await user.click(screen.getByTestId('row-apply-1'));
    await waitFor(() => expect(screen.getByText('Fatal/invalid: 0')).toBeTruthy());
    expect(screen.getByText('Accepted as shown')).toBeTruthy();
  });

  it('shows every line and blocks when the whole file is malformed', async () => {
    const { host, user } = await renderToReview(ALL_MALFORMED_CSV);

    expect(screen.getByText('Fatal/invalid: 3')).toBeTruthy();
    const rows = screen.getAllByTestId(/^review-row-\d+$/).map((row) => row.textContent ?? '');
    expect(rows.map((text) => /Line \d+/.exec(text)?.[0])).toEqual(['Line 2', 'Line 3', 'Line 4']);

    expect((await acknowledge(user)).disabled).toBe(true);
    expect(screen.getAllByText('3 invalid row(s)').length).toBeGreaterThan(0);
    expect(host.importCalls).toHaveLength(0);
  });
});
