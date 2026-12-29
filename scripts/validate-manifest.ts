import { readFileSync, readdirSync } from 'node:fs';
import { HOST_DEPENDENCIES } from '@wealthfolio/addon-sdk/host-dependencies';

type Manifest = {
  id: string;
  version: string;
  main: string;
  sdkVersion: string;
  minWealthfolioVersion: string;
  enabled?: boolean;
  contributes?: {
    routes?: Array<{ id: string; path?: string }>;
    links?: Record<string, Array<Record<string, unknown>>>;
  };
  hostDependencies: Record<string, string>;
  permissions: Array<{ category: string; functions: string[]; purpose: string }>;
};

const manifest = JSON.parse(readFileSync('manifest.json', 'utf8')) as Manifest;
const packageJson = JSON.parse(readFileSync('package.json', 'utf8')) as {
  version: string;
  peerDependencies: Record<string, string>;
};
const expectedId = 'degiro-statement-importer';
const expectedPermissions: Record<string, string[]> = {
  accounts: ['getAll'],
  // `saveMany` only seeds one activity per security Wealthfolio does not know
  // yet: the import endpoint does not create assets.
  activities: [
    'getAll',
    'checkImport',
    'import',
    'saveMany',
    'getImportMapping',
    'saveImportMapping',
  ],
  'market-data': ['searchTicker'],
};

function fail(message: string): never {
  throw new Error(`Manifest validation failed: ${message}`);
}

if (manifest.id !== expectedId) fail(`id must be ${expectedId}`);
if (manifest.version !== packageJson.version) fail('version must match package.json');
if (manifest.main !== 'dist/addon.js') fail('main must be dist/addon.js');
if (manifest.sdkVersion !== '3.12.0' || manifest.minWealthfolioVersion !== '3.12.0') {
  fail('sdkVersion and minWealthfolioVersion must be 3.12.0');
}
if (manifest.enabled !== true) fail('manifest must declare enabled: true');

// --- manifest-declared durable route + sidebar link -------------------------
const routes = manifest.contributes?.routes ?? [];
if (routes.length !== 1) fail('contributes.routes must declare exactly one route');
if (routes[0]?.id !== expectedId) {
  fail(`contributes.routes[0].id must be ${expectedId}`);
}
if (routes[0]?.path !== undefined) {
  fail('contributes.routes[0].path must be omitted for the addon root route');
}
const sidebarLinks = manifest.contributes?.links?.sidebar ?? [];
if (sidebarLinks.length !== 1) fail('contributes.links.sidebar must declare exactly one link');
const expectedSidebarLink = {
  id: expectedId,
  route: expectedId,
  label: 'DEGIRO Statement Importer',
  icon: 'files',
  order: 100,
};
if (JSON.stringify(sidebarLinks[0]) !== JSON.stringify(expectedSidebarLink)) {
  fail('contributes.links.sidebar[0] must match the approved sidebar link');
}

// --- host dependencies (single source of truth: SDK HOST_DEPENDENCIES) ------
// manifest.hostDependencies MUST exactly match the SDK's exported
// HOST_DEPENDENCIES, which is also what vite.config.ts externalizes. This
// prevents drift between the manifest, the build, and the package.json peer
// dependencies. Keep package.json peerDependencies in sync too (asserted
// below).
if (JSON.stringify(manifest.hostDependencies) !== JSON.stringify(HOST_DEPENDENCIES)) {
  fail('hostDependencies must exactly match @wealthfolio/addon-sdk HOST_DEPENDENCIES');
}
if (JSON.stringify(manifest.hostDependencies) !== JSON.stringify(packageJson.peerDependencies)) {
  fail('hostDependencies must exactly match package.json peerDependencies');
}

// --- permissions -------------------------------------------------------------
const permissions = Object.fromEntries(
  manifest.permissions.map((permission) => [permission.category, permission.functions]),
);
if (JSON.stringify(permissions) !== JSON.stringify(expectedPermissions)) {
  fail('permissions do not match the approved host contract');
}
if (manifest.permissions.some((permission) => permission.category === 'ui')) {
  fail('the legacy baseline ui permission must not be declared');
}

// --- source-level checks -----------------------------------------------------
function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourceFiles(`${directory}/${entry.name}`)
      : [`${directory}/${entry.name}`],
  );
}

const addonSrc = readFileSync('src/addon.tsx', 'utf8');
// The runtime route id must match the manifest's single declared route id.
// The addon may pass a string literal (`id: 'degiro-statement-importer'`) or a const reference
// (`id: ROUTE_ID`). Resolve a top-level `const ROUTE_ID = '...'` first, then
// fall back to a literal in the router.add call.
const constMatch = addonSrc.match(/const\s+ROUTE_ID\s*=\s*['"]([^'"]+)['"]/);
const routeIdLiteral = addonSrc.match(/ctx\.router\.add\(\s*\{[^}]*\bid:\s*['"]([^'"]+)['"]/s);
let runtimeRouteId: string | undefined;
if (routeIdLiteral) {
  runtimeRouteId = routeIdLiteral[1];
} else {
  // Look for `id: ROUTE_ID` (a const reference) and resolve via the const decl.
  const routeIdRef = addonSrc.match(/ctx\.router\.add\(\s*\{[^}]*\bid:\s*([A-Za-z_$][\w$]*)/s);
  if (routeIdRef && constMatch) {
    runtimeRouteId = constMatch[1];
  } else if (routeIdRef) {
    fail(`could not resolve runtime route id "${routeIdRef[1]}" (no const declaration found)`);
  }
}
if (runtimeRouteId === undefined) {
  fail('src/addon.tsx must call ctx.router.add({ id: "..." })');
}
if (runtimeRouteId !== expectedId) {
  fail(`runtime route id "${runtimeRouteId}" must equal "${expectedId}"`);
}
if (!addonSrc.includes("const ROUTE_PATH = '/addons/degiro-statement-importer'")) {
  fail('src/addon.tsx must register the /addons/degiro-statement-importer route');
}
if (!/sidebar\.addItem\s*\(/.test(addonSrc)) {
  fail('src/addon.tsx must register its sidebar item at runtime for compatibility');
}
if (!/\brender\s*:/.test(addonSrc)) {
  fail('src/addon.tsx must keep the render callback route model');
}
// This addon continues to use the `render` callback route model, which the
// 3.12 SDK still supports; the host-managed `component` model is not used.
// Reject `component:` in source so a future contributor does not mix route
// models without a compatibility review.
if (
  sourceFiles('src').some(
    (file) => /\.[tj]sx?$/.test(file) && /\bcomponent\s*:/.test(readFileSync(file, 'utf8')),
  )
) {
  fail('source-level component route registration is not used (render callback only)');
}

// --- sandbox contract: no browser storage or direct external networking -----
// The opaque-origin sandbox throws on localStorage/sessionStorage/indexedDB,
// and direct fetch/XHR/WebSocket/EventSource are blocked by CSP. Addons must
// use ctx.api.storage and ctx.api.network.request respectively. This scan
// covers the addon's OWN source only (bundled third-party code like papaparse
// may legitimately reference XMLHttpRequest in an unused download fallback).
const forbiddenSandboxApis = [
  /\blocalStorage\b/,
  /\bsessionStorage\b/,
  /\bindexedDB\b/,
  /\bXMLHttpRequest\b/,
  /\bWebSocket\b/,
  /\bEventSource\b/,
  /\bfetch\s*\(/,
];
for (const file of sourceFiles('src')) {
  if (!/\.[tj]sx?$/.test(file)) continue;
  const src = readFileSync(file, 'utf8');
  for (const pattern of forbiddenSandboxApis) {
    if (pattern.test(src)) {
      fail(`src/${file.replace(/^src\//, '')} references forbidden sandbox API: ${pattern.source}`);
    }
  }
}
console.log('Manifest validation passed.');
