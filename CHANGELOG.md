# Changelog

Changes that affect users or maintainers are recorded here. Release-specific
notes live under [`docs/releases/`](docs/releases/).

## 1.9.0 — 2026-12-29

- Changed: the addon now has its own ID, `degiro-statement-importer`, and is named **DEGIRO Statement Importer**. It no longer replaces shuisman's `degiro-importer` when installed. Because the ID changed, 1.9.0 installs alongside version 1.8.0 or earlier instead of updating it: install the new addon, then remove the old one. Remembered mappings, preferred exchanges, and duplicate detection keep working.
- Fixed: CSV lines with fewer than 12 fields, or with more fields than the header, are now listed in the review step with their line number, field count, and reason. They count as invalid rows and block the import until you correct or ignore them in the review step, without editing the CSV; previously short lines were left out and extra fields were ignored without notice.
- Fixed: an unclosed quote in one line no longer takes the lines after it with it.
- Changed: attribution now states plainly that this is a separate addon based on shuisman/degiro-importer.

## 1.8.0 — 2026-12-22

- Changed: modernized the addon manifest and runtime contract for Wealthfolio 3.12.0. The manifest now declares `sdkVersion` and `minWealthfolioVersion` 3.12.0, `enabled: true`, a durable root route (`contributes.routes` id `degiro-importer`), and a matching sidebar link (`contributes.links.sidebar`), while keeping the existing account, activity, and market-data permissions.
- Changed: removed the legacy baseline `ui` permission, synchronized `hostDependencies` and `package.json` peer dependencies with the SDK 3.12 `HOST_DEPENDENCIES`, and updated development tooling to the 3.12 release line.
- Changed: the runtime now uses route id `degiro-importer` and the modern `/addons/degiro-importer` namespace. Runtime sidebar and route registration are retained for compatibility with host deduplication, and the supported `render` callback route model is unchanged.
- Changed: pinned the integration host image to Wealthfolio 3.12.0 and updated manifest validation, tests, and documentation for the new contract.
- Fixed: adapted the UI account selector to the SDK 3.12 callback signature without changing selection behavior.
- No change to DEGIRO parsing, mapping, validation, reconciliation, or import logic.

## 1.7.0 — 2026-12-22

- Added: an always-available **Mappings & settings** panel on every step, including before upload. It shows all remembered mappings for the selected account and supports search/replace, individual removal, preferred exchanges, and forget-all while staying in sync with the mapping wizard.
- Added: per-source search sequencing and cancellation, load-error retry, account-switch/Back/Reset/bulk-accept race protection, focus/accessibility improvements, and expanded UI tests.
- Fixed: full-history re-imports no longer duplicate activities when a saved mapping resolves an ISIN to a different listing symbol. Matching now uses persisted importer metadata, sibling source identity, and a guarded fallback for legacy rows, while rejecting conflicting identities and reporting cross-symbol extra copies.
- Fixed: mapping preview matches import behavior, re-entering mapping re-verifies remembered mappings, failed saves remain retryable, and voided activities suppress re-import.
- Changed: voided activities are excluded from extra-copy reporting but continue to suppress re-import.

## 1.6.1 — 2026-09-27

- Fixed: clearing remembered mappings now waits for every in-flight mapping
  update, verifies the saved account mapping document, and reports a failure
  instead of presenting a false successful reset.
- Fixed: import failures now identify safe host categories such as an
  unavailable destination account or validation field, without exposing
  statement values or retrying an ambiguous write.

## 1.6.0 — 2026-09-26

- Changed: security search is broad (ISIN/ticker, related tickers and names)
  and listings are ranked by instrument, then traded currency, then preferred
  exchanges. "Accept suggested listings" replaces the single-result bulk
  action and only takes a same-instrument listing in the traded currency that
  is strictly first on exchange preference.
- Added: a free-text search per security, richer result details (exchange,
  MIC, currency, name), and changing a confirmed mapping.
- Added: preferred exchanges, editable and saved per account.
- Added: "Forget remembered mappings" for the selected account.
- Fixed: remembered euro listings were reported as stale because they were
  re-verified against a search that only returns the primary listing.

## 1.5.1 — 2026-09-25

- Fixed: same-day repeats of cash-type activities (e.g. equal dividend tax on
  two securities) were still collapsed, because Wealthfolio ignores the
  security for deposits, withdrawals, fees, taxes and credits.
- Fixed: cash-type rows carrying an ISIN no longer trigger security creation.
- Changed: trades are matched against the account on quantity rather than
  trade value, so copies stored with a different unit price still match.

## 1.5.0 — 2026-09-25

- Fixed: re-importing a full DEGIRO history added duplicate dividends and
  trades. Activities are now matched against the destination account on type,
  day, currency and value before writing, independent of source row numbers
  and of whether the security existed at the earlier import.
- Fixed: activities for a security Wealthfolio did not know yet were stored
  without a security (Wealthfolio 3.6.1's import endpoint never creates
  assets). The importer now seeds the security through `activities.saveMany`
  and links the remaining activities to it; it never imports an instrument
  activity without its security. Adds the `activities.saveMany` permission.
- Fixed: repeated identical same-day activities (e.g. three equal dividend
  credits) were collapsed into one by Wealthfolio's import duplicate key. The
  2nd and later copies now carry a numbered comment and are all imported.
- Fixed: the activity that seeds a new security no longer passes DEGIRO's
  trade-currency-per-EUR rate as Wealthfolio's `fxRate`, which booked foreign
  trades' cash in EUR at the inverse rate.
- Added: an _Already in Wealthfolio_ section in the reconcile step with new /
  already-present counts and lists of extra copies and unlinked activities
  already on the account.
- Changed: review and reconcile show the mapped ticker and exchange, with the
  product name and ISIN, instead of the ISIN alone.

## 1.4.0 — 2026-09-15

- Added: fix problem rows in the review step instead of editing the CSV. Any
  row expands into per-row controls to edit its source values (with a live
  preview of the resulting outcome) or ignore it. Ignored rows are accounted as
  `user-ignored` skips so row conservation still holds; activities built from
  edited rows carry a warning, and the reconcile step summarizes every change
  before acknowledgement. Overrides are never written back to the source file.
- Added: `Inkomsten uit Securities Lending` rows are classified as INTEREST.
  They previously blocked the import as unrecognized.
- Added: `tests/fixtures/degiro-realistic-statement.csv`, a 200-row synthetic
  statement with a golden test asserting outcome counts, per-ledger balance
  integrity, and fingerprint stability.
- Fixed: three order-group mapping paths could leave a row with no outcome,
  breaking row conservation and hiding the row from review — an orphan group
  dropped accrued-interest rows, a zero-quantity group dropped fee/FX/tax/
  accrued rows, and a positive in-group `Transactiebelasting` row was dropped
  entirely. Group mapping now exits through a single guard that accounts for
  every input row.

## 1.2.7

- Added a strongly masked, instrument-bearing account-statement fixture and
  disposable-host E2E proof for mapping, `activities.import`, persistence, and
  duplicate re-import.
- CI now builds the current declared add-on archive and runs the browser E2E
  suite against the pinned Wealthfolio 3.6.1 host.

## 1.3.0 — 2026-08-03

- Fixed: large DEGIRO statements (>=200 activities) failing at the final
  submit step. The host import call is now chunked (default 100/ chunk);
  per-chunk failures surface as per-row failures instead of a fatal; only a
  complete host outage is fatal. Privacy-safe: counts only in any log
  surface.
- Fixed: the add-on's `api.activities.import(...)` call was being rewritten
  by the 3.6.1 host sandbox's `es-module-lexer` rewriter into a
  `globalThis.__wealthfolioImport(...)` call, which the host then rejected as
  an unknown method. The add-on now dispatches via `Reflect.get` so the
  `import` identifier is not in the call position of the minified bundle.
  The 3.6.1 host image SHA is recorded in the source.
- Added: a 250-row synthetic cash fixture and a disposable-host Playwright
  test exercising the chunked-import path end-to-end against the real
  Wealthfolio 3.6.1 host.

## 1.2.7

- Added a strongly masked, instrument-bearing account-statement fixture and
  disposable-host E2E proof for mapping, `activities.import`, persistence, and
  duplicate re-import.
- CI now builds the current declared add-on archive and runs the browser E2E
  suite against the pinned Wealthfolio 3.6.1 host.

## 1.2.4

- Made stale remembered mappings visible, replaceable, and safely removable
  within the selected account.
- Added a return-to-mapping recovery path after a host-level bulk-write
  rejection, without automatic partial retries.

## 1.2.3

- Added bulk confirmation for unambiguous security mappings, represents
  accrued-interest settlements as cash activity, and preserves checked host
  activities through import.
- Removed the release self-attestation artifact; release publication now relies
  on reproducible public validation and package checks.

## 1.2.2

- Restored the runtime sidebar entry and `/addon/degiro-importer` route required
  by the Wealthfolio 3.6.1 host. This makes the importer visible and reachable
  after installation.

## 1.2.1

- Same as 1.2.0 (the v1.2.0 tag was burned: its release workflow failed on an
  attestation-version mismatch before any artifact was published).

## 1.2.0

- Manifest-declared sidebar navigation (`contributes.links.sidebar`); runtime
  registers only the route renderer whose id matches the manifest route id.
- Host dependencies derived from the SDK `HOST_DEPENDENCIES` map (single source
  of truth across Vite externals, manifest, and peer dependencies).
- Source-level sandbox-contract scan rejecting browser storage and direct
  networking APIs.
- `@wealthfolio/addon-sdk` dev dependency pinned to `~3.6.1`.
- No change to import parsing semantics.

## 1.1.0

- Public-safe synthetic fixtures and local-only real-statement acceptance.
- Account-scoped symbol mapping review and duplicate-safe imports.
- Deterministic versioned ZIP packaging, checksums, privacy scanning, and
  tag-based release validation.
