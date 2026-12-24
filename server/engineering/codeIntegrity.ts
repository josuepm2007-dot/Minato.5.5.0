/**
 * Permanent integrity guards shared across Global Chat, Orchestrator, Workspace,
 * and Live Studio to prevent:
 * 1. Corrupt / placeholder JSON files (e.g. `package.json` containing `"..."`).
 * 2. Standalone ellipsis placeholder source files (`...`).
 * 3. React 18/19 `react-dom` root API imports (`createRoot`, `hydrateRoot`)
 *    imported from `'react-dom'` instead of `'react-dom/client'`, which crash
 *    in native browser ESM (`esm.sh/react-dom@19.0.0` does not export `createRoot`).
 */

const REACT_DOM_CLIENT_EXPORTS = new Set(['createRoot', 'hydrateRoot']);

export interface JsonIntegrityResult {
  valid: boolean;
  error?: string;
  isPlaceholder?: boolean;
}

export interface ReactDomNormalizationResult {
  code: string;
  rewrittenCount: number;
}

/**
 * Detects files whose entire content is just an ellipsis placeholder
 * (optionally wrapped in braces or comments), e.g.:
 *   ...
 *   // ...
 *   { ... }
 */
export function isStandaloneEllipsisPlaceholder(content: string): boolean {
  const raw = String(content || '');
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^(?:\.\.\.|…)$/.test(trimmed)) return true;

  // Strip JS/JSON comments and check what remains
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .trim();

  if (!stripped) return false;
  if (/^(?:\.\.\.|…)$/.test(stripped)) return true;
  if (/^[\{\[]\s*(?:\.\.\.|…)\s*[\}\]]$/.test(stripped)) return true;
  return false;
}

/**
 * Validates JSON file integrity fail-closed.
 * For `package.json`, also guarantees the parsed root is a plain object.
 */
export function validateJsonContent(filePath: string, content: string): JsonIntegrityResult {
  const raw = String(content ?? '');
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, error: 'Archivo JSON vacío.', isPlaceholder: true };
  }
  if (isStandaloneEllipsisPlaceholder(raw)) {
    return {
      valid: false,
      error: 'Contenido placeholder ("...") no es JSON válido.',
      isPlaceholder: true,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const baseName = filePath.split(/[\\/]+/).pop()?.toLowerCase() || '';
  if (baseName === 'package.json') {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        valid: false,
        error: 'package.json debe contener un objeto JSON raíz válido.',
      };
    }
  }
  return { valid: true };
}

function isPackageJsonPath(filePath: string): boolean {
  return (filePath.split(/[\\/]+/).pop()?.toLowerCase() || '') === 'package.json';
}

export function isPackageJsonFile(filePath: string): boolean {
  return isPackageJsonPath(filePath);
}

/**
 * Rewrites React 18/19 client-entry imports (`createRoot`, `hydrateRoot`) from
 * `'react-dom'` to `'react-dom/client'`, preserving aliases, other named/default
 * imports from `'react-dom'`, and leaving `'react-dom/client'` untouched.
 *
 * Also handles `import ReactDOM from 'react-dom'` when `ReactDOM.createRoot` or
 * `ReactDOM.hydrateRoot` is called in the same module.
 */
export function normalizeReactDomClientImports(codeText: string): ReactDomNormalizationResult {
  if (!codeText || !/['"]react-dom['"]/.test(codeText)) {
    return { code: codeText, rewrittenCount: 0 };
  }
  if (!/\b(?:createRoot|hydrateRoot)\b/.test(codeText)) {
    return { code: codeText, rewrittenCount: 0 };
  }

  let rewrittenCount = 0;
  let result = codeText;

  // 1. Named imports (with optional default import, formatted or minified):
  //    import { createRoot } from 'react-dom';
  //    import{createRoot}from"react-dom";
  //    import ReactDOM, { createRoot as cr, createPortal } from "react-dom";
  const namedImportRx =
    /\bimport\s*(?:([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*)?\{([^}]+)\}\s*from\s*(['"])react-dom\3\s*;?/g;

  result = result.replace(
    namedImportRx,
    (fullMatch, defaultLocal: string | undefined, specBlock: string, quote: string) => {
      const specs = specBlock
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);

      const keepSpecs: string[] = [];
      const clientSpecs: string[] = [];

      for (const spec of specs) {
        if (/^type\s+/.test(spec)) {
          keepSpecs.push(spec);
          continue;
        }
        const m = spec.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/);
        if (m && REACT_DOM_CLIENT_EXPORTS.has(m[1])) {
          clientSpecs.push(spec);
        } else {
          keepSpecs.push(spec);
        }
      }

      if (clientSpecs.length === 0) {
        return fullMatch;
      }

      rewrittenCount += clientSpecs.length;
      const lines: string[] = [];
      if (defaultLocal && keepSpecs.length > 0) {
        lines.push(`import ${defaultLocal}, { ${keepSpecs.join(', ')} } from ${quote}react-dom${quote};`);
      } else if (defaultLocal) {
        lines.push(`import ${defaultLocal} from ${quote}react-dom${quote};`);
      } else if (keepSpecs.length > 0) {
        lines.push(`import { ${keepSpecs.join(', ')} } from ${quote}react-dom${quote};`);
      }
      lines.push(`import { ${clientSpecs.join(', ')} } from ${quote}react-dom/client${quote};`);
      return lines.join('\n');
    }
  );

  // 2. Default import calling ReactDOM.createRoot(...) or ReactDOM.hydrateRoot(...)
  const defaultImportRx =
    /\bimport\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s*(['"])react-dom\2\s*;?/g;

  const defaultMatches = [...result.matchAll(defaultImportRx)];
  for (const match of defaultMatches) {
    const fullMatch = match[0];
    const localName = match[1];
    const quote = match[2];
    const createRootCallRx = new RegExp(`\\b${localName}\\s*\\.\\s*createRoot\\b`, 'g');
    const hydrateRootCallRx = new RegExp(`\\b${localName}\\s*\\.\\s*hydrateRoot\\b`, 'g');
    const usesCreateRoot = createRootCallRx.test(result);
    const usesHydrateRoot = hydrateRootCallRx.test(result);
    if (!usesCreateRoot && !usesHydrateRoot) continue;

    // Check if the default identifier is used for anything else besides createRoot/hydrateRoot
    const strippedCalls = result
      .replace(new RegExp(`\\bimport\\s+${localName}\\s+from\\s*['"]react-dom['"]\\s*;?`), '')
      .replace(new RegExp(`\\b${localName}\\s*\\.\\s*(?:createRoot|hydrateRoot)\\b`, 'g'), '');
    const stillUsed = new RegExp(`\\b${localName}\\b`).test(strippedCalls);

    if (!stillUsed) {
      result = result.replace(
        fullMatch,
        `import ${localName} from ${quote}react-dom/client${quote};`
      );
      rewrittenCount += 1;
    } else {
      const additions: string[] = [];
      if (usesCreateRoot) {
        additions.push('createRoot as __minatoCreateRoot');
        result = result.replace(
          new RegExp(`\\b${localName}\\s*\\.\\s*createRoot\\b`, 'g'),
          '__minatoCreateRoot'
        );
        rewrittenCount += 1;
      }
      if (usesHydrateRoot) {
        additions.push('hydrateRoot as __minatoHydrateRoot');
        result = result.replace(
          new RegExp(`\\b${localName}\\s*\\.\\s*hydrateRoot\\b`, 'g'),
          '__minatoHydrateRoot'
        );
        rewrittenCount += 1;
      }
      result = result.replace(
        fullMatch,
        `${fullMatch}\nimport { ${additions.join(', ')} } from ${quote}react-dom/client${quote};`
      );
    }
  }

  return { code: result, rewrittenCount };
}

/**
 * Applies `normalizeReactDomClientImports` to JS/TS/JSX/TSX module files,
 * and inside `<script ...>` module tags of HTML files.
 */
export function normalizeReactDomForFile(
  filePath: string,
  content: string
): ReactDomNormalizationResult {
  const lower = filePath.toLowerCase();
  if (/\.(?:jsx?|mjs|cjs|tsx?|mts|cts)$/.test(lower)) {
    return normalizeReactDomClientImports(content);
  }
  if (/\.html?$/.test(lower)) {
    let total = 0;
    const updated = content.replace(
      /(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi,
      (full, openTag: string, body: string, closeTag: string) => {
        if (/\bsrc\s*=/i.test(openTag)) return full;
        const norm = normalizeReactDomClientImports(body);
        if (norm.rewrittenCount === 0) return full;
        total += norm.rewrittenCount;
        return `${openTag}${norm.code}${closeTag}`;
      }
    );
    return { code: updated, rewrittenCount: total };
  }
  return { code: content, rewrittenCount: 0 };
}

export interface RouterProviderNormalizationResult {
  code: string;
  rewritten: boolean;
}

/**
 * Detects `<RouterProvider router={window.__ROUTER__} />` (raw JSX or esbuild-compiled
 * jsx/jsxDEV/createElement) where `window.__ROUTER__` is never assigned in the module.
 */
export function detectUndefinedRouterProvider(codeText: string): boolean {
  if (!codeText || !/\bRouterProvider\b/.test(codeText)) return false;
  if (!/window\s*\.\s*__ROUTER__\b/.test(codeText)) return false;
  if (/window\s*\.\s*__ROUTER__\s*=/.test(codeText)) return false;
  return true;
}

/**
 * Permanently prevents `TypeError: can't access property "state", e is undefined`
 * caused by LLM-generated entry files that import `App` yet render
 * `<RouterProvider router={window.__ROUTER__} />` without ever initializing `window.__ROUTER__`.
 *
 * Works on BOTH:
 * - Raw JSX/TSX source (Orchestrator / Global Chat write pipelines)
 * - esbuild-transformed ESM output (`jsx`, `jsxDEV`, `React.createElement`) in Live Studio
 *
 * Leaves valid data routers (`createBrowserRouter` + `<RouterProvider router={router} />`)
 * and modules that assign `window.__ROUTER__ = ...` completely untouched.
 */
export function normalizeBrokenMainRouterProvider(
  codeText: string
): RouterProviderNormalizationResult {
  if (!detectUndefinedRouterProvider(codeText)) {
    return { code: codeText, rewritten: false };
  }
  const appImportMatch = codeText.match(
    /\bimport\s+(?:([A-Za-z_$][A-Za-z0-9_$]*)|\{\s*App(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s*\})\s+from\s*['"]\.\/App(?:\.[a-z]+)?['"]/
  );
  // Also match esbuild-bundled identifiers after `./App` has been inlined (e.g. App_default, function App)
  const appIdent =
    appImportMatch?.[1] ||
    appImportMatch?.[2] ||
    (/\bApp_default\b/.test(codeText)
      ? 'App_default'
      : /\b(?:function|const|class)\s+App\b/.test(codeText)
        ? 'App'
        : '');
  if (!appIdent) {
    return { code: codeText, rewritten: false };
  }

  let updated = codeText;
  let rewritten = false;

  // 1. Raw JSX: <RouterProvider router={window.__ROUTER__} />
  const jsxRx = /<RouterProvider\b[^>]*\brouter\s*=\s*\{\s*window\s*\.\s*__ROUTER__\s*\}[^>]*\/>/g;
  if (jsxRx.test(updated)) {
    updated = updated.replace(jsxRx, `<${appIdent} />`);
    rewritten = true;
  }

  // 2. esbuild automatic runtime: jsx(RouterProvider, { router: window.__ROUTER__ })
  //    or jsxDEV(RouterProvider, { router: window.__ROUTER__ }, void 0, false, {...}, this)
  //    or (0, import_jsx_runtime.jsx)(RouterProvider, { router: window.__ROUTER__ })
  const esbuildJsxRx =
    /((?:\(\s*0\s*,\s*[A-Za-z0-9_$.]+\s*\)|[A-Za-z0-9_$.]*jsx(?:DEV)?)\s*\(\s*)RouterProvider(\s*,\s*\{\s*router\s*:\s*window\s*\.\s*__ROUTER__\s*\})/g;
  if (esbuildJsxRx.test(updated)) {
    updated = updated.replace(esbuildJsxRx, `$1${appIdent}, {}`);
    rewritten = true;
  }

  // 3. Classic runtime: createElement(RouterProvider, { router: window.__ROUTER__ })
  const createElRx =
    /(\bcreateElement\s*\(\s*)RouterProvider(\s*,\s*\{\s*router\s*:\s*window\s*\.\s*__ROUTER__\s*\})/g;
  if (createElRx.test(updated)) {
    updated = updated.replace(createElRx, `$1${appIdent}, null`);
    rewritten = true;
  }

  return { code: updated, rewritten };
}

