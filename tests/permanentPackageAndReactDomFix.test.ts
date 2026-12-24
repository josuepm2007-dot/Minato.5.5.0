import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectUndefinedRouterProvider,
  isStandaloneEllipsisPlaceholder,
  normalizeBrokenMainRouterProvider,
  normalizeReactDomClientImports,
  normalizeReactDomForFile,
  validateJsonContent,
} from '../server/engineering/codeIntegrity.ts';
import { inspectFileCompleteness } from '../server/engineering/incrementalBuilder.ts';
import { createLivePreviewMiddleware } from '../server/routes/liveStudio.ts';
import { issuePreviewToken } from '../server/security.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Permanent Fix — package.json integrity & react-dom/client normalization', () => {
  describe('isStandaloneEllipsisPlaceholder & validateJsonContent', () => {
    it('flags bare ellipsis placeholders and empty/corrupt JSON as invalid', () => {
      expect(isStandaloneEllipsisPlaceholder('...')).toBe(true);
      expect(isStandaloneEllipsisPlaceholder('  ...\n')).toBe(true);
      expect(isStandaloneEllipsisPlaceholder('// ...\n...')).toBe(true);
      expect(isStandaloneEllipsisPlaceholder('{ ... }')).toBe(true);
      expect(isStandaloneEllipsisPlaceholder('export const ok = { ...props };')).toBe(false);

      expect(validateJsonContent('package.json', '...').valid).toBe(false);
      expect(validateJsonContent('package.json', '...').isPlaceholder).toBe(true);
      expect(validateJsonContent('package.json', '').valid).toBe(false);
      expect(validateJsonContent('package.json', '{\n  "name": "x",\n  ...').valid).toBe(false);
      expect(validateJsonContent('package.json', '["not-an-object"]').valid).toBe(false);
      expect(
        validateJsonContent(
          'package.json',
          JSON.stringify({ name: 'valid-app', version: '1.0.0', dependencies: { react: '^19.0.0' } })
        ).valid
      ).toBe(true);

      const report = inspectFileCompleteness('src/components/Footer.tsx', '...\n');
      expect(report.complete).toBe(false);
      expect(report.truncated).toBe(true);
    });
  });

  describe('normalizeReactDomClientImports', () => {
    it('rewrites named createRoot/hydrateRoot from react-dom to react-dom/client', () => {
      const input = `import { createRoot } from 'react-dom'\nimport App from './App'\ncreateRoot(document.getElementById('root')!).render(<App />);`;
      const out = normalizeReactDomClientImports(input);
      expect(out.rewrittenCount).toBe(1);
      expect(out.code).toContain(`import { createRoot } from 'react-dom/client';`);
      expect(out.code).not.toMatch(/from\s*['"]react-dom['"]/);
    });

    it('handles minified esbuild output without spaces or newlines', () => {
      const input = `import{createRoot,hydrateRoot}from"react-dom";createRoot(el);hydrateRoot(el);`;
      const out = normalizeReactDomClientImports(input);
      expect(out.rewrittenCount).toBe(2);
      expect(out.code).toContain(`import { createRoot, hydrateRoot } from "react-dom/client";`);
    });

    it('splits mixed react-dom imports keeping createPortal on react-dom', () => {
      const input = `import { createPortal, createRoot as mountRoot } from 'react-dom';\nmountRoot(el).render(createPortal(node, body));`;
      const out = normalizeReactDomClientImports(input);
      expect(out.rewrittenCount).toBe(1);
      expect(out.code).toContain(`import { createPortal } from 'react-dom';`);
      expect(out.code).toContain(`import { createRoot as mountRoot } from 'react-dom/client';`);
    });

    it('handles default ReactDOM import calling createRoot', () => {
      const onlyRoot = `import ReactDOM from 'react-dom';\nReactDOM.createRoot(document.getElementById('root')).render(null);`;
      const out1 = normalizeReactDomClientImports(onlyRoot);
      expect(out1.rewrittenCount).toBe(1);
      expect(out1.code).toContain(`import ReactDOM from 'react-dom/client';`);

      const mixed = `import ReactDOM from 'react-dom';\nReactDOM.createRoot(root).render(ReactDOM.createPortal(a, b));`;
      const out2 = normalizeReactDomClientImports(mixed);
      expect(out2.rewrittenCount).toBe(1);
      expect(out2.code).toContain(`import ReactDOM from 'react-dom';`);
      expect(out2.code).toContain(`import { createRoot as __minatoCreateRoot } from 'react-dom/client';`);
      expect(out2.code).toContain(`__minatoCreateRoot(root)`);
    });

    it('leaves already-correct react-dom/client imports untouched', () => {
      const input = `import { createRoot } from 'react-dom/client';\ncreateRoot(el).render(null);`;
      const out = normalizeReactDomClientImports(input);
      expect(out.rewrittenCount).toBe(0);
      expect(out.code).toBe(input);
    });

    it('rewrites inline <script type="module"> blocks inside HTML files', () => {
      const html = `<html><body><script type="module">import { createRoot } from "react-dom"; createRoot(root);</script></body></html>`;
      const out = normalizeReactDomForFile('index.html', html);
      expect(out.rewrittenCount).toBe(1);
      expect(out.code).toContain(`import { createRoot } from "react-dom/client";`);
    });
  });

  describe('Workspace agent write guard', () => {
    it('blocks automated agent writes of invalid/placeholder package.json on both createFile and saveFile', () => {
      const projDir = makeTempDir('minato-ws-pkg-guard-');
      const ws = new WorkspaceManager();
      ws.authorizeProject(projDir);
      const agentActor = { agentId: 'frontend-dev', agentName: 'Frontend Dev' };

      expect(() =>
        ws.createFile('package.json', '...', true, projDir, agentActor)
      ).toThrow(/package\.json inválido bloqueado/i);
      expect(fs.existsSync(path.join(projDir, 'package.json'))).toBe(false);

      ws.createFile(
        'package.json',
        JSON.stringify({ name: 'safe-app', version: '1.0.0' }),
        true,
        projDir,
        agentActor
      );

      expect(() =>
        ws.saveFile('package.json', '{\n  "name": "broken",\n  ...', true, projDir, agentActor)
      ).toThrow(/package\.json inválido bloqueado/i);

      const saved = fs.readFileSync(path.join(projDir, 'package.json'), 'utf-8');
      expect(JSON.parse(saved).name).toBe('safe-app');
    });
  });

  describe('Live Studio preview runtime end-to-end', () => {
    it('renders a project with corrupt "..." package.json and rewrites react-dom createRoot to react-dom/client automatically', async () => {
      const projDir = makeTempDir('minato-ls-fix-');
      fs.writeFileSync(path.join(projDir, 'package.json'), '...', 'utf-8');
      fs.writeFileSync(
        path.join(projDir, 'index.html'),
        `<!doctype html><html><head><title>Nexora Fix Test</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
        'utf-8'
      );
      fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(projDir, 'src/main.tsx'),
        `import { createRoot } from 'react-dom'\nimport React from 'react'\ncreateRoot(document.getElementById('root')!).render(React.createElement('div', null, 'OK'));`,
        'utf-8'
      );

      const ws = new WorkspaceManager();
      ws.authorizeProject(projDir);
      const issued = issuePreviewToken(projDir, 'test-sid', { ownerUid: 'local' });

      const app = express();
      app.use('/live-preview', createLivePreviewMiddleware(ws));
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

      try {
        const addr = server.address() as { port: number };
        const res = await fetch(`http://127.0.0.1:${addr.port}/live-preview/p/${issued.previewToken}/index.html`);
        expect(res.status).toBe(200);
        const html = await res.text();

        // Must NOT emit a blocking overlay error for package.json
        expect(html).not.toContain('window.__minatoShowPreviewError("package.json inválido');
        expect(html).not.toContain("window.__minatoShowPreviewError('package.json inválido");
        // Must still log a helpful non-blocking console.warn
        expect(html).toContain('console.warn');
        // Importmap must resolve react-dom/client cleanly
        expect(html).toContain('"react-dom/client"');
        // Decode embedded base64 module and verify createRoot is imported from react-dom/client
        const b64Matches = [...html.matchAll(/var b64 = "([^"]+)";/g)];
        expect(b64Matches.length).toBeGreaterThan(0);
        const decodedScripts = b64Matches.map((m) =>
          Buffer.from(m[1], 'base64').toString('utf-8')
        );
        const combined = decodedScripts.join('\n');
        expect(combined).toContain('react-dom/client');
        expect(combined).not.toMatch(/from\s*["']react-dom["']/);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('normalizeBrokenMainRouterProvider', () => {
    it('replaces uninitialized <RouterProvider router={window.__ROUTER__} /> with <App /> when App is imported', () => {
      const rawTsx = `import { createRoot } from 'react-dom/client'\nimport { RouterProvider } from 'react-router-dom'\nimport App from './App.jsx'\ncreateRoot(document.getElementById('root')!).render(<RouterProvider router={window.__ROUTER__} />)`;
      expect(detectUndefinedRouterProvider(rawTsx)).toBe(true);
      const out = normalizeBrokenMainRouterProvider(rawTsx);
      expect(out.rewritten).toBe(true);
      expect(out.code).toContain('<App />');
      expect(out.code).not.toContain('window.__ROUTER__');
    });

    it('replaces esbuild-compiled jsx(RouterProvider, { router: window.__ROUTER__ }) when App is bundled', () => {
      const bundled = `var App_default = App;\nfunction App() { return null; }\n/* @__PURE__ */ jsx(RouterProvider, { router: window.__ROUTER__ });`;
      const out = normalizeBrokenMainRouterProvider(bundled);
      expect(out.rewritten).toBe(true);
      expect(out.code).toContain('jsx(App_default, {})');
      expect(out.code).not.toContain('window.__ROUTER__');
    });

    it('leaves valid createBrowserRouter and initialized window.__ROUTER__ untouched', () => {
      const valid1 = `import { createBrowserRouter, RouterProvider } from 'react-router-dom';\nconst router = createBrowserRouter([]);\n<RouterProvider router={router} />`;
      expect(detectUndefinedRouterProvider(valid1)).toBe(false);
      expect(normalizeBrokenMainRouterProvider(valid1).rewritten).toBe(false);

      const valid2 = `import App from './App';\nwindow.__ROUTER__ = createBrowserRouter([]);\n<RouterProvider router={window.__ROUTER__} />`;
      expect(detectUndefinedRouterProvider(valid2)).toBe(false);
      expect(normalizeBrokenMainRouterProvider(valid2).rewritten).toBe(false);
    });

    it('heals uninitialized RouterProvider inside Live Studio preview HTML automatically', async () => {
      const projDir = makeTempDir('minato-ls-router-fix-');
      fs.writeFileSync(
        path.join(projDir, 'package.json'),
        JSON.stringify({
          name: 'router-fix-app',
          version: '1.0.0',
          dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0', 'react-router-dom': '^7.1.0' },
        }),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(projDir, 'index.html'),
        `<!doctype html><html><head><title>Router Fix</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
        'utf-8'
      );
      fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(projDir, 'src/App.tsx'),
        `import React from 'react';\nexport default function App() { return React.createElement('h1', null, 'OK'); }`,
        'utf-8'
      );
      fs.writeFileSync(
        path.join(projDir, 'src/main.tsx'),
        `import { createRoot } from 'react-dom';\nimport { RouterProvider } from 'react-router-dom';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<RouterProvider router={window.__ROUTER__} />);`,
        'utf-8'
      );

      const ws = new WorkspaceManager();
      ws.authorizeProject(projDir);
      const issued = issuePreviewToken(projDir, 'test-sid', { ownerUid: 'local' });

      const app = express();
      app.use('/live-preview', createLivePreviewMiddleware(ws));
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

      try {
        const addr = server.address() as { port: number };
        const res = await fetch(`http://127.0.0.1:${addr.port}/live-preview/p/${issued.previewToken}/index.html`);
        expect(res.status).toBe(200);
        const html = await res.text();
        const b64Matches = [...html.matchAll(/var b64 = "([^"]+)";/g)];
        expect(b64Matches.length).toBeGreaterThan(0);
        const combined = b64Matches.map((m) => Buffer.from(m[1], 'base64').toString('utf-8')).join('\n');
        expect(combined).toContain('react-dom/client');
        expect(combined).not.toContain('window.__ROUTER__');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('heals uninitialized RouterProvider even when package.json is corrupt ("...") (virtualSafeFs stdin path)', async () => {
      const projDir = makeTempDir('minato-ls-router-badpkg-');
      fs.writeFileSync(path.join(projDir, 'package.json'), '...', 'utf-8');
      fs.writeFileSync(
        path.join(projDir, 'index.html'),
        `<!doctype html><html><head><title>BadPkg Router Fix</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
        'utf-8'
      );
      fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(projDir, 'src/App.tsx'),
        `import React from 'react';\nexport default function App() { return React.createElement('h1', null, 'OK'); }`,
        'utf-8'
      );
      fs.writeFileSync(
        path.join(projDir, 'src/main.tsx'),
        `import { createRoot } from 'react-dom';\nimport { RouterProvider } from 'react-router-dom';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<RouterProvider router={window.__ROUTER__} />);`,
        'utf-8'
      );

      const ws = new WorkspaceManager();
      ws.authorizeProject(projDir);
      const issued = issuePreviewToken(projDir, 'test-sid', { ownerUid: 'local' });

      const app = express();
      app.use('/live-preview', createLivePreviewMiddleware(ws));
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

      try {
        const addr = server.address() as { port: number };
        const res = await fetch(`http://127.0.0.1:${addr.port}/live-preview/p/${issued.previewToken}/index.html`);
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain('console.warn');
        const b64Matches = [...html.matchAll(/var b64 = "([^"]+)";/g)];
        expect(b64Matches.length).toBeGreaterThan(0);
        const combined = b64Matches.map((m) => Buffer.from(m[1], 'base64').toString('utf-8')).join('\n');
        expect(combined).toContain('react-dom/client');
        expect(combined).not.toContain('window.__ROUTER__');
        expect(combined).not.toContain('RouterProvider');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('resolves cross-extension relative imports (.jsx -> .tsx) instead of leaving broken external script imports', async () => {
      const projDir = makeTempDir('minato-ls-cross-ext-');
      fs.writeFileSync(path.join(projDir, 'package.json'), '...', 'utf-8');
      fs.writeFileSync(
        path.join(projDir, 'index.html'),
        `<!doctype html><html><head><title>Cross Ext</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
        'utf-8'
      );
      fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(projDir, 'src/App.tsx'),
        `import React from 'react';\nexport default function App() { return React.createElement('h1', null, 'Resolved TSX'); }`,
        'utf-8'
      );
      fs.writeFileSync(
        path.join(projDir, 'src/main.tsx'),
        `import { createRoot } from 'react-dom';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')!).render(<App />);`,
        'utf-8'
      );

      const ws = new WorkspaceManager();
      ws.authorizeProject(projDir);
      const issued = issuePreviewToken(projDir, 'test-sid', { ownerUid: 'local' });

      const app = express();
      app.use('/live-preview', createLivePreviewMiddleware(ws));
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

      try {
        const addr = server.address() as { port: number };
        const res = await fetch(`http://127.0.0.1:${addr.port}/live-preview/p/${issued.previewToken}/index.html`);
        expect(res.status).toBe(200);
        const html = await res.text();
        const b64Matches = [...html.matchAll(/var b64 = "([^"]+)";/g)];
        expect(b64Matches.length).toBeGreaterThan(0);
        const combined = b64Matches.map((m) => Buffer.from(m[1], 'base64').toString('utf-8')).join('\n');
        expect(combined).not.toContain('./App.jsx');
        expect(combined).toContain('Resolved TSX');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('Orchestrator write guards (source verification)', () => {
    it('enforces JSON, placeholder, router provider, and react-dom/client guards in both orchestrator write pipelines', () => {
      const orchSrc = fs.readFileSync(path.resolve('server/orchestrator.ts'), 'utf8');
      expect(orchSrc).toContain("from './engineering/codeIntegrity.ts'");
      expect(orchSrc).toContain('react_dom_client_guard');
      expect(orchSrc).toContain('router_provider_guard');
      expect(orchSrc).toContain('normalizeBrokenMainRouterProvider');
      expect(orchSrc).toContain('isStandaloneEllipsisPlaceholder(resolvedFileContent)');
      expect(orchSrc).toContain('validateJsonContent(resolvedTargetPath, resolvedFileContent)');
      expect(orchSrc).toContain('validateJsonContent(fileItem.path, fileItem.content)');
      expect(orchSrc).toContain('normalizeReactDomForFile(fileItem.path, fileItem.content)');
    });
  });
});
