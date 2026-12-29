/**
 * Wealthfolio 3.12 sandbox addon entry.
 *
 * Targets the published `@wealthfolio/addon-sdk` 3.12.0. The manifest declares
 * the durable root route (`contributes.routes` id `degiro-statement-importer`,
 * mounted by the host under `/addons/<addon-id>`) and its sidebar link
 * (`contributes.links.sidebar`). The host keeps that route and sidebar entry
 * available without executing addon code.
 *
 * Runtime registration is retained for compatibility: `ctx.sidebar.addItem`
 * and `ctx.router.add({ id, path, render })` register the same importer entry
 * and route, and the 3.12 host deduplicates durable manifest sidebar entries.
 * This addon keeps the `render` callback route model, which 3.12 still
 * supports, and targets the modern `/addons/<addon-id>` route namespace.
 *
 * Contract (verified against `@wealthfolio/addon-sdk` 3.12.0, see
 * `docs/SDK-CONTRACT.md`):
 * - `ctx.sidebar.addItem(...)` and `ctx.router.add({ id, path, render })`
 *   register the visible importer entry and its sandboxed route.
 * - Create ONE React root via `createRoot(root)` (from `react-dom/client`),
 *   reuse it across renders, unmount in `ctx.onDisable()`.
 * - `onRendered`: the iframe host may include this acknowledgement callback in
 *   the runtime context, although it is intentionally absent from the public
 *   SDK type (`AddonRouteRenderContext` exposes only `root` and `location`).
 *   Calling it acknowledges route completion and is retained defensively;
 *   keep it isolated and re-verify against the host if the SDK changes. See
 *   `docs/SDK-CONTRACT.md`.
 * - No React-DOM global, no React-Router hooks (router context is unavailable
 *   in the sandbox); `location` is forwarded as a prop.
 */
import { createRoot, type Root } from 'react-dom/client';

import type { AddonContext, AddonRouteRenderContext } from '@wealthfolio/addon-sdk';

import { ImporterPage } from './pages/importer-page';

const ROUTE_ID = 'degiro-statement-importer';
/** Modern host namespace: `/addons/<addon-id>` with the manifest root route. */
const ROUTE_PATH = '/addons/degiro-statement-importer';

export function enable(ctx: AddonContext): void {
  // Function-local per-enable state. Each `enable` starts fresh, so no
  // module-scoped mutable state, no double-enable guard, and no test-only
  // reset helper is needed.
  let root: Root | null = null;
  let sidebarRemoved = false;
  const sidebarItem = ctx.sidebar.addItem({
    id: 'degiro-statement-importer',
    label: 'DEGIRO Statement Importer',
    icon: 'files',
    route: ROUTE_PATH,
    order: 100,
  });

  ctx.router.add({
    id: ROUTE_ID,
    path: ROUTE_PATH,
    render: ({ root: routeRoot, location, ...hostContext }: AddonRouteRenderContext) => {
      // Create one React root lazily and reuse it across renders.
      if (root === null) {
        root = createRoot(routeRoot);
      }
      root.render(<ImporterPage ctx={ctx} location={location} />);
      // Undocumented host acknowledgement callback (see file header).
      const onRendered = (hostContext as { onRendered?: unknown }).onRendered;
      if (typeof onRendered === 'function') {
        onRendered();
      }
    },
  });

  ctx.onDisable(() => {
    if (!sidebarRemoved) {
      sidebarItem.remove();
      sidebarRemoved = true;
    }
    // Unmount the React root exactly once.
    if (root !== null) {
      root.unmount();
      root = null;
    }
  });
}
