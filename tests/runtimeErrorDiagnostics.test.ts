import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  diagnoseRuntimeError,
  formatDiagnosticPromptBlock,
  inspectReactRouterAndContextHealth,
  isRuntimeOrFrameworkErrorText,
  parseErrorStackLocations,
  validateReactAndRouterHealth,
} from '../server/diagnostics/runtimeErrorEngine.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import {
  checkIncrementalReconstructionGuard,
  detectIncrementalRepairMode,
  localizeAffectedFiles,
} from '../server/engineering/incrementalRepair.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { IntelligenceLogCenter } from '../server/intelligenceLogs.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import { selectAutonomousTeam } from '../server/orchestrator/autonomousDirector.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { StudioStore } from '../server/studioStore.ts';
import { MinatoAutonomousSupervisor } from '../server/supervisor.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import type { ChatMessageInput } from '../server/types.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const REAL_ROUTER_ERROR = [
  'Error en tiempo de ejecución',
  'TypeError: L.useContext(...) is null',
  '',
  'Origen:',
  'https://esm.sh/react-router@7.1.0/X-ZXJlYWN0LHJlYWN0LWRvbQ/es2022/dist/development/chunk-W3HZJLUQ.mjs:24',
].join('\n');

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeProject(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
}

async function collectEvents(gen: AsyncGenerator<GlobalChatEvent>) {
  const events: GlobalChatEvent[] = [];
  for await (const ev of gen) {
    events.push(ev);
  }
  const doneEvent = events.find((e) => e.event === 'run_done') as
    | Extract<GlobalChatEvent, { event: 'run_done' }>
    | undefined;
  return { events, run: doneEvent?.run };
}

function createHarness(
  files: Record<string, string>,
  askImpl: (
    messages: ChatMessageInput[],
    provider: string,
    signal?: AbortSignal,
    opts?: Record<string, unknown>
  ) => string | Promise<string>
) {
  const dataDir = makeTempDir('minato-rr-data-');
  const workspaceRoot = makeTempDir('minato-rr-ws-');
  const ownerUid = 'u-rr-test';
  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker);
  providers.upsert(
    'MockSim',
    {
      name: 'MockSim',
      type: 'openai_compatible',
      url: 'https://api.openai.com/v1/chat/completions',
      model: 'mock-coder-v1',
      key: 'mock_key_rr',
      enabled: true,
    },
    ownerUid
  );
  const studioStore = new StudioStore(dataDir);
  const workspace = new WorkspaceManager(workspaceRoot);
  const projectRec = workspace.createStructuredProject(
    {
      name: 'RouterRepairDemo',
      description: 'React Router v7 test fixture',
      projectType: 'web',
      techStack: ['React', 'TypeScript', 'React Router'],
    },
    ownerUid
  );
  writeProject(projectRec.path, files);

  const session = studioStore.upsertGlobalSession(
    {
      id: `gsess-${projectRec.projectId}`,
      ownerUid,
      title: `${projectRec.name} · Chat Global`,
      projectId: projectRec.projectId,
      projectName: projectRec.name,
      projectPath: projectRec.path,
      projectBindingMode: 'update_project',
      mode: 'rounds',
      maxRounds: 2,
      freeModeOnly: false,
      selectedAgentIds: [],
    },
    ownerUid
  );

  const capturedCalls: Array<{ messages: ChatMessageInput[]; opts?: Record<string, unknown> }> = [];
  vi.spyOn(providers, 'askStream').mockImplementation(
    async function* (messages, provider, signal, opts) {
      capturedCalls.push({ messages, opts: opts as Record<string, unknown> });
      const text = await askImpl(messages, provider, signal, opts as Record<string, unknown>);
      yield { event: 'chunk', delta: text };
      yield {
        event: 'done',
        response: text,
        providerUsed: provider,
        modelUsed: 'mock-coder-v1',
      };
    } as typeof providers.askStream
  );

  const orchestrator = new GlobalOrchestrator(
    providers,
    studioStore,
    workspace,
    new UploadAnalyzerStore(),
    tracker,
    undefined,
    {
      engineering: new MinatoEngineeringCore(dataDir),
      continuity: new TaskContinuityManager(dataDir),
    }
  );

  return {
    ownerUid,
    dataDir,
    projectDir: projectRec.path,
    projectRec,
    session,
    studioStore,
    workspace,
    providers,
    tracker,
    orchestrator,
    capturedCalls,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
});

describe('MINATO Runtime & React Router Diagnostic Engine', () => {
  it('detecta el error real TypeError: L.useContext(...) is null desde esm.sh/react-router@7.1.0 sin asumir causa sin workspace', () => {
    expect(isRuntimeOrFrameworkErrorText(REAL_ROUTER_ERROR)).toBe(true);

    const locs = parseErrorStackLocations(REAL_ROUTER_ERROR);
    expect(locs.length).toBeGreaterThan(0);
    const cdn = locs.find((l) => l.isCdnUrl);
    expect(cdn).toBeDefined();
    expect(cdn?.packageName).toBe('react-router');
    expect(cdn?.packageVersion).toBe('7.1.0');
    expect(cdn?.line).toBe(24);
    expect(cdn?.cdnExternals).toContain('react');
    expect(cdn?.cdnExternals).toContain('react-dom');

    const diag = diagnoseRuntimeError(REAL_ROUTER_ERROR, {
      projectId: 'proj-123',
    });
    expect(diag.detected).toBe(true);
    expect(diag.family).toBe('react_router');
    expect(diag.subType).toBe('use_context_null_router');
    expect(diag.confirmedByWorkspace).toBe(false);
    expect(diag.probableCauses.length).toBeGreaterThanOrEqual(4);
    expect(diag.pipelineStages).toEqual([
      'ERROR_DETECTADO',
      'DIAGNOSTICO',
      'LOCALIZACION',
      'REPARACION_INCREMENTAL',
      'VALIDACION',
      'RESULTADO',
    ]);
    expect(diag.projectContext?.projectId).toBe('proj-123');
    const promptBlock = formatDiagnosticPromptBlock(diag);
    expect(promptBlock).toContain('projectId=proj-123');
    expect(promptBlock).toContain('NO asumir sin revisar el código real');
    expect(promptBlock).toContain('NO cambiar de React Router v7 a v6');
  });

  it('detecta useNavigate() dentro del mismo componente que monta BrowserRouter y señala archivo y línea exactos', () => {
    const ws = makeTempDir('minato-rr-same-');
    writeProject(ws, {
      'package.json': JSON.stringify({
        name: 'same-comp-router',
        dependencies: {
          react: '^19.0.0',
          'react-dom': '^19.0.0',
          'react-router': '^7.1.0',
        },
      }),
      'src/main.tsx': `import { createRoot } from 'react-dom/client';\nimport App from './App';\ncreateRoot(document.getElementById('root')!).render(<App />);\n`,
      'src/App.tsx': [
        `import { BrowserRouter, Routes, Route, useNavigate } from 'react-router';`,
        `export default function App() {`,
        `  const navigate = useNavigate();`,
        `  return (`,
        `    <BrowserRouter>`,
        `      <button onClick={() => navigate('/home')}>Ir</button>`,
        `      <Routes><Route path="/home" element={<div>Home</div>} /></Routes>`,
        `    </BrowserRouter>`,
        `  );`,
        `}`,
      ].join('\n'),
    });

    const diag = diagnoseRuntimeError(REAL_ROUTER_ERROR, {
      projectId: 'proj-same',
      projectPath: ws,
    });
    expect(diag.confirmedByWorkspace).toBe(true);
    expect(diag.responsibleFiles).toContain('src/App.tsx');
    expect(diag.routerInspection?.hooksOutsideRouter.length).toBeGreaterThan(0);
    const hit = diag.routerInspection!.hooksOutsideRouter[0];
    expect(hit.file).toBe('src/App.tsx');
    expect(hit.line).toBe(3);
    expect(hit.symbol).toBe('useNavigate');
    expect(hit.sameComponentRendersRouter).toBe(true);
    expect(diag.recommendedScope).toBe('single_file');
    expect(diag.recommendedAgents).toBe(1);
    expect(diag.projectContext).toEqual({ projectId: 'proj-same', projectPath: ws });

    const validation = validateReactAndRouterHealth(ws);
    expect(validation.ok).toBe(false);
    expect(validation.hooksOutsideRouter.length).toBeGreaterThan(0);
    expect(validation.runtimeBrowserExecuted).toBe(false);
    expect(validation.runtimeVerificationNote).toMatch(/navegador real/i);
  });

  it('detecta componente hijo con useLocation() renderizado fuera de BrowserRouter y ausencia total de proveedor Router', () => {
    // Case A: sibling outside BrowserRouter
    const wsSibling = makeTempDir('minato-rr-sibling-');
    writeProject(wsSibling, {
      'package.json': JSON.stringify({
        name: 'sibling-router',
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0', 'react-router': '^7.1.0' },
      }),
      'src/components/Header.tsx': [
        `import { useLocation } from 'react-router';`,
        `export function Header() {`,
        `  const location = useLocation();`,
        `  return <header>{location.pathname}</header>;`,
        `}`,
      ].join('\n'),
      'src/App.tsx': [
        `import { BrowserRouter, Routes, Route } from 'react-router';`,
        `import { Header } from './components/Header';`,
        `export default function App() {`,
        `  return (`,
        `    <>`,
        `      <Header />`,
        `      <BrowserRouter>`,
        `        <Routes><Route path="/" element={<div>Inicio</div>} /></Routes>`,
        `      </BrowserRouter>`,
        `    </>`,
        `  );`,
        `}`,
      ].join('\n'),
    });

    const diagSibling = diagnoseRuntimeError(REAL_ROUTER_ERROR, { projectPath: wsSibling });
    expect(diagSibling.confirmedByWorkspace).toBe(true);
    expect(diagSibling.responsibleFiles).toContain('src/components/Header.tsx');
    expect(diagSibling.routerInspection?.hooksOutsideRouter[0]?.symbol).toBe('useLocation');

    // Case B: missing Router provider completely
    const wsMissing = makeTempDir('minato-rr-missing-');
    writeProject(wsMissing, {
      'package.json': JSON.stringify({
        name: 'missing-router',
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0', 'react-router': '^7.1.0' },
      }),
      'src/main.tsx': `import { App } from './App';\nexport const entry = App;\n`,
      'src/App.tsx': [
        `import { useParams, useRoutes } from 'react-router';`,
        `export function App() {`,
        `  const params = useParams();`,
        `  const el = useRoutes([]);`,
        `  return <div>{params.id}{el}</div>;`,
        `}`,
      ].join('\n'),
    });

    const diagMissing = diagnoseRuntimeError(REAL_ROUTER_ERROR, { projectPath: wsMissing });
    expect(diagMissing.confirmedByWorkspace).toBe(true);
    expect(diagMissing.routerInspection?.missingRouterProvider).toBe(true);
    expect(diagMissing.responsibleFiles).toContain('src/App.tsx');
  });

  it('detecta routers duplicados, configuraciones mixtas y versiones incompatibles en package.json e import map', () => {
    const ws = makeTempDir('minato-rr-dup-');
    writeProject(ws, {
      'package.json': JSON.stringify({
        name: 'dup-router',
        dependencies: {
          react: '^19.0.0',
          'react-dom': '^18.3.1',
          'react-router': '^7.1.0',
          'react-router-dom': '^6.28.0',
        },
      }),
      'index.html': `<!doctype html><html><head><script type="importmap">${JSON.stringify({
        imports: {
          react: 'https://esm.sh/react@18.3.1',
          'react-router': 'https://esm.sh/react-router@7.1.0',
          'react-router-dom': 'https://esm.sh/react-router-dom@6.28.0',
        },
      })}</script></head><body><div id="root"></div></body></html>`,
      'src/main.tsx': [
        `import { BrowserRouter } from 'react-router';`,
        `import App from './App';`,
        `export const Root = () => <BrowserRouter><App /></BrowserRouter>;`,
      ].join('\n'),
      'src/App.tsx': [
        `import { BrowserRouter, RouterProvider, createBrowserRouter } from 'react-router';`,
        `const router = createBrowserRouter([{ path: '/', element: <div /> }]);`,
        `export default function App() {`,
        `  return <BrowserRouter><RouterProvider router={router} /></BrowserRouter>;`,
        `}`,
      ].join('\n'),
    });

    const inspection = inspectReactRouterAndContextHealth(ws);
    expect(inspection.duplicateRouters).toBe(true);
    expect(inspection.mixedRouterConfigs).toBe(true);
    expect(inspection.packageIssues.some((i) => i.packages.includes('react-dom'))).toBe(true);
    expect(inspection.packageIssues.some((i) => i.kind === 'dual_router_packages' && i.severity === 'error')).toBe(true);
    expect(inspection.packageIssues.some((i) => i.kind === 'duplicate_cdn_instance')).toBe(true);
    expect(inspection.responsibleFiles).toContain('src/main.tsx');
    expect(inspection.responsibleFiles).toContain('src/App.tsx');

    const diag = diagnoseRuntimeError(REAL_ROUTER_ERROR, { projectPath: ws });
    expect(diag.recommendedScope).toBe('multi_file');
    expect(diag.recommendedAgents).toBeGreaterThanOrEqual(2);

    const validation = validateReactAndRouterHealth(ws);
    expect(validation.ok).toBe(false);
    expect(validation.duplicateRouters).toBe(true);
    expect(validation.mixedRouterConfigs).toBe(true);
  });

  it('clasifica correctamente las 7 familias generalizadas de errores y Supervisor responde con reparación por consenso', () => {
    const cases: Array<{ text: string; expectedFamily: string }> = [
      { text: REAL_ROUTER_ERROR, expectedFamily: 'react_router' },
      { text: 'Error: Invalid hook call. Hooks can only be called inside of the body of a function component.', expectedFamily: 'react_hooks_context' },
      { text: 'Error: Element type is invalid: expected a string or a class/function but got: undefined.', expectedFamily: 'component_contract' },
      { text: "src/utils.ts(4,7): error TS2322: Type 'string' is not assignable to type 'number'.", expectedFamily: 'typescript' },
      { text: '[vite] Internal server error: Failed to resolve import "./missing" from "src/App.tsx".', expectedFamily: 'vite_bundler' },
      { text: "Error: Cannot find module 'lucide-react' (ERR_MODULE_NOT_FOUND)", expectedFamily: 'dependencies' },
      { text: 'ReferenceError: handleSubmit is not defined', expectedFamily: 'javascript_runtime' },
    ];

    for (const c of cases) {
      const d = diagnoseRuntimeError(c.text);
      expect(d.detected).toBe(true);
      expect(d.family).toBe(c.expectedFamily);
    }

    const dataDir = makeTempDir('minato-sup-rr-');
    const wsRoot = makeTempDir('minato-sup-ws-');
    const tracker = new UsageTracker(dataDir);
    const supervisor = new MinatoAutonomousSupervisor({
      logs: new IntelligenceLogCenter(dataDir),
      continuity: new TaskContinuityManager(dataDir),
      providers: new ProviderRegistry(tracker),
      workspace: new WorkspaceManager(wsRoot),
      usageTracker: tracker,
    });
    const supDiag = supervisor.diagnoseFailure(REAL_ROUTER_ERROR);
    expect(supDiag.errorType).toBe('react_router:use_context_null_router');
    expect(supDiag.recommendedAction).toBe('repair_code_consensus');
    expect(supDiag.origin).toBe('project');
  });

  it('localiza archivos afectados y usa reparación incremental con 1 solo agente especializado para errores simples', () => {
    const ws = makeTempDir('minato-rr-loc-');
    writeProject(ws, {
      'package.json': JSON.stringify({
        name: 'loc-app',
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0', 'react-router': '^7.1.0' },
      }),
      'src/main.tsx': `import App from './App';\nexport const m = App;\n`,
      'src/App.tsx': `import { BrowserRouter, useNavigate } from 'react-router';\nexport default function App() { const nav = useNavigate(); return <BrowserRouter><button onClick={() => nav('/')}>Go</button></BrowserRouter>; }\n`,
      'src/components/Footer.tsx': `export function Footer() { return <footer>Footer</footer>; }\n`,
    });

    const decision = detectIncrementalRepairMode({
      instruction: REAL_ROUTER_ERROR,
      operationIntent: 'update_project',
      hasExistingWorkspaceFiles: true,
      workspaceFileCount: 4,
      allowWorkspaceWrite: true,
    });
    expect(decision.enabled).toBe(true);
    expect(decision.scope).toBe('single_file');

    const loc = localizeAffectedFiles(ws, REAL_ROUTER_ERROR, ['src/App.tsx']);
    expect(loc.hits.some((h) => h.path === 'src/App.tsx')).toBe(true);

    const store = new StudioStore(makeTempDir('minato-rr-agents-'));
    const selection = selectAutonomousTeam({
      allAgents: store.listAgents('u-rr'),
      instruction: REAL_ROUTER_ERROR,
      workspaceFiles: ['package.json', 'src/main.tsx', 'src/App.tsx', 'src/components/Footer.tsx'],
      allowWorkspaceWrite: true,
      incrementalMode: true,
      incrementalScope: 'single_file',
      affectedFiles: ['src/App.tsx'],
      hasExistingProject: true,
    });
    expect(selection.selectedAgents.length).toBe(1);

    const guardDupComponent = checkIncrementalReconstructionGuard({
      incrementalMode: true,
      projectPath: ws,
      relPath: 'src/components/Footer.tsx',
      action: 'create',
      usedPatchMode: false,
      originalContent: 'export function Footer() { return <footer>Footer</footer>; }\n',
      newContent: 'export function Footer() { return <footer>New</footer>; }\n',
      existed: true,
      authorizedPaths: ['src/App.tsx'],
      instruction: REAL_ROUTER_ERROR,
    });
    expect(guardDupComponent.allowed).toBe(false);
  });

  it('repara incrementalmente en Chat Global conservando projectId/projectPath, 1 agente, 1 llamada LLM y validación posterior exitosa', async () => {
    const pkgJson = JSON.stringify(
      {
        name: 'rr-live-fixture',
        version: '1.0.0',
        dependencies: {
          react: '^19.0.0',
          'react-dom': '^19.0.0',
          'react-router': '^7.1.0',
        },
      },
      null,
      2
    );
    const mainTsx = `import { createRoot } from 'react-dom/client';\nimport App from './App';\nexport const rootEl = App;\nexport { createRoot };\n`;
    const footerTsx = `export function Footer() { return <footer>Preservado</footer>; }\n`;
    const appTsx = [
      `import { BrowserRouter, Routes, Route, useNavigate } from 'react-router';`,
      `import { Footer } from './components/Footer';`,
      `export default function App() {`,
      `  const navigate = useNavigate();`,
      `  return (`,
      `    <BrowserRouter>`,
      `      <button onClick={() => navigate('/inicio')}>Inicio</button>`,
      `      <Routes><Route path="/inicio" element={<div>Inicio</div>} /></Routes>`,
      `      <Footer />`,
      `    </BrowserRouter>`,
      `  );`,
      `}`,
      ``,
    ].join('\n');

    const h = createHarness(
      {
        'package.json': pkgJson,
        'src/main.tsx': mainTsx,
        'src/App.tsx': appTsx,
        'src/components/Footer.tsx': footerTsx,
        'node_modules/react/package.json': JSON.stringify({
          name: 'react',
          version: '19.0.0',
          types: './index.d.ts',
          exports: {
            '.': { types: './index.d.ts' },
            './jsx-runtime': { types: './jsx-runtime.d.ts' },
            './jsx-dev-runtime': { types: './jsx-runtime.d.ts' },
          },
        }),
        'node_modules/react/index.d.ts': `export declare const version: string;\n`,
        'node_modules/react/jsx-runtime.d.ts': [
          `export declare function jsx(type: unknown, props: Record<string, unknown>, key?: unknown): any;`,
          `export declare function jsxs(type: unknown, props: Record<string, unknown>, key?: unknown): any;`,
          `export declare const Fragment: unknown;`,
          `export namespace JSX {`,
          `  interface IntrinsicElements { [elemName: string]: any; }`,
          `  type Element = any;`,
          `}`,
          ``,
        ].join('\n'),
        'node_modules/react-dom/package.json': JSON.stringify({ name: 'react-dom', version: '19.0.0', types: './client.d.ts' }),
        'node_modules/react-dom/client.d.ts': `export declare function createRoot(container: unknown): { render(el: unknown): void };\n`,
        'node_modules/react-router/package.json': JSON.stringify({
          name: 'react-router',
          version: '7.1.0',
          types: './index.d.ts',
        }),
        'node_modules/react-router/index.d.ts': [
          `export declare function BrowserRouter(props: { children?: unknown }): any;`,
          `export declare function Routes(props: { children?: unknown }): any;`,
          `export declare function Route(props: { path?: string; element?: unknown }): any;`,
          `export declare function useNavigate(): (to: string) => void;`,
          ``,
        ].join('\n'),
      },
      async () => {
        return [
          'Causa raíz confirmada en `src/App.tsx`: `useNavigate()` se ejecutaba en el mismo componente que monta `<BrowserRouter>`.',
          '```minato-actions',
          JSON.stringify({
            files: [
              {
                path: 'src/App.tsx',
                action: 'modify',
                edits: [
                  {
                    search: [
                      `export default function App() {`,
                      `  const navigate = useNavigate();`,
                      `  return (`,
                      `    <BrowserRouter>`,
                      `      <button onClick={() => navigate('/inicio')}>Inicio</button>`,
                      `      <Routes><Route path="/inicio" element={<div>Inicio</div>} /></Routes>`,
                      `      <Footer />`,
                      `    </BrowserRouter>`,
                      `  );`,
                      `}`,
                    ].join('\n'),
                    replace: [
                      `function AppShell() {`,
                      `  const navigate = useNavigate();`,
                      `  return (`,
                      `    <>`,
                      `      <button onClick={() => navigate('/inicio')}>Inicio</button>`,
                      `      <Routes><Route path="/inicio" element={<div>Inicio</div>} /></Routes>`,
                      `      <Footer />`,
                      `    </>`,
                      `  );`,
                      `}`,
                      `export default function App() {`,
                      `  return (`,
                      `    <BrowserRouter>`,
                      `      <AppShell />`,
                      `    </BrowserRouter>`,
                      `  );`,
                      `}`,
                    ].join('\n'),
                  },
                ],
              },
            ],
          }),
          '```',
        ].join('\n');
      }
    );

    const beforeValidation = validateReactAndRouterHealth(h.projectDir);
    expect(beforeValidation.ok).toBe(false);

    const { run } = await collectEvents(
      h.orchestrator.runStream({
        sessionId: h.session.id,
        instruction: REAL_ROUTER_ERROR,
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 2,
        allowPaid: false,
        projectId: h.projectRec.projectId,
        projectPath: h.projectDir,
        operationIntent: 'update_project',
        ownerUid: h.ownerUid,
      })
    );

    expect(run).toBeDefined();
    expect(run?.pendingErrors || []).toEqual([]);
    expect(run?.status).toBe('completed');
    expect(run?.incrementalMode).toBe(true);
    expect(run?.projectId).toBe(h.projectRec.projectId);
    expect(run?.projectPath).toBe(h.projectDir);
    expect(run?.touchedFiles).toEqual(['src/App.tsx']);
    // Strictly 1 specialized agent and 1 LLM call
    expect(run?.structuredPlan?.participatingAgents.length).toBe(1);
    expect(h.capturedCalls.length).toBe(1);

    // Prompt contained the shared structured diagnosis block
    const promptSent = h.capturedCalls[0].messages.map((m) => m.content).join('\n');
    expect(promptSent).toContain('DIAGNÓSTICO ESTRUCTURADO COMPARTIDO');
    expect(promptSent).toContain('react_router / use_context_null_router');
    expect(promptSent).toContain('ERROR_DETECTADO → DIAGNOSTICO → LOCALIZACION → REPARACION_INCREMENTAL → VALIDACION → RESULTADO');

    // Unrelated files untouched & React Router v7 preserved
    expect(fs.readFileSync(path.join(h.projectDir, 'package.json'), 'utf-8')).toBe(pkgJson);
    expect(fs.readFileSync(path.join(h.projectDir, 'src/main.tsx'), 'utf-8')).toBe(mainTsx);
    expect(fs.readFileSync(path.join(h.projectDir, 'src/components/Footer.tsx'), 'utf-8')).toBe(footerTsx);

    // Post-repair validation passes cleanly with zero duplicate routers
    const afterValidation = validateReactAndRouterHealth(h.projectDir);
    expect(afterValidation.ok).toBe(true);
    expect(afterValidation.duplicateRouters).toBe(false);
    expect(afterValidation.hooksOutsideRouter.length).toBe(0);
    expect(afterValidation.runtimeBrowserExecuted).toBe(false);
  }, 25_000);

  it('detecta errores de export nombrado (formato Firefox/ESM) y advierte proactivamente sobre imports nombrados en paquetes CJS/UMD', () => {
    const diag = diagnoseRuntimeError(
      "SyntaxError: The requested module 'https://esm.sh/file-saver@2.0.5' doesn't provide an export named: 'saveAs'"
    );
    expect(diag.detected).toBe(true);
    expect(diag.family).toBe('vite_bundler');
    expect(diag.subType).toBe('vite_export_mismatch');
    expect(diag.rootCauseHypothesis).toMatch(/CJS\/UMD|export default/i);

    const truncatedDiag = diagnoseRuntimeError("provide an export named: 'saveAs'");
    expect(truncatedDiag.detected).toBe(true);
    expect(truncatedDiag.subType).toBe('vite_export_mismatch');

    const ws = makeTempDir('minato-cjs-warn-');
    writeProject(ws, {
      'package.json': JSON.stringify({
        name: 'cjs-warn-app',
        dependencies: { react: '^18.3.0', 'file-saver': '^2.0.5', papaparse: '^5.4.1' },
      }),
      'src/Settings.tsx': [
        `import { saveAs } from 'file-saver';`,
        `import { parse } from 'papaparse';`,
        `export const x = [saveAs, parse];`,
      ].join('\n'),
    });
    const report = validateReactAndRouterHealth(ws);
    expect(report.warnings.some((w) => w.includes('[ESM_DEFAULT_IMPORT]') && w.includes('file-saver'))).toBe(true);
    expect(report.warnings.some((w) => w.includes('[ESM_DEFAULT_IMPORT]') && w.includes('papaparse'))).toBe(true);

    const previewRouteDiag = diagnoseRuntimeError(
      'No routes matched location "/live-preview/p/abc123/index.html?v=1"'
    );
    expect(previewRouteDiag.detected).toBe(true);
    expect(previewRouteDiag.family).toBe('react_router');
    expect(previewRouteDiag.subType).toBe('preview_router_basename');
    expect(previewRouteDiag.proposedFixSteps.join(' ')).toMatch(/MemoryRouter/i);
  });
});
