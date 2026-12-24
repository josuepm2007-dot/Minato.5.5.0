import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../cryptoVault.ts';

export type RuntimeErrorFamily =
  | 'react_router'
  | 'react_hooks_context'
  | 'typescript'
  | 'vite_bundler'
  | 'javascript_runtime'
  | 'dependencies'
  | 'component_contract'
  | 'unknown';

export type RepairPipelineStage =
  | 'ERROR_DETECTADO'
  | 'DIAGNOSTICO'
  | 'LOCALIZACION'
  | 'REPARACION_INCREMENTAL'
  | 'VALIDACION'
  | 'RESULTADO';

export interface ParsedStackLocation {
  raw: string;
  file?: string;
  line?: number;
  column?: number;
  isCdnUrl: boolean;
  packageName?: string;
  packageVersion?: string;
  cdnExternals?: string[];
}

export interface RouterHookUsage {
  file: string;
  line: number;
  symbol: string;
  kind: 'hook' | 'component';
  componentName?: string;
  insideRouterComponent?: boolean;
  sameComponentRendersRouter?: boolean;
  outsideRouterProvider?: boolean;
  reason?: string;
}

export interface RouterInstantiation {
  file: string;
  line: number;
  kind:
    | 'BrowserRouter'
    | 'HashRouter'
    | 'MemoryRouter'
    | 'StaticRouter'
    | 'RouterProvider'
    | 'createBrowserRouter'
    | 'createHashRouter'
    | 'createMemoryRouter';
  apiFamily: 'component_router' | 'data_router';
}

export interface CustomContextIssue {
  file: string;
  line: number;
  contextName: string;
  kind: 'missing_provider' | 'hook_in_provider_component' | 'unverified_provider';
  message: string;
}

export interface PackageCompatibilityIssue {
  kind:
    | 'version_mismatch'
    | 'dual_router_packages'
    | 'missing_peer_react'
    | 'duplicate_cdn_instance'
    | 'invalid_package_json';
  severity: 'error' | 'warning';
  packages: string[];
  message: string;
  recommendation: string;
}

export interface ReactRouterContextInspection {
  projectPath: string;
  hasReact: boolean;
  hasReactRouter: boolean;
  entryPointFiles: string[];
  appFiles: string[];
  routerInstantiations: RouterInstantiation[];
  hookUsages: RouterHookUsage[];
  duplicateRouters: boolean;
  duplicateRouterDetails: string[];
  mixedRouterConfigs: boolean;
  mixedRouterDetails: string[];
  missingRouterProvider: boolean;
  hooksOutsideRouter: RouterHookUsage[];
  customContextIssues: CustomContextIssue[];
  packageIssues: PackageCompatibilityIssue[];
  responsibleFiles: string[];
  importExportIssues: Array<{ file: string; line: number; message: string }>;
  detectedVersions: {
    react?: string;
    reactDom?: string;
    reactRouter?: string;
    reactRouterDom?: string;
  };
  summary: string;
}

export interface RuntimeErrorDiagnosis {
  detected: boolean;
  family: RuntimeErrorFamily;
  subType: string;
  severity: 'error' | 'warning' | 'critical';
  errorMessage: string;
  stackLocations: ParsedStackLocation[];
  probableCauses: string[];
  rootCauseHypothesis: string;
  confirmedByWorkspace: boolean;
  responsibleFiles: string[];
  inspectedFiles: string[];
  entryPoints: string[];
  recommendedScope: 'single_file' | 'multi_file' | 'architectural';
  recommendedAgents: number;
  recommendedRoles: Array<'build_fixer' | 'frontend_developer' | 'fullstack_developer' | 'backend_developer' | 'testing_specialist'>;
  incrementalRules: string[];
  proposedFixSteps: string[];
  evidence: string[];
  routerInspection?: ReactRouterContextInspection;
  pipelineStages: RepairPipelineStage[];
  projectContext?: {
    projectId?: string;
    projectPath?: string;
  };
  summary: string;
}

export interface ReactRouterValidationReport {
  ok: boolean;
  checkedFiles: number;
  hasReactRouter: boolean;
  duplicateRouters: boolean;
  mixedRouterConfigs: boolean;
  hooksOutsideRouter: RouterHookUsage[];
  packageIssues: PackageCompatibilityIssue[];
  importExportIssues: Array<{ file: string; line: number; message: string }>;
  errors: string[];
  warnings: string[];
  runtimeBrowserExecuted: boolean;
  runtimeVerificationNote: string;
  summary: string;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  '.minato-worktrees',
  '.minato-audit-baseline',
  'coverage',
  '__pycache__',
]);

const ROUTER_HOOKS = [
  'useNavigate',
  'useLocation',
  'useParams',
  'useRoutes',
  'useSearchParams',
  'useMatch',
  'useHref',
  'useOutlet',
  'useOutletContext',
  'useResolvedPath',
  'useNavigationType',
  'useInRouterContext',
  'useLoaderData',
  'useActionData',
  'useNavigation',
  'useFetcher',
  'useRevalidator',
  'useRouteError',
  'useMatches',
];

const ROUTER_COMPONENTS = [
  'Routes',
  'Route',
  'Link',
  'NavLink',
  'Navigate',
  'Outlet',
];

const ROUTER_COMPONENT_PROVIDERS = [
  'BrowserRouter',
  'HashRouter',
  'MemoryRouter',
  'StaticRouter',
] as const;

const ROUTER_DATA_PROVIDERS = [
  'RouterProvider',
  'createBrowserRouter',
  'createHashRouter',
  'createMemoryRouter',
] as const;

// ---------------------------------------------------------------------------
// 1. Stack Trace & Error Text Parsing
// ---------------------------------------------------------------------------

function safeDecodeEsmExternals(token: string): string[] {
  try {
    const clean = token.replace(/^X-/, '');
    const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
    const decoded = Buffer.from(padded, 'base64url').toString('utf-8');
    // esm.sh encodes externals like "e" + "react,react-dom" or "react,react-dom"
    const normalized = decoded.replace(/^[^a-zA-Z@]+/, '');
    if (!/^[a-zA-Z0-9_@.,/-]+$/.test(normalized)) return [];
    return normalized
      .split(',')
      .map((s) => s.trim().replace(/^e(?=(react|react-dom|three)(?:,|$))/, ''))
      .filter((s) => s.length >= 2 && /^[a-zA-Z0-9_@./-]+$/.test(s));
  } catch {
    return [];
  }
}

export function parseErrorStackLocations(text: string): ParsedStackLocation[] {
  const results: ParsedStackLocation[] = [];
  const seen = new Set<string>();
  const source = String(text || '');

  // CDN URLs (esm.sh, unpkg, jsdelivr, skypack)
  const cdnRx =
    /https?:\/\/(?:esm\.sh|cdn\.jsdelivr\.net\/npm|unpkg\.com|cdn\.skypack\.dev)\/((?:@[^/\s:]+\/)?[^/\s:@]+)(?:@([^/\s:]+))?(\/[^\s):]+)?(?::(\d+))?(?::(\d+))?/gi;
  for (const m of source.matchAll(cdnRx)) {
    const raw = m[0];
    if (seen.has(raw)) continue;
    seen.add(raw);
    const rest = m[3] || '';
    const extMatch = rest.match(/\/(X-[A-Za-z0-9_-]+)/);
    results.push({
      raw,
      isCdnUrl: true,
      packageName: m[1],
      packageVersion: m[2],
      line: m[4] ? Number(m[4]) : undefined,
      column: m[5] ? Number(m[5]) : undefined,
      cdnExternals: extMatch ? safeDecodeEsmExternals(extMatch[1]) : undefined,
    });
  }

  // Local workspace file locations (src/App.tsx:12:5, ./main.tsx:8, file:///.../foo.tsx:10:2)
  const localRx =
    /(?:^|[\s(])((?:src|app|pages|components|routes|hooks|lib|utils|services|server|shared)\/[A-Za-z0-9_./-]+\.(?:tsx|ts|jsx|js|mjs|cjs)|[A-Za-z0-9_-]+\.(?:tsx|ts|jsx|js|mjs|cjs)):(\d+)(?::(\d+))?/gm;
  for (const m of source.matchAll(localRx)) {
    const file = m[1].replace(/\\/g, '/').replace(/^\.\//, '');
    const key = `${file}:${m[2]}:${m[3] || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      raw: m[0].trim(),
      file,
      line: Number(m[2]),
      column: m[3] ? Number(m[3]) : undefined,
      isCdnUrl: false,
    });
  }

  return results;
}

export function isRuntimeOrFrameworkErrorText(text: string): boolean {
  const s = String(text || '');
  if (!s.trim()) return false;
  return (
    /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|ErrorBoundary|Unhandled\s+rejection)\b/i.test(s) ||
    /\buseContext\s*\([^)]*\)\s*(?:is|===?)\s*(?:null|undefined)\b/i.test(s) ||
    /\b(?:useNavigate|useLocation|useParams|useRoutes|useSearchParams|useHref|useMatch|useOutlet)\s*\(\s*\)\s*(?:may\s+be\s+used\s+only|outside|fuera)\b/i.test(s) ||
    /\bYou\s+cannot\s+render\s+a\s+<Router>\s+inside\s+another\s+<Router>/i.test(s) ||
    /\bInvalid\s+hook\s+call\b/i.test(s) ||
    /\bRendered\s+(?:more|fewer)\s+hooks\s+than\b/i.test(s) ||
    /\bToo\s+many\s+re-renders\b/i.test(s) ||
    /\bElement\s+type\s+is\s+invalid\b/i.test(s) ||
    /\bCannot\s+(?:read|set)\s+properties\s+of\s+(?:null|undefined)\b/i.test(s) ||
    /\b(?:Failed\s+to\s+resolve\s+import|(?:does\s+not|doesn'?t)\s+provide\s+an\s+export\s+named|provide\s+an\s+export\s+named\s*:|Pre-transform\s+error|Optimized\s+dependency)\b/i.test(s) ||
    /\bTS\d{4}\s*:/i.test(s) ||
    /\bCannot\s+find\s+module\b/i.test(s) ||
    /\bError\s+en\s+tiempo\s+de\s+ejecuci[oó]n\b/i.test(s) ||
    /https?:\/\/esm\.sh\/react-router/i.test(s)
  );
}

// ---------------------------------------------------------------------------
// 2. Workspace Scanning & React / React Router Tree Inspection
// ---------------------------------------------------------------------------

function listProjectFiles(projectPath: string, maxFiles = 280): string[] {
  const results: string[] = [];
  if (!projectPath || !fs.existsSync(projectPath)) return results;

  const walk = (dir: string, relBase: string) => {
    if (results.length >= maxFiles) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (results.length >= maxFiles) break;
      if (SKIP_DIRS.has(ent.name)) continue;
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(abs, rel);
      } else if (ent.isFile()) {
        results.push(rel);
      }
    }
  };

  walk(projectPath, '');
  return results;
}

function stripComments(source: string): string {
  // Replace block and line comments with spaces/newlines preserving line numbers!
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/gm, '$1');
}

function getLineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function extractImportsForFile(source: string): Array<{
  specifier: string;
  defaultImport?: string;
  namedImports: string[];
  line: number;
}> {
  const clean = stripComments(source);
  const imports: Array<{
    specifier: string;
    defaultImport?: string;
    namedImports: string[];
    line: number;
  }> = [];

  const rx =
    /\bimport\s+(?!type\b)(?:([\w$]+)\s*,\s*)?(?:\{([^}]+)\}|([\w$]+)|\*\s+as\s+[\w$]+)\s+from\s+['"]([^'"]+)['"]/g;
  for (const m of clean.matchAll(rx)) {
    const defaultImport = m[1] || m[3] || undefined;
    const namedImports = m[2]
      ? m[2]
          .split(',')
          .map((s) => s.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim())
          .filter(Boolean)
      : [];
    const specifier = m[4];
    if (!specifier) continue;
    imports.push({
      specifier,
      defaultImport,
      namedImports,
      line: getLineNumberAt(clean, m.index ?? 0),
    });
  }

  return imports;
}

function resolveRelativeSourceFile(
  fromRel: string,
  specifier: string,
  fileSet: Set<string>
): string | null {
  if (!specifier.startsWith('.')) return null;
  const fromDir = path.posix.dirname(fromRel);
  const normalized = path.posix.normalize(fromDir === '.' ? specifier : `${fromDir}/${specifier}`);
  const candidates = [
    normalized,
    `${normalized}.tsx`,
    `${normalized}.ts`,
    `${normalized}.jsx`,
    `${normalized}.js`,
    `${normalized}.mjs`,
    `${normalized}/index.tsx`,
    `${normalized}/index.ts`,
    `${normalized}/index.jsx`,
    `${normalized}/index.js`,
  ];
  const stripped = normalized.replace(/\.(js|jsx|mjs|cjs)$/i, '');
  if (stripped !== normalized) {
    candidates.push(`${stripped}.tsx`, `${stripped}.ts`);
  }
  for (const c of candidates) {
    if (fileSet.has(c)) return c;
  }
  return null;
}

function parseMajorVersion(raw?: string): number | null {
  if (!raw) return null;
  const m = raw.match(/(\d+)/);
  return m ? Number(m[1]) : null;
}

function findEnclosingFunctionName(cleanSource: string, index: number): string | undefined {
  const before = cleanSource.slice(0, index);
  const matches = Array.from(
    before.matchAll(
      /(?:export\s+(?:default\s+)?)?(?:function\s+([A-Z][A-Za-z0-9_]*)|const\s+([A-Z][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*(?:\([^)]*\)|[A-Za-z0-9_]+)\s*=>)/g
    )
  );
  if (matches.length === 0) return undefined;
  const last = matches[matches.length - 1];
  return last[1] || last[2];
}

function extractComponentBlocks(cleanSource: string): Array<{
  name: string;
  body: string;
  startIndex: number;
  endIndex: number;
}> {
  const blocks: Array<{ name: string; body: string; startIndex: number; endIndex: number }> = [];
  const headerRx =
    /(?:export\s+(?:default\s+)?)?(?:function\s+([A-Z][A-Za-z0-9_]*)\s*\([^)]*\)\s*(?::[^{]+)?\{|const\s+([A-Z][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*(?:\([^)]*\)|[A-Za-z0-9_]+)\s*=>\s*\{)/g;

  for (const m of cleanSource.matchAll(headerRx)) {
    const name = m[1] || m[2];
    if (!name) continue;
    const openBrace = cleanSource.indexOf('{', m.index ?? 0);
    if (openBrace === -1) continue;
    let depth = 0;
    let endBrace = -1;
    for (let i = openBrace; i < cleanSource.length; i++) {
      const ch = cleanSource[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          endBrace = i;
          break;
        }
      }
    }
    if (endBrace !== -1) {
      blocks.push({
        name,
        body: cleanSource.slice(openBrace, endBrace + 1),
        startIndex: openBrace,
        endIndex: endBrace + 1,
      });
    }
  }
  return blocks;
}

function extractExportsForValidation(source: string): {
  hasDefault: boolean;
  named: Set<string>;
} {
  const clean = stripComments(source);
  const named = new Set<string>();
  const hasDefault = /\bexport\s+default\b|\bexport\s*\{[^}]*\bas\s+default\b/m.test(clean);

  for (const m of clean.matchAll(
    /\bexport\s+(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g
  )) {
    named.add(m[1]);
  }
  for (const m of clean.matchAll(/\bexport\s+(?:type\s+)?\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const trimmed = part.trim().replace(/^type\s+/, '');
      if (!trimmed) continue;
      const asParts = trimmed.split(/\s+as\s+/);
      const exported = (asParts[1] || asParts[0]).trim();
      if (exported && exported !== 'default') named.add(exported);
    }
  }
  return { hasDefault, named };
}

function checkPackageCompatibility(
  projectPath: string,
  allFiles: string[],
  stackLocations: ParsedStackLocation[]
): {
  issues: PackageCompatibilityIssue[];
  versions: ReactRouterContextInspection['detectedVersions'];
  hasReact: boolean;
  hasReactRouter: boolean;
} {
  const issues: PackageCompatibilityIssue[] = [];
  const versions: ReactRouterContextInspection['detectedVersions'] = {};
  let hasReact = false;
  let hasReactRouter = false;

  const pkgPath = path.join(projectPath, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = { ...(pkg.devDependencies || {}), ...(pkg.dependencies || {}) };
      versions.react = allDeps.react;
      versions.reactDom = allDeps['react-dom'];
      versions.reactRouter = allDeps['react-router'];
      versions.reactRouterDom = allDeps['react-router-dom'];

      hasReact = Boolean(allDeps.react || allDeps['react-dom']);
      hasReactRouter = Boolean(allDeps['react-router'] || allDeps['react-router-dom']);

      const rMaj = parseMajorVersion(allDeps.react);
      const rdMaj = parseMajorVersion(allDeps['react-dom']);
      const rrMaj = parseMajorVersion(allDeps['react-router']);
      const rrdMaj = parseMajorVersion(allDeps['react-router-dom']);

      if (rMaj !== null && rdMaj !== null && rMaj !== rdMaj) {
        issues.push({
          kind: 'version_mismatch',
          severity: 'error',
          packages: ['react', 'react-dom'],
          message: `Incompatibilidad de versión mayor entre react (${allDeps.react}) y react-dom (${allDeps['react-dom']}).`,
          recommendation: 'Alinea react y react-dom a la misma versión mayor sin degradar el resto del proyecto.',
        });
      }

      if (allDeps['react-router'] && allDeps['react-router-dom']) {
        if (rrMaj !== null && rrdMaj !== null && rrMaj !== rrdMaj) {
          issues.push({
            kind: 'dual_router_packages',
            severity: 'error',
            packages: ['react-router', 'react-router-dom'],
            message: `Versiones incompatibles de react-router (${allDeps['react-router']}) y react-router-dom (${allDeps['react-router-dom']}). Esto suele duplicar RouterContext y causar useContext(...) is null.`,
            recommendation: 'Unifica ambos imports o alinea exactamente las versiones manteniendo la versión mayor existente (no bajes de v7 a v6).',
          });
        } else {
          issues.push({
            kind: 'dual_router_packages',
            severity: 'warning',
            packages: ['react-router', 'react-router-dom'],
            message: `Se declaran tanto react-router (${allDeps['react-router']}) como react-router-dom (${allDeps['react-router-dom']}). Verifica que no existan dos instancias en el bundle o import map.`,
            recommendation: 'Importa consistentemente desde el mismo paquete o garantiza externalización compartida de react/react-dom/react-router.',
          });
        }
      }

      if (hasReactRouter && !allDeps.react) {
        issues.push({
          kind: 'missing_peer_react',
          severity: 'error',
          packages: ['react', allDeps['react-router-dom'] ? 'react-router-dom' : 'react-router'],
          message: 'React Router está instalado/declarado pero falta react en dependencies.',
          recommendation: 'Asegura que react y react-dom estén declarados en package.json.',
        });
      }
    } catch {
      issues.push({
        kind: 'invalid_package_json',
        severity: 'error',
        packages: ['package.json'],
        message: 'package.json contiene JSON inválido y no se pudo verificar compatibilidad de dependencias.',
        recommendation: 'Corrige la sintaxis JSON de package.json preservando todas las dependencias existentes.',
      });
    }
  }

  // Check index.html importmap if present
  if (allFiles.includes('index.html')) {
    try {
      const html = fs.readFileSync(path.join(projectPath, 'index.html'), 'utf-8');
      const mapMatch = html.match(/<script[^>]+type\s*=\s*["']importmap["'][^>]*>([\s\S]*?)<\/script>/i);
      if (mapMatch) {
        const parsed = JSON.parse(mapMatch[1]) as { imports?: Record<string, string> };
        const imps = parsed.imports || {};
        const reactUrl = imps.react || '';
        const rrUrl = imps['react-router'] || '';
        const rrdUrl = imps['react-router-dom'] || '';
        const reactMatches = reactUrl.match(/react@(\d+\.\d+\.\d+)/);
        if (reactMatches && versions.react) {
          const pkgMaj = parseMajorVersion(versions.react);
          const mapMaj = parseMajorVersion(reactMatches[1]);
          if (pkgMaj !== null && mapMaj !== null && pkgMaj !== mapMaj) {
            issues.push({
              kind: 'duplicate_cdn_instance',
              severity: 'error',
              packages: ['react'],
              message: `El import map de index.html carga react@${reactMatches[1]} mientras package.json declara react@${versions.react}.`,
              recommendation: 'Sincroniza la versión de React entre package.json y el import map.',
            });
          }
        }
        if (rrUrl && rrdUrl && !rrUrl.includes('external=') && !rrdUrl.includes('external=')) {
          issues.push({
            kind: 'duplicate_cdn_instance',
            severity: 'error',
            packages: ['react', 'react-router', 'react-router-dom'],
            message: 'El import map define react-router y react-router-dom sin ?external=react,react-dom, lo que puede instanciar React duplicado (useContext(...) is null).',
            recommendation: 'Añade ?external=react,react-dom para garantizar una única instancia de React y RouterContext.',
          });
        }
      }
    } catch {
      // ignore unparseable importmap
    }
  }

  // Check esm.sh CDN URLs from stack trace
  const cdnRouterLocs = stackLocations.filter(
    (l) => l.isCdnUrl && l.packageName && /react-router/.test(l.packageName)
  );
  if (cdnRouterLocs.length > 0) {
    for (const loc of cdnRouterLocs) {
      if (loc.packageVersion) {
        const declaredVer =
          loc.packageName === 'react-router'
            ? versions.reactRouter || versions.reactRouterDom
            : versions.reactRouterDom || versions.reactRouter;
        const locMaj = parseMajorVersion(loc.packageVersion);
        const declMaj = parseMajorVersion(declaredVer);
        if (locMaj !== null && declMaj !== null && locMaj !== declMaj) {
          issues.push({
            kind: 'version_mismatch',
            severity: 'error',
            packages: [loc.packageName || 'react-router'],
            message: `El stack trace ejecutó ${loc.packageName}@${loc.packageVersion}, pero package.json declara ${declaredVer}.`,
            recommendation: 'Evita mezclar versiones v6 y v7; unifica la versión en la que ya usa el proyecto.',
          });
        }
      }
      if (
        loc.cdnExternals &&
        (!loc.cdnExternals.includes('react') || !loc.cdnExternals.includes('react-dom'))
      ) {
        issues.push({
          kind: 'duplicate_cdn_instance',
          severity: 'warning',
          packages: ['react', loc.packageName || 'react-router'],
          message: `La URL CDN ${loc.packageName}@${loc.packageVersion || '?'} externaliza [${loc.cdnExternals.join(', ')}] — verifica que react y react-dom sean singleton.`,
          recommendation: 'Asegura ?external=react,react-dom al cargar react-router desde CDN.',
        });
      }
    }
  }

  return { issues, versions, hasReact, hasReactRouter };
}

/**
 * Deeply inspects a project's React entry points, Router providers, React Router hooks,
 * duplicate/mixed routers, custom Context providers, imports/exports, and package versions.
 */
export function inspectReactRouterAndContextHealth(
  projectPath: string,
  stackLocations: ParsedStackLocation[] = []
): ReactRouterContextInspection {
  const allFiles = listProjectFiles(projectPath, 280);
  const codeFiles = allFiles.filter((f) => /\.(tsx|ts|jsx|js|mjs|cjs)$/i.test(f));
  const codeSet = new Set(codeFiles);

  const fileContents = new Map<string, string>();
  const cleanContents = new Map<string, string>();
  const fileImports = new Map<string, ReturnType<typeof extractImportsForFile>>();
  const fileExports = new Map<string, ReturnType<typeof extractExportsForValidation>>();

  for (const rel of codeFiles) {
    try {
      const abs = path.join(projectPath, rel);
      const stat = fs.statSync(abs);
      if (stat.size > 200_000) continue;
      const raw = fs.readFileSync(abs, 'utf-8');
      fileContents.set(rel, raw);
      cleanContents.set(rel, stripComments(raw));
      fileImports.set(rel, extractImportsForFile(raw));
      fileExports.set(rel, extractExportsForValidation(raw));
    } catch {
      // skip unreadable
    }
  }

  const pkgCheck = checkPackageCompatibility(projectPath, allFiles, stackLocations);

  const entryPointFiles = codeFiles.filter((f) =>
    /^(?:src\/)?(?:main|index)\.(tsx|jsx|ts|js)$/i.test(f)
  );
  const appFiles = codeFiles.filter((f) => /^(?:src\/)?App\.(tsx|jsx|ts|js)$/i.test(f));

  const routerInstantiations: RouterInstantiation[] = [];
  const hookUsages: RouterHookUsage[] = [];
  const customContextIssues: CustomContextIssue[] = [];
  const importExportIssues: Array<{ file: string; line: number; message: string }> = [];

  // Track which files import react-router / react-router-dom
  const routerImportingFiles = new Set<string>();
  const localImportsGraph = new Map<string, string[]>(); // file -> imported local files
  const importedByGraph = new Map<string, string[]>(); // file -> callers

  // Track custom createContext declarations
  const contextDeclarations = new Map<string, { file: string; line: number }>();

  for (const [rel, imps] of fileImports.entries()) {
    const clean = cleanContents.get(rel) || '';
    const deps: string[] = [];

    for (const imp of imps) {
      if (imp.specifier === 'react-router' || imp.specifier === 'react-router-dom' || imp.specifier.startsWith('react-router/')) {
        routerImportingFiles.add(rel);
      }
      const target = resolveRelativeSourceFile(rel, imp.specifier, codeSet);
      if (target) {
        deps.push(target);
        const callers = importedByGraph.get(target) || [];
        if (!callers.includes(rel)) callers.push(rel);
        importedByGraph.set(target, callers);

        // Verify named & default imports exist on target module
        const targetExports = fileExports.get(target);
        if (targetExports) {
          if (imp.defaultImport && !targetExports.hasDefault) {
            importExportIssues.push({
              file: rel,
              line: imp.line,
              message: `Import por defecto "${imp.defaultImport}" desde "${imp.specifier}" (${target}) no tiene "export default".`,
            });
          }
          for (const named of imp.namedImports) {
            if (!targetExports.named.has(named)) {
              importExportIssues.push({
                file: rel,
                line: imp.line,
                message: `Import nombrado "${named}" no existe en "${imp.specifier}" (${target}).`,
              });
            }
          }
        }
      }
    }
    localImportsGraph.set(rel, Array.from(new Set(deps)));

    // Detect custom Context creations
    for (const m of clean.matchAll(/\b(?:const|let)\s+([A-Za-z0-9_]+Context)\s*=\s*(?:React\.)?createContext\b/g)) {
      contextDeclarations.set(m[1], { file: rel, line: getLineNumberAt(clean, m.index ?? 0) });
    }
  }

  // Scan Router instantiations & hook/component usages
  for (const [rel, clean] of cleanContents.entries()) {
    const hasRouterImport = routerImportingFiles.has(rel);
    const hasRouterJsxOrCall =
      /<(?:BrowserRouter|HashRouter|MemoryRouter|StaticRouter|RouterProvider)\b/.test(clean) ||
      /\bcreate(?:Browser|Hash|Memory)Router\s*\(/.test(clean);

    if (hasRouterImport || hasRouterJsxOrCall) {
      for (const kind of ROUTER_COMPONENT_PROVIDERS) {
        const rx = new RegExp(`<${kind}\\b`, 'g');
        for (const m of clean.matchAll(rx)) {
          routerInstantiations.push({
            file: rel,
            line: getLineNumberAt(clean, m.index ?? 0),
            kind,
            apiFamily: 'component_router',
          });
        }
      }
      for (const kind of ROUTER_DATA_PROVIDERS) {
        const rx =
          kind === 'RouterProvider'
            ? new RegExp(`<${kind}\\b`, 'g')
            : new RegExp(`\\b${kind}\\s*\\(`, 'g');
        for (const m of clean.matchAll(rx)) {
          routerInstantiations.push({
            file: rel,
            line: getLineNumberAt(clean, m.index ?? 0),
            kind,
            apiFamily: 'data_router',
          });
        }
      }
    }

    if (hasRouterImport) {
      const compBlocks = extractComponentBlocks(clean);
      const imps = fileImports.get(rel) || [];
      const importedRouterSymbols = new Set(
        imps
          .filter(
            (i) =>
              i.specifier === 'react-router' ||
              i.specifier === 'react-router-dom' ||
              i.specifier.startsWith('react-router/')
          )
          .flatMap((i) => i.namedImports)
      );

      for (const hook of ROUTER_HOOKS) {
        if (!importedRouterSymbols.has(hook)) continue;
        const rx = new RegExp(`\\b${hook}\\s*\\(`, 'g');
        for (const m of clean.matchAll(rx)) {
          const idx = m.index ?? 0;
          const line = getLineNumberAt(clean, idx);
          const block = compBlocks.find((b) => idx >= b.startIndex && idx <= b.endIndex);
          const compName = block?.name || findEnclosingFunctionName(clean, idx);
          const sameComponentRendersRouter = block
            ? /<(?:BrowserRouter|HashRouter|MemoryRouter|StaticRouter|RouterProvider)\b/.test(
                block.body
              )
            : false;

          hookUsages.push({
            file: rel,
            line,
            symbol: hook,
            kind: 'hook',
            componentName: compName,
            sameComponentRendersRouter,
          });
        }
      }

      for (const comp of ROUTER_COMPONENTS) {
        if (!importedRouterSymbols.has(comp)) continue;
        const rx = new RegExp(`<${comp}\\b`, 'g');
        for (const m of clean.matchAll(rx)) {
          const idx = m.index ?? 0;
          const line = getLineNumberAt(clean, idx);
          const block = compBlocks.find((b) => idx >= b.startIndex && idx <= b.endIndex);
          hookUsages.push({
            file: rel,
            line,
            symbol: comp,
            kind: 'component',
            componentName: block?.name || findEnclosingFunctionName(clean, idx),
            sameComponentRendersRouter: false,
          });
        }
      }
    }

    // Check custom useContext(SomeContext) calls where provider is missing in the same component or whole app
    const blocks = extractComponentBlocks(clean);
    for (const m of clean.matchAll(/\b(?:React\.)?useContext\s*\(\s*([A-Za-z0-9_]+)\s*\)/g)) {
      const ctxName = m[1];
      const idx = m.index ?? 0;
      const line = getLineNumberAt(clean, idx);
      const block = blocks.find((b) => idx >= b.startIndex && idx <= b.endIndex);
      if (block && new RegExp(`<${ctxName}\\.Provider\\b`).test(block.body)) {
        customContextIssues.push({
          file: rel,
          line,
          contextName: ctxName,
          kind: 'hook_in_provider_component',
          message: `useContext(${ctxName}) se invoca dentro del mismo componente "${block.name}" que renderiza <${ctxName}.Provider>.`,
        });
      } else if (contextDeclarations.has(ctxName)) {
        const providerRegex = new RegExp(`<${ctxName}\\.Provider\\b`);
        const anyProviderExists = Array.from(cleanContents.values()).some((src) =>
          providerRegex.test(src)
        );
        if (!anyProviderExists) {
          customContextIssues.push({
            file: rel,
            line,
            contextName: ctxName,
            kind: 'missing_provider',
            message: `useContext(${ctxName}) se utiliza en ${rel}:${line}, pero no se encontró <${ctxName}.Provider> en el proyecto.`,
          });
        }
      }
    }
  }

  // Analyze duplicate & mixed Router configurations
  const componentRouters = routerInstantiations.filter((r) => r.apiFamily === 'component_router');
  const dataRouters = routerInstantiations.filter((r) => r.kind === 'RouterProvider');
  const duplicateRouterDetails: string[] = [];
  const mixedRouterDetails: string[] = [];

  if (componentRouters.length > 1) {
    duplicateRouterDetails.push(
      `Múltiples proveedores de Router detectados: ${componentRouters
        .map((r) => `<${r.kind}> en ${r.file}:${r.line}`)
        .join(', ')}.`
    );
  }
  if (dataRouters.length > 1) {
    duplicateRouterDetails.push(
      `Múltiples <RouterProvider> detectados: ${dataRouters
        .map((r) => `${r.file}:${r.line}`)
        .join(', ')}.`
    );
  }
  const hasMixed =
    componentRouters.length > 0 &&
    routerInstantiations.some((r) => r.apiFamily === 'data_router');
  if (hasMixed) {
    mixedRouterDetails.push(
      `Se mezclan routers declarativos (${componentRouters.map((r) => `${r.kind}@${r.file}:${r.line}`).join(', ')}) con data routers (${routerInstantiations
        .filter((r) => r.apiFamily === 'data_router')
        .map((r) => `${r.kind}@${r.file}:${r.line}`)
        .join(', ')}).`
    );
  }

  const hasAnyRouterProvider =
    componentRouters.length > 0 || dataRouters.length > 0;
  const hasReactRouter =
    pkgCheck.hasReactRouter || routerImportingFiles.size > 0 || routerInstantiations.length > 0;

  // Check entry point wraps root component in Router if any router exists in entry file
  const filesWithRouterProvider = new Set([
    ...componentRouters.map((r) => r.file),
    ...dataRouters.map((r) => r.file),
  ]);

  // Identify hooks/components rendered outside Router context
  const hooksOutsideRouter: RouterHookUsage[] = [];
  const missingRouterProvider = hasReactRouter && hookUsages.length > 0 && !hasAnyRouterProvider;

  for (const usage of hookUsages) {
    if (missingRouterProvider) {
      hooksOutsideRouter.push({
        ...usage,
        outsideRouterProvider: true,
        reason: `No existe ningún <BrowserRouter>, <HashRouter>, <MemoryRouter> o <RouterProvider> en el proyecto; ${usage.symbol} se ejecuta fuera de contexto.`,
      });
      continue;
    }

    if (usage.kind === 'hook' && usage.sameComponentRendersRouter) {
      hooksOutsideRouter.push({
        ...usage,
        outsideRouterProvider: true,
        reason: `El componente "${usage.componentName || usage.file}" invoca ${usage.symbol}() en el mismo nivel donde renderiza el Router, por lo que se ejecuta FUERA del proveedor.`,
      });
      continue;
    }

    // Check if an entry file renders the component containing the hook as a sibling OUTSIDE the Router tag
    if (entryPointFiles.includes(usage.file) && usage.kind === 'hook') {
      hooksOutsideRouter.push({
        ...usage,
        outsideRouterProvider: true,
        reason: `${usage.symbol}() se invoca directamente en el punto de entrada ${usage.file}:${usage.line}.`,
      });
      continue;
    }

    // Check entry points that render <App /> or <Component /> outside <BrowserRouter>...</BrowserRouter>
    for (const entry of entryPointFiles) {
      const entryClean = cleanContents.get(entry) || '';
      if (!filesWithRouterProvider.has(entry)) continue;
      const compName = usage.componentName;
      if (!compName) continue;
      // Only check direct imports in entry file
      const entryImps = fileImports.get(entry) || [];
      const importsUsageFile = entryImps.some((i) => {
        const resolved = resolveRelativeSourceFile(entry, i.specifier, codeSet);
        return resolved === usage.file && (i.defaultImport === compName || i.namedImports.includes(compName));
      });
      if (!importsUsageFile) continue;

      const routerWrapRx = /<(BrowserRouter|HashRouter|MemoryRouter|StaticRouter)[^>]*>([\s\S]*?)<\/\1>/g;
      const insideAnyRouter = Array.from(entryClean.matchAll(routerWrapRx)).some((rm) =>
        new RegExp(`<${compName}\\b`).test(rm[2])
      );
      const renderedInEntry = new RegExp(`<${compName}\\b`).test(entryClean);
      if (renderedInEntry && !insideAnyRouter && !new RegExp(`<RouterProvider\\b`).test(entryClean)) {
        hooksOutsideRouter.push({
          ...usage,
          outsideRouterProvider: true,
          reason: `<${compName} /> se renderiza en ${entry} fuera de <BrowserRouter>/<HashRouter>.`,
        });
      }
    }

    // Check JSX inside a file that has a Router provider (e.g. App.tsx renders <Header /> outside <BrowserRouter>)
    const callers = importedByGraph.get(usage.file) || [];
    for (const caller of callers) {
      if (!filesWithRouterProvider.has(caller)) continue;
      const callerClean = cleanContents.get(caller) || '';
      const callerImps = fileImports.get(caller) || [];
      const usageCompName = usage.componentName;
      if (!usageCompName) continue;
      const importedHere = callerImps.some((i) => {
        const resolved = resolveRelativeSourceFile(caller, i.specifier, codeSet);
        return (
          resolved === usage.file &&
          (i.defaultImport === usageCompName || i.namedImports.includes(usageCompName))
        );
      });
      if (!importedHere) continue;

      // Skip if caller is wrapped by another parent Router
      const routerWrapRx = /<(BrowserRouter|HashRouter|MemoryRouter|StaticRouter)[^>]*>([\s\S]*?)<\/\1>/g;
      const routerBlocks = Array.from(callerClean.matchAll(routerWrapRx));
      if (routerBlocks.length === 0) continue;
      const renderedInCaller = new RegExp(`<${usageCompName}\\b`).test(callerClean);
      const insideCallerRouter = routerBlocks.some((rm) =>
        new RegExp(`<${usageCompName}\\b`).test(rm[2])
      );
      // Only flag if caller is an entry/app root (so we don't false-positive on intermediate wrappers)
      if (
        renderedInCaller &&
        !insideCallerRouter &&
        (entryPointFiles.includes(caller) || appFiles.includes(caller)) &&
        !hooksOutsideRouter.some((h) => h.file === usage.file && h.line === usage.line)
      ) {
        hooksOutsideRouter.push({
          ...usage,
          outsideRouterProvider: true,
          reason: `<${usageCompName} /> se renderiza en ${caller} fuera de <BrowserRouter>/<HashRouter>.`,
        });
      }
    }
  }

  // Deduplicate hooksOutsideRouter
  const seenHookKeys = new Set<string>();
  const dedupedHooksOutside = hooksOutsideRouter.filter((h) => {
    const k = `${h.file}:${h.line}:${h.symbol}`;
    if (seenHookKeys.has(k)) return false;
    seenHookKeys.add(k);
    return true;
  });

  // Collect responsible files deterministically
  const responsible = new Set<string>();
  for (const h of dedupedHooksOutside) responsible.add(h.file);
  if (missingRouterProvider) {
    for (const f of entryPointFiles) responsible.add(f);
    for (const f of appFiles) responsible.add(f);
  }
  if (duplicateRouterDetails.length > 0 || hasMixed) {
    for (const r of routerInstantiations) responsible.add(r.file);
  }
  for (const c of customContextIssues) responsible.add(c.file);
  for (const ie of importExportIssues) responsible.add(ie.file);
  if (pkgCheck.issues.some((i) => i.severity === 'error')) {
    if (allFiles.includes('package.json')) responsible.add('package.json');
  }
  if (responsible.size === 0 && hasReactRouter) {
    for (const loc of stackLocations) {
      if (loc.file && fileContents.has(loc.file)) responsible.add(loc.file);
    }
  }

  const summaryParts: string[] = [];
  if (missingRouterProvider) {
    summaryParts.push(
      `Falta proveedor de Router (<BrowserRouter>/<RouterProvider>) para ${hookUsages.length} uso(s) de React Router.`
    );
  }
  if (dedupedHooksOutside.length > 0) {
    summaryParts.push(
      `${dedupedHooksOutside.length} hook(s)/componente(s) de React Router fuera de contexto (${dedupedHooksOutside.map((h) => `${h.symbol}@${h.file}:${h.line}`).join(', ')}).`
    );
  }
  if (duplicateRouterDetails.length > 0) {
    summaryParts.push(duplicateRouterDetails.join(' '));
  }
  if (mixedRouterDetails.length > 0) {
    summaryParts.push(mixedRouterDetails.join(' '));
  }
  if (customContextIssues.length > 0) {
    summaryParts.push(`${customContextIssues.length} problema(s) de Contexto React.`);
  }
  if (pkgCheck.issues.length > 0) {
    summaryParts.push(pkgCheck.issues.map((i) => i.message).join(' '));
  }
  if (importExportIssues.length > 0) {
    summaryParts.push(`${importExportIssues.length} problema(s) de imports/exports.`);
  }

  return {
    projectPath,
    hasReact: pkgCheck.hasReact || entryPointFiles.length > 0,
    hasReactRouter,
    entryPointFiles,
    appFiles,
    routerInstantiations,
    hookUsages,
    duplicateRouters: duplicateRouterDetails.length > 0,
    duplicateRouterDetails,
    mixedRouterConfigs: hasMixed,
    mixedRouterDetails,
    missingRouterProvider,
    hooksOutsideRouter: dedupedHooksOutside,
    customContextIssues,
    packageIssues: pkgCheck.issues,
    responsibleFiles: Array.from(responsible),
    importExportIssues,
    detectedVersions: pkgCheck.versions,
    summary:
      summaryParts.length > 0
        ? summaryParts.join(' | ')
        : hasReactRouter
          ? `Árbol React Router saludable (${routerInstantiations.length} router(s), ${hookUsages.length} uso(s)).`
          : 'Proyecto sin React Router detectado.',
  };
}

// ---------------------------------------------------------------------------
// 3. Generalized Runtime & Framework Error Classifier + Root-Cause Engine
// ---------------------------------------------------------------------------

export function diagnoseRuntimeError(
  errorText: string,
  options?: {
    projectPath?: string;
    projectId?: string;
    stackTrace?: string;
  }
): RuntimeErrorDiagnosis {
  const combined = redactSecrets(
    [errorText || '', options?.stackTrace || ''].filter(Boolean).join('\n')
  ).trim();
  const lower = combined.toLowerCase();
  const stackLocations = parseErrorStackLocations(combined);
  const projectPath = options?.projectPath?.trim() || '';
  const hasWorkspace = Boolean(projectPath && fs.existsSync(projectPath));

  const pipelineStages: RepairPipelineStage[] = [
    'ERROR_DETECTADO',
    'DIAGNOSTICO',
    'LOCALIZACION',
    'REPARACION_INCREMENTAL',
    'VALIDACION',
    'RESULTADO',
  ];

  let family: RuntimeErrorFamily = 'unknown';
  let subType = 'unclassified';
  let severity: 'error' | 'warning' | 'critical' = 'error';
  let detected = isRuntimeOrFrameworkErrorText(combined);
  const probableCauses: string[] = [];
  const evidence: string[] = [];
  const incrementalRules: string[] = [
    'Reutilizar la arquitectura y archivos existentes; NO reconstruir la aplicación ni crear componentes paralelos.',
    'Modificar únicamente los archivos estrictamente necesarios mediante bloques "edits" o diff puntual.',
    'No instalar dependencias innecesarias ni degradar versiones mayores de librerías sin justificación.',
  ];
  const proposedFixSteps: string[] = [];

  const isUseContextNull =
    /\buseContext\s*\([^)]*\)\s*(?:is|===?)\s*(?:null|undefined)\b/i.test(combined) ||
    /\bTypeError:\s*[A-Za-z_$][\w$]*\.useContext\s*\(\s*\.\.\.\s*\)\s*is\s*null\b/i.test(combined);
  const mentionsReactRouter =
    /\breact-router(?:-dom)?\b/i.test(lower) ||
    stackLocations.some((l) => Boolean(l.packageName && /react-router/.test(l.packageName))) ||
    /\b(?:useNavigate|useLocation|useParams|useRoutes|useSearchParams|useInRouterContext|BrowserRouter|HashRouter|RouterProvider|createBrowserRouter)\b/.test(
      combined
    );

  // Classify family deterministically
  if (
    (isUseContextNull && mentionsReactRouter) ||
    /\b(?:useNavigate|useLocation|useParams|useRoutes|useSearchParams|useHref|useMatch|useOutlet)\s*\(\s*\)\s*may\s+be\s+used\s+only\s+in\s+the\s+context\s+of\s+a\s+<Router>/i.test(
      combined
    ) ||
    /\bYou\s+cannot\s+render\s+a\s+<Router>\s+inside\s+another\s+<Router>/i.test(combined) ||
    /\bNo\s+routes\s+matched\s+location\b/i.test(combined) ||
    (mentionsReactRouter && detected)
  ) {
    detected = true;
    family = 'react_router';
    const isLivePreviewPathMismatch =
      /no\s+routes\s+matched\s+location/i.test(combined) &&
      /\/live-preview\/p\//i.test(combined);
    subType = isLivePreviewPathMismatch
      ? 'preview_router_basename'
      : isUseContextNull
        ? 'use_context_null_router'
        : /inside\s+another\s+<Router>/i.test(combined)
          ? 'nested_duplicate_router'
          : /no\s+routes\s+matched/i.test(combined)
            ? 'missing_route_match'
            : 'router_context_error';
    if (isLivePreviewPathMismatch) {
      probableCauses.push(
        'La vista previa aislada sirve la app bajo /live-preview/p/<token>/index.html dentro de un iframe sandbox con origen opaco, y <BrowserRouter> lee esa ruta del servidor en lugar de "/".'
      );
      proposedFixSteps.push(
        'NO modifiques las rutas de la app para incluir /live-preview/p/...; el entorno Live Preview debe adaptar BrowserRouter/createBrowserRouter a MemoryRouter/createMemoryRouter únicamente en la respuesta de vista previa (o usar HashRouter si se requiere URL hash).'
      );
    } else {
      probableCauses.push(
        'Se utiliza un hook de React Router (useNavigate, useLocation, useParams, useRoutes, etc.) fuera del contexto de un Router.',
        'La aplicación no está envuelta correctamente en <BrowserRouter>, <HashRouter> o <RouterProvider>.',
        'Existen versiones incompatibles o duplicadas de react, react-dom o react-router / react-router-dom.',
        'Se mezclan configuraciones distintas de React Router (ej. <BrowserRouter> + RouterProvider/createBrowserRouter).',
        'Un componente consume hooks de navegación sin estar dentro de la jerarquía principal del Router.'
      );
      proposedFixSteps.push(
        'Inspeccionar el punto de entrada (main.tsx/main.jsx), App.tsx y los componentes que importan hooks de react-router/react-router-dom.',
        'Verificar si el componente que llama al hook se renderiza fuera o al mismo nivel del <BrowserRouter>/<RouterProvider>.',
        'Si el hook está en el mismo componente que monta <BrowserRouter>, extraer el contenido interior a un componente hijo dentro del Router.',
        'Eliminar cualquier <BrowserRouter> duplicado o alinear versiones de react/react-dom/react-router si hay instancias duplicadas.'
      );
    }
    incrementalRules.push(
      'Reutilizar el Router existente cuando sea posible.',
      'NO agregar otro <BrowserRouter> si ya existe uno en la jerarquía.',
      'NO cambiar de React Router v7 a v6 ni alterar versiones sin evidencia real de incompatibilidad.'
    );
  } else if (
    isUseContextNull ||
    /\bInvalid\s+hook\s+call\b/i.test(combined) ||
    /\bRendered\s+(?:more|fewer)\s+hooks\s+than\b/i.test(combined) ||
    /\bToo\s+many\s+re-renders\b/i.test(combined) ||
    /\bMinified\s+React\s+error\b/i.test(combined) ||
    /\buseState|useEffect|useContext|useReducer|useMemo|useCallback\b/i.test(combined)
  ) {
    detected = true;
    family = 'react_hooks_context';
    subType = isUseContextNull
      ? 'use_context_null'
      : /invalid\s+hook\s+call/i.test(combined)
        ? 'invalid_hook_call'
        : /more|fewer\s+hooks/i.test(combined)
          ? 'conditional_hooks'
          : /too\s+many\s+re-renders/i.test(combined)
            ? 'infinite_rerender'
            : 'react_hook_or_context_error';
    probableCauses.push(
      'Un hook de React se invoca fuera de un componente funcional o de forma condicional/después de un return temprano.',
      'Falta un Provider de contexto por encima del componente que ejecuta useContext(...).',
      'Existen copias duplicadas o versiones incompatibles de react y react-dom en node_modules o import map (esm.sh).',
      'Actualización de estado incondicional durante render provoca bucle de re-renderizados.'
    );
    proposedFixSteps.push(
      'Revisar orden e invariantes de hooks y el árbol de Providers desde main.tsx hasta el componente origen.',
      'Asegurar que el Context.Provider envuelva a todos sus consumidores sin duplicar instancias de React.'
    );
  } else if (
    /\bElement\s+type\s+is\s+invalid\b/i.test(combined) ||
    /\bObjects\s+are\s+not\s+valid\s+as\s+a\s+React\s+child\b/i.test(combined) ||
    /\bReact\.\w+\s+is\s+not\s+a\s+function\b/i.test(combined) ||
    /\bProperty\s+['"]?\w+['"]?\s+is\s+missing\s+in\s+type\b/i.test(combined)
  ) {
    detected = true;
    family = 'component_contract';
    subType = /element\s+type\s+is\s+invalid/i.test(combined)
      ? 'invalid_element_type'
      : /not\s+valid\s+as\s+a\s+react\s+child/i.test(combined)
        ? 'invalid_react_child'
        : 'component_props_mismatch';
    probableCauses.push(
      'Confusión entre export default y export nombrado al importar un componente React.',
      'Un componente recibe props con nombre/tipo incorrecto o se intenta renderizar un objeto plano en JSX.'
    );
    proposedFixSteps.push(
      'Comparar el export real del archivo proveedor con el import del consumidor y ajustar únicamente la firma/importación afectada.'
    );
  } else if (
    /\bTS\d{4}\b/i.test(combined) ||
    /\bType\s+'.+'\s+is\s+not\s+assignable\s+to\s+type\b/i.test(combined) ||
    /\bCannot\s+find\s+name\b/i.test(combined) ||
    /\bDuplicate\s+identifier\b/i.test(combined) ||
    /\bModule\s+['"].+['"]\s+has\s+no\s+exported\s+member\b/i.test(combined)
  ) {
    detected = true;
    family = 'typescript';
    subType = /TS2307|Cannot\s+find\s+module/i.test(combined)
      ? 'ts_missing_module'
      : /TS2339|does\s+not\s+exist\s+on\s+type/i.test(combined)
        ? 'ts_missing_property'
        : /TS2613|TS2614|has\s+no\s+exported\s+member/i.test(combined)
          ? 'ts_export_mismatch'
          : /TS2451|Duplicate\s+identifier/i.test(combined)
            ? 'ts_duplicate_declaration'
            : 'ts_type_error';
    probableCauses.push(
      'Desajuste de tipos, interfaces, imports/exports o declaraciones duplicadas en TypeScript.'
    );
    proposedFixSteps.push(
      'Corregir el tipo, import o export exacto en el archivo reportado sin usar @ts-ignore ni "as any" injustificados.'
    );
  } else if (
    /\b(?:Failed\s+to\s+resolve\s+import|(?:does\s+not|doesn'?t)\s+provide\s+an\s+export\s+named|provide\s+an\s+export\s+named\s*:|Pre-transform\s+error|Optimized\s+dependency|\[vite\])/i.test(
      combined
    )
  ) {
    detected = true;
    family = 'vite_bundler';
    subType = /failed\s+to\s+resolve\s+import/i.test(combined)
      ? 'vite_unresolved_import'
      : /provide\s+an\s+export/i.test(combined)
        ? 'vite_export_mismatch'
        : 'vite_transform_error';
    probableCauses.push(
      'Ruta de import incorrecta, extensión faltante, dependencia no instalada/optimizada en Vite o import nombrado sobre un paquete CJS/UMD que solo expone export default en ESM/esm.sh (ej. file-saver, jszip, papaparse, dompurify, js-cookie, crypto-js).'
    );
    proposedFixSteps.push(
      'Verificar la ruta relativa exacta, casing de archivo y exports reales del módulo (default vs nombrado). Para paquetes CJS/UMD sin export nombrado en ESM, usar import por defecto o preferir APIs nativas del navegador (ej. Blob + URL.createObjectURL + <a download> en vez de file-saver).'
    );
  } else if (
    /\b(?:Cannot\s+find\s+module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|peer\s+dep|ERESOLVE|version\s+mismatch)\b/i.test(
      combined
    )
  ) {
    detected = true;
    family = 'dependencies';
    subType = /peer\s+dep|ERESOLVE|version\s+mismatch/i.test(combined)
      ? 'dependency_version_conflict'
      : 'missing_dependency';
    probableCauses.push(
      'Dependencia npm faltante en package.json o conflicto de versiones peer entre paquetes.'
    );
    proposedFixSteps.push(
      'Verificar package.json e imports reales antes de declarar únicamente la dependencia estrictamente necesaria.'
    );
  } else if (
    /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|Cannot\s+read\s+properties|is\s+not\s+a\s+function|is\s+not\s+defined|Maximum\s+call\s+stack)\b/i.test(
      combined
    )
  ) {
    detected = true;
    family = 'javascript_runtime';
    subType = /ReferenceError|is\s+not\s+defined/i.test(combined)
      ? 'js_reference_error'
      : /SyntaxError/i.test(combined)
        ? 'js_syntax_error'
        : /Maximum\s+call\s+stack/i.test(combined)
          ? 'js_stack_overflow'
          : 'js_type_error';
    probableCauses.push(
      'Referencia indefinida, acceso a propiedad sobre null/undefined, error de sintaxis o invocación inválida en tiempo de ejecución.'
    );
    proposedFixSteps.push(
      'Inspeccionar la línea y el flujo de datos del origen del error antes de añadir validaciones puntuales o corregir la referencia.'
    );
  }

  // Deep workspace inspection (never assume cause without checking real code!)
  let routerInspection: ReactRouterContextInspection | undefined;
  let responsibleFiles: string[] = [];
  let inspectedFiles: string[] = [];
  let entryPoints: string[] = [];
  let confirmedByWorkspace = false;
  let rootCauseHypothesis = probableCauses[0] || 'Causa pendiente de inspección del código fuente.';

  if (hasWorkspace) {
    routerInspection = inspectReactRouterAndContextHealth(projectPath, stackLocations);
    entryPoints = [...routerInspection.entryPointFiles, ...routerInspection.appFiles];
    inspectedFiles = Array.from(
      new Set([
        ...entryPoints,
        ...routerInspection.routerInstantiations.map((r) => r.file),
        ...routerInspection.hookUsages.map((h) => h.file),
        ...routerInspection.responsibleFiles,
      ])
    );

    if (
      family === 'react_router' ||
      family === 'react_hooks_context' ||
      routerInspection.duplicateRouters ||
      routerInspection.missingRouterProvider ||
      routerInspection.hooksOutsideRouter.length > 0 ||
      routerInspection.mixedRouterConfigs
    ) {
      if (
        family === 'unknown' &&
        (routerInspection.duplicateRouters ||
          routerInspection.missingRouterProvider ||
          routerInspection.hooksOutsideRouter.length > 0)
      ) {
        family = 'react_router';
        detected = true;
      }

      if (routerInspection.hooksOutsideRouter.length > 0) {
        confirmedByWorkspace = true;
        const first = routerInspection.hooksOutsideRouter[0];
        rootCauseHypothesis = first.reason || `${first.symbol} en ${first.file}:${first.line} se ejecuta fuera del Router.`;
        evidence.push(
          ...routerInspection.hooksOutsideRouter.map(
            (h) => `${h.file}:${h.line} — ${h.reason || `${h.symbol} fuera de contexto Router.`}`
          )
        );
      } else if (routerInspection.missingRouterProvider) {
        confirmedByWorkspace = true;
        rootCauseHypothesis =
          'No existe ningún proveedor de Router (<BrowserRouter>, <HashRouter>, <MemoryRouter> o <RouterProvider>) envolviendo la aplicación.';
        evidence.push(routerInspection.summary);
      } else if (routerInspection.duplicateRouters) {
        confirmedByWorkspace = true;
        rootCauseHypothesis = routerInspection.duplicateRouterDetails.join(' ');
        evidence.push(...routerInspection.duplicateRouterDetails);
      } else if (routerInspection.mixedRouterConfigs) {
        confirmedByWorkspace = true;
        rootCauseHypothesis = routerInspection.mixedRouterDetails.join(' ');
        evidence.push(...routerInspection.mixedRouterDetails);
      } else if (routerInspection.packageIssues.some((i) => i.severity === 'error')) {
        confirmedByWorkspace = true;
        const firstPkg = routerInspection.packageIssues.find((i) => i.severity === 'error')!;
        rootCauseHypothesis = firstPkg.message;
        evidence.push(...routerInspection.packageIssues.map((i) => i.message));
      } else if (routerInspection.customContextIssues.length > 0) {
        confirmedByWorkspace = true;
        rootCauseHypothesis = routerInspection.customContextIssues[0].message;
        evidence.push(...routerInspection.customContextIssues.map((c) => c.message));
      }

      if (routerInspection.importExportIssues.length > 0) {
        evidence.push(
          ...routerInspection.importExportIssues.map(
            (ie) => `${ie.file}:${ie.line} — ${ie.message}`
          )
        );
      }
      responsibleFiles = routerInspection.responsibleFiles;
    }
  } else {
    evidence.push(
      'No se proporcionó un workspace local para confirmar la causa raíz; las causas listadas son hipótesis basadas únicamente en el mensaje/stack trace.'
    );
  }

  // Include explicit local stack trace files
  for (const loc of stackLocations) {
    if (loc.file && !responsibleFiles.includes(loc.file)) {
      responsibleFiles.push(loc.file);
    }
    if (loc.isCdnUrl && loc.packageName) {
      evidence.push(
        `Origen CDN detectado: ${loc.packageName}${loc.packageVersion ? `@${loc.packageVersion}` : ''}${loc.cdnExternals?.length ? ` (externals: ${loc.cdnExternals.join(', ')})` : ''}.`
      );
    }
  }

  // Fallback entry points for React Router errors when no specific file was isolated
  if (responsibleFiles.length === 0 && entryPoints.length > 0) {
    responsibleFiles = entryPoints.slice(0, 2);
  }

  // Minimal agent recommendation: 1 specialized agent for localized errors
  const isMultiFile =
    responsibleFiles.length > 1 ||
    Boolean(routerInspection?.duplicateRouters) ||
    Boolean(routerInspection?.mixedRouterConfigs) ||
    Boolean(routerInspection?.packageIssues.some((i) => i.severity === 'error'));

  const recommendedScope: RuntimeErrorDiagnosis['recommendedScope'] = isMultiFile
    ? 'multi_file'
    : 'single_file';
  const recommendedAgents = isMultiFile ? Math.min(3, Math.max(2, responsibleFiles.length)) : 1;
  const recommendedRoles: RuntimeErrorDiagnosis['recommendedRoles'] =
    family === 'react_router' || family === 'react_hooks_context' || family === 'component_contract'
      ? isMultiFile
        ? ['frontend_developer', 'build_fixer']
        : ['frontend_developer']
      : family === 'typescript' || family === 'vite_bundler' || family === 'dependencies'
        ? isMultiFile
          ? ['build_fixer', 'frontend_developer']
          : ['build_fixer']
        : ['build_fixer'];

  if (routerInspection && !confirmedByWorkspace && family === 'react_router') {
    rootCauseHypothesis =
      'No se confirmó un hook fuera de Router en el análisis estático; verifica instancias duplicadas de react/react-router (esm.sh o node_modules) y el árbol dinámico de renderizado.';
  }

  const summary = detected
    ? `[${family}/${subType}] ${rootCauseHypothesis}`
    : 'No se detectó un error de tiempo de ejecución o compilación específico.';

  return {
    detected,
    family,
    subType,
    severity,
    errorMessage: combined.slice(0, 1200),
    stackLocations,
    probableCauses,
    rootCauseHypothesis,
    confirmedByWorkspace,
    responsibleFiles,
    inspectedFiles,
    entryPoints,
    recommendedScope,
    recommendedAgents,
    recommendedRoles,
    incrementalRules,
    proposedFixSteps,
    evidence,
    routerInspection,
    pipelineStages,
    projectContext:
      options?.projectId || projectPath
        ? {
            ...(options?.projectId ? { projectId: options.projectId } : {}),
            ...(projectPath ? { projectPath } : {}),
          }
        : undefined,
    summary,
  };
}

// ---------------------------------------------------------------------------
// 4. Shared Prompt Formatter for Gemini, CodingAgent & Chat Global Agents
// ---------------------------------------------------------------------------

export function formatDiagnosticPromptBlock(diagnosis: RuntimeErrorDiagnosis): string {
  if (!diagnosis.detected) return '';
  const lines: string[] = [
    `DIAGNÓSTICO ESTRUCTURADO COMPARTIDO (${diagnosis.family} / ${diagnosis.subType}):`,
    `- Flujo obligatorio: ${diagnosis.pipelineStages.join(' → ')}`,
    `- Hipótesis de causa raíz${diagnosis.confirmedByWorkspace ? ' (CONFIRMADA EN CÓDIGO)' : ' (PENDIENTE DE CONFIRMAR EN CÓDIGO)'}: ${diagnosis.rootCauseHypothesis}`,
  ];
  if (diagnosis.projectContext?.projectId || diagnosis.projectContext?.projectPath) {
    lines.push(
      `- Contexto del proyecto conservado: projectId=${diagnosis.projectContext.projectId || 'local'}, projectPath=${diagnosis.projectContext.projectPath || 'N/A'}`
    );
  }
  if (diagnosis.responsibleFiles.length > 0) {
    lines.push(`- Archivos responsables / candidatos: ${diagnosis.responsibleFiles.join(', ')}`);
  }
  if (diagnosis.entryPoints.length > 0) {
    lines.push(`- Puntos de entrada inspeccionados: ${diagnosis.entryPoints.join(', ')}`);
  }
  if (diagnosis.evidence.length > 0) {
    lines.push(`- Evidencia observada:\n  * ${diagnosis.evidence.slice(0, 8).join('\n  * ')}`);
  }
  if (diagnosis.probableCauses.length > 0 && !diagnosis.confirmedByWorkspace) {
    lines.push(
      `- Causas posibles a comprobar (NO asumir sin revisar el código real):\n  * ${diagnosis.probableCauses.slice(0, 6).join('\n  * ')}`
    );
  }
  if (diagnosis.incrementalRules.length > 0) {
    lines.push(`- Reglas estrictas de reparación incremental:\n  * ${diagnosis.incrementalRules.join('\n  * ')}`);
  }
  if (diagnosis.proposedFixSteps.length > 0) {
    lines.push(`- Estrategia mínima recomendada:\n  * ${diagnosis.proposedFixSteps.join('\n  * ')}`);
  }
  lines.push(
    '- Consenso obligatorio: todos los agentes deben partir de ESTE mismo diagnóstico compartido y evitar soluciones contradictorias.',
    '- Validación obligatoria: no declares el error solucionado solo por generar un parche; ejecuta TypeScript, ESLint (si existe), tests y build, y aclara explícitamente si no es posible comprobar la ejecución real en navegador.'
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 5. Post-Repair Validation for React / React Router / Imports / Versions
// ---------------------------------------------------------------------------

export function validateReactAndRouterHealth(
  projectPath: string,
  options?: {
    runtimeBrowserExecuted?: boolean;
    runtimeBrowserNote?: string;
  }
): ReactRouterValidationReport {
  if (!projectPath || !fs.existsSync(projectPath)) {
    return {
      ok: true,
      checkedFiles: 0,
      hasReactRouter: false,
      duplicateRouters: false,
      mixedRouterConfigs: false,
      hooksOutsideRouter: [],
      packageIssues: [],
      importExportIssues: [],
      errors: [],
      warnings: [],
      runtimeBrowserExecuted: false,
      runtimeVerificationNote:
        'Workspace no disponible en disco; no se ejecutó validación estructural ni navegador real.',
      summary: 'Validación React/Router omitida: workspace no encontrado.',
    };
  }

  const inspection = inspectReactRouterAndContextHealth(projectPath);
  const errors: string[] = [];
  const warnings: string[] = [];

  if (inspection.missingRouterProvider) {
    errors.push(
      `Falta proveedor de Router (<BrowserRouter>/<HashRouter>/<RouterProvider>) para los hooks de React Router utilizados.`
    );
  }
  for (const h of inspection.hooksOutsideRouter) {
    errors.push(
      `[REACT_ROUTER_CONTEXT] ${h.file}:${h.line} — ${h.reason || `${h.symbol}() ejecutado fuera de contexto Router.`}`
    );
  }
  if (inspection.duplicateRouters) {
    errors.push(
      `[DUPLICATE_ROUTER] ${inspection.duplicateRouterDetails.join(' ')}`
    );
  }
  if (inspection.mixedRouterConfigs) {
    errors.push(
      `[MIXED_ROUTER_API] ${inspection.mixedRouterDetails.join(' ')}`
    );
  }
  for (const ctx of inspection.customContextIssues) {
    if (ctx.kind === 'hook_in_provider_component' || ctx.kind === 'missing_provider') {
      errors.push(`[REACT_CONTEXT] ${ctx.file}:${ctx.line} — ${ctx.message}`);
    }
  }
  for (const pkgIssue of inspection.packageIssues) {
    if (pkgIssue.severity === 'error') {
      errors.push(`[DEPENDENCY_COMPAT] ${pkgIssue.message}`);
    } else {
      warnings.push(`[DEPENDENCY_COMPAT] ${pkgIssue.message}`);
    }
  }
  for (const ie of inspection.importExportIssues) {
    errors.push(`[IMPORT_EXPORT] ${ie.file}:${ie.line} — ${ie.message}`);
  }

  // Proactive check: warn when project files use named imports from default-only CJS/UMD packages
  // that break native browser ESM (e.g. esm.sh) unless switched to default import or Web APIs.
  const defaultOnlyCjsLibs = new Map<string, string>([
    ['file-saver', 'Usa API nativa Blob + URL.createObjectURL + <a download> o import por defecto (import saveAs from "file-saver").'],
    ['jszip', 'Usa import por defecto (import JSZip from "jszip").'],
    ['papaparse', 'Usa import por defecto (import Papa from "papaparse").'],
    ['dompurify', 'Usa import por defecto (import DOMPurify from "dompurify").'],
    ['js-cookie', 'Usa import por defecto (import Cookies from "js-cookie").'],
    ['crypto-js', 'Usa Web Crypto API (crypto.subtle) o import por defecto (import CryptoJS from "crypto-js").'],
  ]);
  for (const rel of listProjectFiles(projectPath, 200)) {
    if (!/\.(tsx|ts|jsx|js|mjs|cjs)$/i.test(rel)) continue;
    try {
      const content = stripComments(fs.readFileSync(path.join(projectPath, rel), 'utf-8'));
      const rx = /\bimport\s+(?!type\b)(?:[\w$]+\s*,\s*)?\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g;
      for (const m of content.matchAll(rx)) {
        const pkg = m[2];
        const hint = defaultOnlyCjsLibs.get(pkg);
        if (!hint) continue;
        const nonTypeNames = m[1]
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s && !/^type\s+/.test(s));
        if (nonTypeNames.length > 0) {
          const line = getLineNumberAt(content, m.index ?? 0);
          warnings.push(
            `[ESM_DEFAULT_IMPORT] ${rel}:${line} — Import nombrado { ${nonTypeNames.join(', ')} } desde "${pkg}" (paquete CJS/UMD con solo export default en ESM nativo). ${hint}`
          );
        }
      }
    } catch {
      // ignore unreadable file
    }
  }

  const runtimeBrowserExecuted = Boolean(options?.runtimeBrowserExecuted);
  const runtimeVerificationNote = runtimeBrowserExecuted
    ? options?.runtimeBrowserNote || 'Se comprobó ejecución en navegador/preview real.'
    : 'Solo se ejecutó validación estática/build/tests; no fue posible ejecutar la aplicación en un navegador real para confirmar el comportamiento en tiempo de ejecución.';

  const ok = errors.length === 0;
  return {
    ok,
    checkedFiles:
      inspection.entryPointFiles.length +
      inspection.appFiles.length +
      inspection.routerInstantiations.length +
      inspection.hookUsages.length +
      inspection.responsibleFiles.length,
    hasReactRouter: inspection.hasReactRouter,
    duplicateRouters: inspection.duplicateRouters,
    mixedRouterConfigs: inspection.mixedRouterConfigs,
    hooksOutsideRouter: inspection.hooksOutsideRouter,
    packageIssues: inspection.packageIssues,
    importExportIssues: inspection.importExportIssues,
    errors,
    warnings,
    runtimeBrowserExecuted,
    runtimeVerificationNote,
    summary: ok
      ? `Validación React/Router sin errores (sin routers duplicados, hooks en contexto correcto, imports/exports verificados). ${runtimeVerificationNote}`
      : `Validación React/Router detectó ${errors.length} error(es): ${errors.slice(0, 3).join(' | ')}`,
  };
}
