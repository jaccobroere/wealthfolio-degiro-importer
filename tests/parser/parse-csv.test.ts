import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDegiroCsv, detectHeaderVariant } from '../../src/parser/parse-csv';

const FIXTURES = join(__dirname, '..', 'fixtures');

describe('parseDegiroCsv', () => {
  it('parses the 12-column Dutch upstream example fixture', () => {
    const content = readFileSync(join(FIXTURES, 'degiro-example.csv'), 'utf-8');
    const { rows, headerVariant, structuralErrors } = parseDegiroCsv(content);
    expect(headerVariant).toBe('dutch');
    expect(structuralErrors).toHaveLength(0);
    // The upstream example.csv has 14 data rows.
    expect(rows.length).toBe(14);
    // Spot-check the physical 12-column mapping via a known trade row (no value
    // assertions on money to keep this a structural test).
    const verkoop = rows.find((r) => r.description.startsWith('Verkoop'));
    expect(verkoop).toBeDefined();
    expect(verkoop!.orderId).not.toBe('');
    expect(verkoop!.changeCurrency).toBe('EUR');
  });

  it('parses the 12-column English header variant', () => {
    const en = [
      'Date,Time,Value date,Product,ISIN,Description,FX,Change,,Balance,,Order Id',
      '02-01-2026,09:00,02-01-2026,,,iDEAL deposit,,EUR,"1000,00",EUR,"1000,00",',
    ].join('\n');
    const { rows, headerVariant } = parseDegiroCsv(en);
    expect(headerVariant).toBe('english');
    expect(rows).toHaveLength(1);
    expect(rows[0].changeAmountRaw.replace(/"/g, '')).toBe('1000,00');
  });

  it('records structural errors for short rows instead of throwing', () => {
    const short = [
      'Datum,Tijd,Valutadatum,Product,ISIN,Omschrijving,FX,Mutatie,,Saldo,,Order Id',
      '02-01-2026,09:00,too,few,cols',
    ].join('\n');
    const { rows, structuralErrors } = parseDegiroCsv(short);
    expect(rows).toHaveLength(0);
    expect(structuralErrors.length).toBe(1);
    expect(structuralErrors[0].fieldCount).toBe(5);
  });

  describe('malformed lines', () => {
    const HEADER = 'Datum,Tijd,Valutadatum,Product,ISIN,Omschrijving,FX,Mutatie,,Saldo,,Order Id';
    const deposit = (day: string) =>
      `${day}-01-2026,09:00,${day}-01-2026,,,iDEAL storting,,EUR,"10,00",EUR,"10,00",`;

    it('reports file line numbers, counting blank lines and multi-line fields', () => {
      const { rows, structuralErrors } = parseDegiroCsv(
        [
          '', // 1
          HEADER, // 2
          deposit('02'), // 3
          '', // 4
          'too,short', // 5
          deposit('03').replace('iDEAL storting', '"iDEAL\nstorting"'), // 6-7
          'x', // 8
        ].join('\n'),
      );
      expect(rows.map((r) => r.rowIndex)).toEqual([1, 2]);
      expect(structuralErrors).toMatchObject([
        {
          row: { rowIndex: 3, date: 'too', time: 'short', orderId: '' },
          lineNumber: 5,
          precedingRowIndex: 1,
          fieldCount: 2,
          reason: 'expected 12 fields, got 2',
          text: 'too,short',
        },
        {
          row: { rowIndex: 4, date: 'x' },
          lineNumber: 8,
          precedingRowIndex: 2,
          fieldCount: 1,
          reason: 'expected 12 fields, got 1',
          text: 'x',
        },
      ]);
    });

    it('keeps the rows after an unclosed quote', () => {
      const { rows, structuralErrors } = parseDegiroCsv(
        [
          HEADER,
          deposit('02'),
          '03-01-2026,09:00,03-01-2026,,,"unclosed',
          deposit('04'),
          deposit('05'),
        ].join('\n'),
      );
      expect(rows.map((r) => r.date)).toEqual(['02-01-2026', '04-01-2026', '05-01-2026']);
      expect(structuralErrors.map((e) => [e.lineNumber, e.fieldCount])).toEqual([[3, 6]]);
    });

    it('prefills the change amount only when a balance currency follows it', () => {
      const start = '02-01-2026,09:00,02-01-2026,,,iDEAL storting,,EUR';
      const amounts = parseDegiroCsv(
        [
          HEADER,
          `${start},"10,50",EUR,"10,50"`, // only the order id is missing
          `${start},10,50`, // unquoted decimal comma
          `${start},"10,50"`, // may be cut off
        ].join('\n'),
      ).structuralErrors.map((e) => e.row.changeAmountRaw);
      expect(amounts).toEqual(['10,50', '', '']);
    });

    it.each([
      ['CRLF', [HEADER, deposit('02'), 'too,short'].join('\r\n')],
      ['mixed', `${HEADER}\n${deposit('02')}\r\ntoo,short\r\n`],
    ])('counts lines correctly with %s line endings', (_name, csv) => {
      expect(parseDegiroCsv(csv).structuralErrors.map((e) => e.lineNumber)).toEqual([3]);
    });

    it('reports lines with more fields than the header, even when the last is empty', () => {
      const shifted = '02-01-2026,09:00,02-01-2026,,,iDEAL storting,,EUR,1,20,EUR,"10,00",';
      const { rows, structuralErrors } = parseDegiroCsv(
        [HEADER, shifted, `${shifted}order-1`].join('\n'),
      );
      expect(rows).toEqual([]);
      expect(structuralErrors.map((e) => e.reason)).toEqual([
        'expected 12 fields, got 13',
        'expected 12 fields, got 13',
      ]);
      // Neither the split amount nor a shifted order id is offered.
      for (const { row } of structuralErrors) {
        expect(row).toMatchObject({ changeAmountRaw: '', orderId: '' });
      }
    });

    it('accepts extra empty columns that the header has too', () => {
      const { rows, structuralErrors } = parseDegiroCsv(
        [`${HEADER},,`, `${deposit('02')},,`].join('\n'),
      );
      expect(rows).toHaveLength(1);
      expect(structuralErrors).toEqual([]);
    });

    it('does not renumber the well-formed rows around a malformed line', () => {
      const clean = parseDegiroCsv([HEADER, deposit('02'), deposit('03')].join('\n'));
      const broken = parseDegiroCsv(
        [HEADER, 'too,short', deposit('02'), 'x', deposit('03')].join('\n'),
      );
      expect(broken.rows).toEqual(clean.rows);
      expect(broken.structuralErrors.map((e) => e.row.rowIndex)).toEqual([3, 4]);
    });

    it('does not report blank, whitespace-only, or commas-only lines', () => {
      const { rows, structuralErrors } = parseDegiroCsv(
        `${[HEADER, deposit('02'), '', '   ', ',,,', ',,,,,,,,,,,', '', ''].join('\r\n')}`,
      );
      expect(rows).toHaveLength(1);
      expect(structuralErrors).toEqual([]);
    });

    it('returns every line as an error when all are malformed', () => {
      const { rows, structuralErrors } = parseDegiroCsv([HEADER, 'a,b', 'c', 'd,e,f'].join('\n'));
      expect(rows).toEqual([]);
      expect(structuralErrors.map((e) => [e.row.rowIndex, e.lineNumber, e.fieldCount])).toEqual([
        [1, 2, 2],
        [2, 3, 1],
        [3, 4, 3],
      ]);
    });
  });

  it('throws on an unrecognized header', () => {
    expect(() => parseDegiroCsv('a,b,c\n1,2,3')).toThrow();
  });

  it('strips a UTF-8 BOM', () => {
    const bom =
      '\uFEFF' +
      [
        'Datum,Tijd,Valutadatum,Product,ISIN,Omschrijving,FX,Mutatie,,Saldo,,Order Id',
        '02-01-2026,09:00,02-01-2026,,,iDEAL storting,,EUR,"1000,00",EUR,"1000,00",',
      ].join('\n');
    const { rows, headerVariant } = parseDegiroCsv(bom);
    expect(headerVariant).toBe('dutch');
    expect(rows).toHaveLength(1);
  });
});

describe('detectHeaderVariant', () => {
  it('recognizes Dutch and English headers', () => {
    expect(
      detectHeaderVariant(
        'Datum,Tijd,Valutadatum,Product,ISIN,Omschrijving,FX,Mutatie,,Saldo,,Order Id'.split(','),
      ),
    ).toBe('dutch');
    expect(
      detectHeaderVariant(
        'Date,Time,Value date,Product,ISIN,Description,FX,Change,,Balance,,Order Id'.split(','),
      ),
    ).toBe('english');
  });
  it('rejects unknown headers', () => {
    expect(detectHeaderVariant('foo,bar,baz'.split(','))).toBeNull();
  });
});
