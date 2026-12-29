/**
 * DEGIRO account-statement CSV parser.
 *
 * Pure core: no React, no `Wealthfolio addon SDK`. Uses `papaparse` for
 * standards-compliant quoting/delimiter mechanics, then validates the strict
 * 12-column physical layout and the Dutch/English header aliases before mapping
 * fields positionally (the export has duplicate/unlabelled headers, so header
 * indexing is unreliable).
 */

import Papa from 'papaparse';
import { DegiroRow, FIELD_COUNT, HEADER_ALIASES } from '../domain/degiro-row';

export class DegiroCsvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DegiroCsvError';
  }
}

export interface ParsedCsv {
  rows: DegiroRow[];
  /** The detected header variant ('dutch' | 'english'). */
  headerVariant: 'dutch' | 'english';
  /** Data lines that could not be read as rows, in file order. */
  structuralErrors: StructuralError[];
}

/** A malformed data line, with what the reviewer needs to resolve it. */
export interface StructuralError {
  /**
   * The fields that are present, by position, as a starting point for a
   * correction. Its `rowIndex` is allocated after the last well-formed row, so a
   * malformed line never renumbers the other rows (their numbers are part of the
   * activity fingerprints).
   */
  row: DegiroRow;
  /** 1-based line number in the file, counting the header and blank lines. */
  lineNumber: number;
  /** `rowIndex` of the well-formed row before this line (0 when none). */
  precedingRowIndex: number;
  fieldCount: number;
  /** Contains counts only, never values. */
  reason: string;
  /** The line as it is in the file. For the expanded review row only. */
  text: string;
}

/** Tolerant field accessor for a raw CSV record (may be short). */
function cell(fields: string[], i: number): string {
  return (fields[i] ?? '').trim();
}

const LINE_BREAK = /\r\n|\r|\n/;

/** Whether a record holds no data at all (a blank or commas-only line). */
function isBlank(fields: string[]): boolean {
  return fields.every((f) => f.trim() === '');
}

/**
 * Physical lines a record occupies: quoted fields may contain line breaks. A
 * trailing `\r` is the rest of a CRLF in a file with mixed line endings.
 */
function lineSpan(fields: string[]): number {
  return fields.reduce((n, f) => n + (f.match(/\r\n|\r(?!$)|\n/g)?.length ?? 0), 1);
}

/** Map a record's fields to a row by position. */
function toRow(fields: string[], rowIndex: number): DegiroRow {
  return {
    rowIndex,
    date: cell(fields, 0),
    time: cell(fields, 1),
    valueDate: cell(fields, 2),
    product: cell(fields, 3),
    isin: cell(fields, 4),
    description: cell(fields, 5),
    fxRaw: cell(fields, 6),
    changeCurrency: cell(fields, 7),
    changeAmountRaw: fields[8] ?? '',
    balanceCurrency: cell(fields, 9),
    balanceAmountRaw: fields[10] ?? '',
    orderId: cell(fields, 11),
  };
}

/**
 * Map a malformed line's fields to a row. The change amount is kept only when a
 * balance currency follows it; otherwise it may be cut off or split at its
 * decimal comma, and the reviewer has to enter it.
 */
function toPartialRow(fields: string[], rowIndex: number): DegiroRow {
  const row = toRow(fields, rowIndex);
  // Extra values shift the last columns, so the order id could be another value.
  if (fields.length > FIELD_COUNT) row.orderId = '';
  if (/^[A-Z]{3}$/.test(row.balanceCurrency)) return row;
  return { ...row, changeAmountRaw: '', balanceCurrency: '', balanceAmountRaw: '' };
}

/**
 * Parse DEGIRO account-statement CSV text into typed rows. Throws
 * `DegiroCsvError` if the header is missing or unrecognized. Malformed data
 * lines (missing or extra fields) are returned as `structuralErrors` rather than thrown, so the batch
 * can account for them as `invalid` outcomes.
 */
export function parseDegiroCsv(content: string): ParsedCsv {
  const text = content.replace(/^\uFEFF/, '');
  // Blank lines are kept here and skipped below, so that reported line numbers
  // match the user's file.
  const { data, meta } = Papa.parse<string[]>(text, { skipEmptyLines: false });
  const headerIndex = data.findIndex((fields) => !isBlank(fields));

  if (headerIndex === -1) {
    throw new DegiroCsvError('empty CSV: no header row');
  }

  const header = data[headerIndex].map((h) => h.trim());
  const headerVariant = detectHeaderVariant(header);
  if (!headerVariant) {
    throw new DegiroCsvError(
      `unrecognized DEGIRO header (got ${header.length} columns). Expected the 12-column Dutch or English account-statement header.`,
    );
  }

  const rows: DegiroRow[] = [];
  const malformed: { fields: string[]; lineNumber: number; precedingRowIndex: number }[] = [];
  const lines = text.split(LINE_BREAK);

  // `rowIndex` is 1-based among well-formed data rows so it is stable and
  // privacy-safe for provenance/fingerprints.
  function addRecord(fields: string[], lineNumber: number): void {
    if (isBlank(fields)) return;
    // More fields than the header means the columns may be shifted, for example by
    // an unquoted decimal comma. That holds even when the last field is empty,
    // because the order id often is.
    if (fields.length >= FIELD_COUNT && fields.length <= header.length) {
      rows.push(toRow(fields, rows.length + 1));
      return;
    }
    const span = lineSpan(fields);
    if (span === 1) {
      malformed.push({ fields, lineNumber, precedingRowIndex: rows.length });
      return;
    }
    // An unclosed quote swallows the lines after it. Read each line on its own,
    // so one broken line does not take well-formed rows with it.
    for (let n = lineNumber; n < lineNumber + span; n++) {
      const line = lines[n - 1] ?? '';
      const single = Papa.parse<string[]>(line, { delimiter: meta.delimiter }).data[0];
      if (single) addRecord(single, n);
    }
  }

  let nextLine = 1;
  data.forEach((fields, i) => {
    const lineNumber = nextLine;
    nextLine += lineSpan(fields);
    if (i > headerIndex) addRecord(fields, lineNumber);
  });

  const structuralErrors = malformed.map(({ fields, lineNumber, precedingRowIndex }, i) => ({
    row: toPartialRow(fields, rows.length + i + 1),
    lineNumber,
    precedingRowIndex,
    fieldCount: fields.length,
    reason: `expected ${FIELD_COUNT} fields, got ${fields.length}`,
    text: lines[lineNumber - 1] ?? '',
  }));
  return { rows, headerVariant, structuralErrors };
}

/**
 * Detect whether the header row matches the Dutch or English 12-column layout.
 * Returns `null` if it matches neither (which would block the import). Mapping
 * is positional, so the variant only needs to be recognized, not distinguished
 * precisely — but we return it for diagnostics.
 */
export function detectHeaderVariant(header: string[]): 'dutch' | 'english' | null {
  if (header.length < FIELD_COUNT) return null;
  const norm = header.map((h) => h.trim().toLowerCase());

  // Every labelled position must match one of its aliases.
  for (let i = 0; i < FIELD_COUNT; i++) {
    const aliases = HEADER_ALIASES[i];
    if (aliases.length === 0) continue; // unlabelled amount column
    if (!aliases.includes(norm[i])) return null;
  }

  return norm[5] === 'omschrijving' ? 'dutch' : 'english';
}
