# Wealthfolio integration contract

This addon targets Wealthfolio 3.12.0 and the 3.12 addon SDK contract.

## Host capabilities used

The manifest declares `enabled: true`, the durable root route
`contributes.routes` with id `degiro-statement-importer` (no `path`, mounted by
the host at `/addons/degiro-statement-importer`), and the matching sidebar link
`contributes.links.sidebar` (id and route `degiro-statement-importer`, label
`DEGIRO Statement Importer`, icon `files`, order `100`). These contributions are
ingested by the host without executing addon code.

The runtime keeps `ctx.sidebar.addItem(...)` and
`ctx.router.add({ id, path, render })`, with id `degiro-statement-importer` and
path `/addons/degiro-statement-importer`, for compatibility; Wealthfolio 3.12
deduplicates the durable manifest sidebar entry against the runtime
registration. The addon uses the supported `render` callback route model, with
cleanup of the runtime navigation item and addon state on disable.

Saved mappings, preferred exchanges, and activity metadata are stored under the
separate, fixed namespace `degiro-importer` (`IMPORTER_ID` in
`src/wealthfolio/types.ts`), the addon ID used up to 1.8.0. It must not follow
the manifest ID, or data from earlier releases is no longer recognised.

Other host capabilities:

- account enumeration for destination selection;
- activity lookup and import checks for duplicate safety;
- account-scoped import mapping persistence;
- market-data search for user-reviewed instrument identities;
- reviewed activity import through `activities.import` after validation and
  reconciliation;
- bulk activity writes (`activities.saveMany`) only to create a security the
  host does not know yet: the import endpoint does not create assets, so one
  activity per new security is written through the bulk path, which creates
  the asset.

The manifest declares the `accounts`, `activities`, and `market-data`
permissions and the purpose of each one. The legacy baseline `ui` permission
is omitted: sidebar, router, and lifecycle capabilities are baseline host
functionality in 3.12. Host dependencies are externalized according to
`manifest.json` and must exactly match the SDK's `HOST_DEPENDENCIES`; parser
dependencies are bundled into the release runtime closure.

## Compatibility policy

The supported host baseline is Wealthfolio 3.12.0. Its sandboxed SDK provides
manifest-declared durable routes and sidebar links while continuing to support
runtime sidebar registration and the `render` callback route model. A change
to addon routes, permission names, activity payloads, or host dependency
behavior requires an explicit compatibility review and release-note entry.

This file describes the integration boundary for contributors. It is not a
replacement for Wealthfolio's official addon documentation.
