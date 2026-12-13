import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type * as THREE from 'three';
import {
  Check,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Save,
  X,
} from 'lucide-react';
import { CadViewport } from './components/CadViewport';
import { EditorPanel } from './components/EditorPanel';
import { ParamsPanel } from './components/ParamsPanel';
import { AiPanel } from './components/AiPanel';
import { DfmExportPanel } from './components/DfmExportPanel';
import {
  analyzeZUpGeometry,
  export3mf,
  exportBinaryStl,
  parseStlToZUpGeometry,
} from './utils/meshAnalysis';
import { parseScadParams, updateScadParam } from './utils/scadParams';
import type {
  CompileResult,
  MeshMetrics,
  ModelSummary,
  PrinterProfile,
  WorkspaceTab,
} from './types/cad';

const PRINTER_PROFILES: PrinterProfile[] = [
  { id: 'bambu_x1', name: 'Bambu Lab X1C / P1S', bedX: 256, bedY: 256, maxZ: 256 },
  { id: 'prusa_mk4', name: 'Prusa MK4 / MK3S+', bedX: 250, bedY: 210, maxZ: 220 },
  { id: 'ender3', name: 'Creality Ender-3 / V3', bedX: 220, bedY: 220, maxZ: 250 },
  { id: 'a1_mini', name: 'Bambu Lab A1 Mini', bedX: 180, bedY: 180, maxZ: 180 },
];

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('editor');
  const [sidebarOpen, setSidebarOpen] = useState(true);

  const [models, setModels] = useState<ModelSummary[]>([]);
  const [activeModelName, setActiveModelName] = useState<string>('parametric_enclosure.scad');
  const [code, setCode] = useState<string>('');
  const [savedCode, setSavedCode] = useState<string>('');
  const [loadedUpdatedAt, setLoadedUpdatedAt] = useState<number>(0);
  const [diskUpdateNotice, setDiskUpdateNotice] = useState<boolean>(false);
  const [autoSync, setAutoSync] = useState<boolean>(true);

  const [creatingNew, setCreatingNew] = useState(false);
  const [newModelName, setNewModelName] = useState('');
  const [ioStatus, setIoStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [compiling, setCompiling] = useState(false);
  const [compileError, setCompileError] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);

  const [geometry, setGeometry] = useState<THREE.BufferGeometry | null>(null);
  const [metrics, setMetrics] = useState<MeshMetrics | null>(null);
  const [printer, setPrinter] = useState<PrinterProfile>(PRINTER_PROFILES[0]);
  const [exporting3mf, setExporting3mf] = useState(false);

  const [aiPrevCode, setAiPrevCode] = useState<string | null>(null);
  const [aiSummary, setAiSummary] = useState<string | null>(null);
  const [aiPrintNotes, setAiPrintNotes] = useState<string | null>(null);
  const [fixingWithAi, setFixingWithAi] = useState(false);

  const workerRef = useRef<Worker | null>(null);
  const compileIdRef = useRef(0);
  const debounceTimerRef = useRef<number | null>(null);
  const geometryRef = useRef<THREE.BufferGeometry | null>(null);

  const isDirty = code !== savedCode;

  const scadParams = useMemo(() => parseScadParams(code), [code]);

  // Initialize OpenSCAD + BOSL2 Web Worker
  useEffect(() => {
    const worker = new Worker(new URL('./workers/openscad.worker.ts', import.meta.url), {
      type: 'module',
    });

    worker.onmessage = (event: MessageEvent<CompileResult>) => {
      const result = event.data;
      if (result.id !== compileIdRef.current) {
        return;
      }
      setCompiling(false);
      setLogs(result.logs);
      setElapsedMs(result.elapsedMs);

      if (!result.ok || !result.stlText) {
        setCompileError(result.error ?? 'Échec de compilation OpenSCAD.');
        return;
      }

      setCompileError(null);
      try {
        const nextGeom = parseStlToZUpGeometry(result.stlText);
        const nextMetrics = analyzeZUpGeometry(nextGeom);

        const prevGeom = geometryRef.current;
        geometryRef.current = nextGeom;
        setGeometry(nextGeom);
        setMetrics(nextMetrics);
        if (prevGeom) {
          prevGeom.dispose();
        }
      } catch (err) {
        setCompileError(
          err instanceof Error ? err.message : 'Erreur lors du parsing STL.',
        );
      }
    };

    worker.onerror = (err) => {
      setCompiling(false);
      setCompileError(err.message || 'Erreur du worker OpenSCAD.');
    };

    workerRef.current = worker;

    return () => {
      worker.terminate();
      workerRef.current = null;
      if (geometryRef.current) {
        geometryRef.current.dispose();
        geometryRef.current = null;
      }
    };
  }, []);

  const triggerCompile = useCallback((sourceCode: string) => {
    const worker = workerRef.current;
    if (!worker || !sourceCode.trim()) return;
    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const nextId = ++compileIdRef.current;
    setCompiling(true);
    setCompileError(null);
    worker.postMessage({ id: nextId, code: sourceCode });
  }, []);

  const scheduleCompile = useCallback(
    (sourceCode: string, delayMs = 450) => {
      if (debounceTimerRef.current) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        triggerCompile(sourceCode);
      }, delayMs);
    },
    [triggerCompile],
  );

  const fetchModelList = useCallback(async (): Promise<ModelSummary[]> => {
    const res = await fetch('/api/models');
    if (!res.ok) throw new Error('Impossible de lister les modèles.');
    const data = (await res.json()) as { models: ModelSummary[] };
    setModels(data.models);
    return data.models;
  }, []);

  const loadModelFromDisk = useCallback(
    async (name: string) => {
      try {
        const res = await fetch(`/api/models/${encodeURIComponent(name)}`);
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? `Erreur ${res.status}`);
        }
        const data = (await res.json()) as {
          name: string;
          code: string;
          updatedAt: number;
        };
        setActiveModelName(data.name);
        setCode(data.code);
        setSavedCode(data.code);
        setLoadedUpdatedAt(data.updatedAt);
        setDiskUpdateNotice(false);
        setAiPrevCode(null);
        setIoStatus(null);
        triggerCompile(data.code);
      } catch (err) {
        setIoStatus(err instanceof Error ? err.message : 'Erreur chargement modèle.');
      }
    },
    [triggerCompile],
  );

  // Initial load
  useEffect(() => {
    fetchModelList()
      .then((list) => {
        if (list.length > 0) {
          const preferred =
            list.find((m) => m.name === 'parametric_enclosure.scad')?.name ?? list[0].name;
          return loadModelFromDisk(preferred);
        }
      })
      .catch((err) => {
        setIoStatus(err instanceof Error ? err.message : 'Erreur initialisation.');
      });
  }, [fetchModelList, loadModelFromDisk]);

  // Auto-sync polling with disk so external edits to /models/*.scad appear seamlessly
  useEffect(() => {
    if (!autoSync || !activeModelName) return;

    const interval = window.setInterval(async () => {
      try {
        const res = await fetch('/api/models');
        if (!res.ok) return;
        const data = (await res.json()) as { models: ModelSummary[] };
        setModels(data.models);
        const match = data.models.find((m) => m.name === activeModelName);
        if (!match) return;

        if (match.updatedAt > loadedUpdatedAt + 10) {
          if (!isDirty) {
            await loadModelFromDisk(activeModelName);
          } else {
            setDiskUpdateNotice(true);
          }
        }
      } catch {
        // silent network hiccup during poll
      }
    }, 2500);

    return () => window.clearInterval(interval);
  }, [autoSync, activeModelName, loadedUpdatedAt, isDirty, loadModelFromDisk]);

  const handleSaveToDisk = useCallback(
    async (codeToSave = code) => {
      if (!activeModelName) return;
      setSaving(true);
      setIoStatus(null);
      try {
        const res = await fetch(`/api/models/${encodeURIComponent(activeModelName)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: codeToSave }),
        });
        const data = (await res.json()) as { updatedAt?: number; error?: string };
        if (!res.ok) {
          throw new Error(data.error ?? `Erreur ${res.status}`);
        }
        setSavedCode(codeToSave);
        setLoadedUpdatedAt(data.updatedAt ?? Date.now());
        setDiskUpdateNotice(false);
        await fetchModelList();
      } catch (err) {
        setIoStatus(err instanceof Error ? err.message : 'Échec de sauvegarde.');
      } finally {
        setSaving(false);
      }
    },
    [activeModelName, code, fetchModelList],
  );

  const handleCreateModel = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = newModelName.trim();
    if (!raw) return;
    setIoStatus(null);
    try {
      const res = await fetch('/api/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: raw }),
      });
      const data = (await res.json()) as {
        name?: string;
        code?: string;
        updatedAt?: number;
        error?: string;
      };
      if (!res.ok || !data.name || typeof data.code !== 'string') {
        throw new Error(data.error ?? 'Impossible de créer le modèle.');
      }
      setCreatingNew(false);
      setNewModelName('');
      await fetchModelList();
      setActiveModelName(data.name);
      setCode(data.code);
      setSavedCode(data.code);
      setLoadedUpdatedAt(data.updatedAt ?? Date.now());
      setDiskUpdateNotice(false);
      triggerCompile(data.code);
    } catch (err) {
      setIoStatus(err instanceof Error ? err.message : 'Erreur création modèle.');
    }
  };

  const handleCodeChange = (next: string) => {
    setCode(next);
    scheduleCompile(next, 600);
  };

  const handleParamChange = (name: string, val: number | boolean | string) => {
    const next = updateScadParam(code, name, val);
    setCode(next);
    scheduleCompile(next, 320);
  };

  const handleSaveAndCompile = () => {
    handleSaveToDisk(code);
    triggerCompile(code);
  };

  const handleApplyAiCode = async (nextCode: string, summary: string, printNotes: string) => {
    setAiPrevCode(code);
    setAiSummary(summary);
    setAiPrintNotes(printNotes);
    setCode(nextCode);
    triggerCompile(nextCode);
    await handleSaveToDisk(nextCode);
  };

  const handleRevertAi = async () => {
    if (!aiPrevCode) return;
    const prev = aiPrevCode;
    setAiPrevCode(null);
    setCode(prev);
    triggerCompile(prev);
    await handleSaveToDisk(prev);
  };

  const handleFixCompileErrorWithAi = async () => {
    if (!compileError || fixingWithAi) return;
    setFixingWithAi(true);
    try {
      const res = await fetch('/api/ai/generate-scad', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Corrige les erreurs de compilation OpenSCAD / BOSL2 de ce script.',
          currentCode: code,
          fileName: activeModelName,
          compileError,
        }),
      });
      const data = (await res.json()) as {
        scadCode?: string;
        summary?: string;
        printNotes?: string;
        error?: string;
      };
      if (!res.ok || !data.scadCode) {
        throw new Error(data.error ?? `Erreur HTTP ${res.status}`);
      }
      await handleApplyAiCode(data.scadCode, data.summary ?? '', data.printNotes ?? '');
    } catch (err) {
      setCompileError(err instanceof Error ? err.message : 'Échec de correction IA.');
    } finally {
      setFixingWithAi(false);
    }
  };

  const baseName = activeModelName.replace(/\.scad$/i, '') || 'modele';

  const handleExportScad = () => {
    const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
    triggerDownload(blob, `${baseName}.scad`);
  };

  const handleExportStl = () => {
    if (!geometry) return;
    const blob = exportBinaryStl(geometry);
    triggerDownload(blob, `${baseName}.stl`);
  };

  const handleExport3mf = async () => {
    if (!geometry || exporting3mf) return;
    setExporting3mf(true);
    try {
      const blob = await export3mf(geometry, baseName);
      triggerDownload(blob, `${baseName}.3mf`);
    } finally {
      setExporting3mf(false);
    }
  };

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#0D1014] text-slate-100">
      {/* Top Bar Contract: Zone 1 (Wordmark) — Zone 2 (4 single-line links) — Zone 3 (1 primary CTA) */}
      <header className="flex h-13 shrink-0 items-center justify-between gap-3 md:gap-8 border-b border-slate-800/90 bg-[#12161D] px-3 md:px-5">
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            setActiveTab('editor');
          }}
          className="text-base font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0"
        >
          ForgeSCAD
        </a>

        <nav
          aria-label="Navigation atelier"
          className="flex items-center gap-3.5 md:gap-6 overflow-x-auto"
        >
          {(
            [
              { id: 'editor', label: 'Éditeur' },
              { id: 'params', label: 'Paramètres' },
              { id: 'ai', label: 'Assistant IA' },
              { id: 'dfm', label: 'Impression 3D' },
            ] as Array<{ id: WorkspaceTab; label: string }>
          ).map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setActiveTab(tab.id);
                  if (!sidebarOpen) setSidebarOpen(true);
                }}
                className={`relative py-3.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active ? 'text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <span>{tab.label}</span>
                {active && (
                  <span className="absolute inset-x-0 bottom-0 h-0.5 bg-amber-500" />
                )}
              </button>
            );
          })}
        </nav>

        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={handleSaveAndCompile}
            className="rounded-md bg-amber-500 px-3 md:px-4 py-1.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 whitespace-nowrap shrink-0"
          >
            {compiling ? 'Compilation…' : 'Compiler'}
          </button>
        </div>
      </header>

      {/* Main Split CAD Workspace: 3D viewport always visible (top on narrow panes, right on desktop) */}
      <main className="relative flex flex-1 min-h-0 flex-col-reverse md:flex-row overflow-hidden">
        {sidebarOpen && (
          <aside className="flex h-[45%] min-h-[240px] w-full flex-col border-t border-slate-800/90 bg-[#12161D] md:h-full md:w-[370px] lg:w-[440px] xl:w-[480px] md:border-t-0 md:border-r shrink-0 overflow-hidden">
            {/* Active file & disk-sync toolbar */}
            <div className="border-b border-slate-800/90 bg-[#151A22] px-3 py-2.5 space-y-2">
              <div className="flex items-center gap-1.5">
                <select
                  value={activeModelName}
                  onChange={(e) => loadModelFromDisk(e.target.value)}
                  aria-label="Modèle OpenSCAD actif"
                  className="min-w-0 flex-1 rounded border border-slate-700 bg-[#0D1014] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-amber-500"
                >
                  {models.map((m) => (
                    <option key={m.name} value={m.name}>
                      {m.name}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  onClick={() => setCreatingNew((v) => !v)}
                  title="Nouveau fichier .scad"
                  className="flex h-8 w-8 items-center justify-center rounded border border-slate-700 bg-[#0D1014] text-slate-300 transition-colors hover:border-amber-500/50 hover:text-amber-300 shrink-0"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>

                <button
                  type="button"
                  onClick={() => loadModelFromDisk(activeModelName)}
                  title="Recharger depuis /models"
                  className="flex items-center gap-1 rounded border border-slate-700 bg-[#0D1014] px-2.5 py-1.5 text-xs text-slate-300 transition-colors hover:border-amber-500/50 hover:text-amber-300 whitespace-nowrap shrink-0"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Recharger</span>
                </button>

                <button
                  type="button"
                  onClick={() => handleSaveToDisk(code)}
                  disabled={saving || !isDirty}
                  title="Enregistrer sur disque"
                  className={`flex items-center gap-1 rounded border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    isDirty
                      ? 'border-amber-500/60 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25'
                      : 'border-slate-800 bg-[#0D1014] text-slate-500 cursor-default'
                  }`}
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{saving ? '…' : 'Sauver'}</span>
                </button>
              </div>

              {creatingNew && (
                <form onSubmit={handleCreateModel} className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={newModelName}
                    onChange={(e) => setNewModelName(e.target.value)}
                    placeholder="support_capteur.scad"
                    className="min-w-0 flex-1 rounded border border-slate-700 bg-[#0D1014] px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-amber-500"
                    autoFocus
                  />
                  <button
                    type="submit"
                    className="flex h-7 w-7 items-center justify-center rounded bg-amber-500 text-slate-950 hover:bg-amber-400 shrink-0"
                    aria-label="Créer"
                  >
                    <Check className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCreatingNew(false);
                      setNewModelName('');
                    }}
                    className="flex h-7 w-7 items-center justify-center rounded border border-slate-700 text-slate-400 hover:text-white shrink-0"
                    aria-label="Annuler"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </form>
              )}

              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span className="truncate pr-2">
                  BOSL2 intégré ·{' '}
                  <span className={isDirty ? 'text-amber-400' : 'text-slate-400'}>
                    {isDirty ? 'Modifié (non sauvé)' : 'Sync /models'}
                  </span>
                </span>
                <label className="flex items-center gap-1.5 cursor-pointer select-none shrink-0">
                  <input
                    type="checkbox"
                    checked={autoSync}
                    onChange={(e) => setAutoSync(e.target.checked)}
                    className="h-3.5 w-3.5 accent-amber-500 cursor-pointer"
                  />
                  <span>Auto-sync</span>
                </label>
              </div>

              {diskUpdateNotice && (
                <div className="flex items-center justify-between rounded border border-sky-500/40 bg-sky-950/40 px-2.5 py-1.5 text-[11px] text-sky-200">
                  <span>Le fichier sur disque a été mis à jour.</span>
                  <button
                    type="button"
                    onClick={() => loadModelFromDisk(activeModelName)}
                    className="font-semibold text-sky-300 underline hover:text-white"
                  >
                    Charger la version disque
                  </button>
                </div>
              )}

              {ioStatus && (
                <div className="rounded border border-rose-500/40 bg-rose-950/30 px-2.5 py-1.5 text-[11px] text-rose-200">
                  {ioStatus}
                </div>
              )}
            </div>

            {/* Active Workbench Tab */}
            <div className="min-h-0 flex-1 overflow-hidden">
              {activeTab === 'editor' && (
                <EditorPanel
                  code={code}
                  onChange={handleCodeChange}
                  onSaveAndCompile={handleSaveAndCompile}
                  logs={logs}
                  compileError={compileError}
                  elapsedMs={elapsedMs}
                />
              )}
              {activeTab === 'params' && (
                <ParamsPanel
                  params={scadParams}
                  onParamChange={handleParamChange}
                  onExportScad={handleExportScad}
                />
              )}
              {activeTab === 'ai' && (
                <AiPanel
                  currentCode={code}
                  fileName={activeModelName}
                  onApplyCode={handleApplyAiCode}
                  canRevert={aiPrevCode !== null}
                  onRevert={handleRevertAi}
                  lastSummary={aiSummary}
                  lastPrintNotes={aiPrintNotes}
                />
              )}
              {activeTab === 'dfm' && (
                <DfmExportPanel
                  metrics={metrics}
                  printer={printer}
                  printers={PRINTER_PROFILES}
                  onSelectPrinter={setPrinter}
                  onExportStl={handleExportStl}
                  onExport3mf={handleExport3mf}
                  onExportScad={handleExportScad}
                  exporting3mf={exporting3mf}
                  hasGeometry={geometry !== null}
                />
              )}
            </div>
          </aside>
        )}

        {/* 3D Inspection Viewport (always visible) */}
        <section className="relative min-w-0 min-h-[240px] flex-1 h-full overflow-hidden">
          <button
            type="button"
            onClick={() => setSidebarOpen((v) => !v)}
            title={sidebarOpen ? 'Plein écran 3D' : 'Afficher l’atelier'}
            aria-label={sidebarOpen ? 'Masquer le panneau atelier' : 'Afficher le panneau atelier'}
            className="hidden md:flex absolute top-14 left-0 z-20 h-8 w-6 items-center justify-center rounded-r-md border border-l-0 border-slate-700/80 bg-[#141920]/95 text-slate-300 transition-colors hover:text-white"
          >
            {sidebarOpen ? (
              <PanelLeftClose className="h-3.5 w-3.5" />
            ) : (
              <PanelLeftOpen className="h-3.5 w-3.5" />
            )}
          </button>

          <button
            type="button"
            onClick={() => setSidebarOpen((v) => !v)}
            className="md:hidden absolute top-3 right-3 z-20 rounded-md border border-slate-700/80 bg-[#141920]/95 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:text-white"
          >
            {sidebarOpen ? 'Plein écran 3D' : 'Afficher éditeur'}
          </button>

          <CadViewport
            geometry={geometry}
            metrics={metrics}
            printer={printer}
            modelName={activeModelName}
            compiling={compiling}
            compileError={compileError}
            onFixWithAi={handleFixCompileErrorWithAi}
            fixingWithAi={fixingWithAi}
          />
        </section>
      </main>
    </div>
  );
}
