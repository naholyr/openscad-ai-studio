import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type * as THREE from 'three';
import {
  Check,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { CadViewport } from './components/CadViewport';
import { EditorPanel } from './components/EditorPanel';
import { ParamsPanel } from './components/ParamsPanel';
import { AiPanel } from './components/AiPanel';
import { DfmExportPanel } from './components/DfmExportPanel';
import { ImportMeshModal } from './components/ImportMeshModal';
import {
  analyzeZUpGeometry,
  export3mf,
  exportBinaryStl,
  parseStlToZUpGeometry,
} from './utils/meshAnalysis';
import {
  buildBooleanRemixTemplate,
  centerAndGroundGeometry,
  extractReverseGeometryReport,
  geometryToBinaryStlBuffer,
  mergeMeshParts,
  parseImportedMeshFile,
  renderMultiviewSnapshots,
  type ParsedMeshPart,
} from './utils/meshImport';
import { parseScadParams, updateScadParam } from './utils/scadParams';
import {
  createProject,
  deleteProject,
  getAllMeshAssets,
  getMeshAsset,
  getProject,
  initProjectStore,
  listProjects,
  normalizeAssetName,
  normalizeModelName,
  saveMeshAsset,
  saveProject,
  setActiveProjectName,
} from './utils/modelStorage';
import type {
  CompileAsset,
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

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('editor');
  const [sidebarOpen, setSidebarOpen] = useState(true);

  const [models, setModels] = useState<ModelSummary[]>([]);
  const [activeModelName, setActiveModelName] = useState<string>('');
  const [code, setCode] = useState<string>('');
  const [storageBackend, setStorageBackend] = useState<'indexeddb' | 'memory'>('indexeddb');

  const [creatingNew, setCreatingNew] = useState(false);
  const [newModelName, setNewModelName] = useState('');
  const [ioStatus, setIoStatus] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [pendingImport, setPendingImport] = useState<{
    fileName: string;
    parts: ParsedMeshPart[];
  } | null>(null);
  const [importBusyMode, setImportBusyMode] = useState<'remix' | 'reverse' | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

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
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());

  const scadParams = useMemo(() => parseScadParams(code), [code]);
  const importedAssetInCode = useMemo(() => {
    const match = code.match(/import\s*\(\s*"([^"]+\.stl)"/i);
    return match ? match[1] : null;
  }, [code]);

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

    const needsImportedAssets = /\bimport\s*\(/i.test(sourceCode);
    if (!needsImportedAssets) {
      worker.postMessage({ id: nextId, code: sourceCode });
      return;
    }

    getAllMeshAssets()
      .then((stored) => {
        if (nextId !== compileIdRef.current || workerRef.current !== worker) {
          return;
        }
        const assets: CompileAsset[] = stored.map((a) => ({
          name: a.name,
          buffer: a.stlBuffer,
        }));
        worker.postMessage({ id: nextId, code: sourceCode, assets });
      })
      .catch(() => {
        if (nextId === compileIdRef.current && workerRef.current === worker) {
          worker.postMessage({ id: nextId, code: sourceCode });
        }
      });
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

  // Initialize OpenSCAD + BOSL2 Web Worker and hydrate projects from IndexedDB
  useEffect(() => {
    let cancelled = false;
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

    initProjectStore()
      .then(({ models: initialModels, activeProject, backend }) => {
        if (cancelled) return;
        setStorageBackend(backend);
        setModels(initialModels);
        setActiveModelName(activeProject.name);
        setCode(activeProject.code);
        setAiSummary(activeProject.aiSummary ?? null);
        setAiPrintNotes(activeProject.aiPrintNotes ?? null);
        triggerCompile(activeProject.code);
      })
      .catch((err) => {
        if (cancelled) return;
        setIoStatus(
          err instanceof Error ? err.message : 'Impossible d’ouvrir la base IndexedDB.',
        );
      });

    return () => {
      cancelled = true;
      worker.terminate();
      workerRef.current = null;
      if (geometryRef.current) {
        geometryRef.current.dispose();
        geometryRef.current = null;
      }
    };
  }, [triggerCompile]);

  const persistCodeInBrowser = useCallback(
    (
      modelName: string,
      nextCode: string,
      aiMeta?: { summary?: string | null; printNotes?: string | null },
    ) => {
      if (!modelName) return;
      saveQueueRef.current = saveQueueRef.current
        .then(async () => {
          await saveProject(modelName, nextCode, aiMeta);
          const updatedList = await listProjects();
          setModels(updatedList);
          setIoStatus(null);
        })
        .catch((err) => {
          setIoStatus(err instanceof Error ? err.message : 'Erreur de sauvegarde IndexedDB.');
        });
    },
    [],
  );

  const getReferencedAssetsPayload = useCallback(async (scadCode: string) => {
    const matches = Array.from(scadCode.matchAll(/import\s*\(\s*"([^"]+\.stl)"/gi)).map(
      (m) => m[1],
    );
    const uniqueNames = Array.from(new Set(matches)).slice(0, 4);
    const out: Array<{ name: string; stlBase64: string }> = [];
    let totalBytes = 0;

    for (const assetName of uniqueNames) {
      const asset = await getMeshAsset(assetName);
      if (asset && totalBytes + asset.stlBuffer.byteLength <= 6 * 1024 * 1024) {
        totalBytes += asset.stlBuffer.byteLength;
        out.push({
          name: asset.name,
          stlBase64: arrayBufferToBase64(asset.stlBuffer),
        });
      }
    }
    return out;
  }, []);

  const selectModel = useCallback(
    async (name: string) => {
      try {
        const found = await getProject(name);
        if (!found) {
          setIoStatus('Projet introuvable dans IndexedDB.');
          return;
        }
        await setActiveProjectName(found.name);
        setActiveModelName(found.name);
        setCode(found.code);
        setAiSummary(found.aiSummary ?? null);
        setAiPrintNotes(found.aiPrintNotes ?? null);
        setAiPrevCode(null);
        setConfirmDelete(false);
        setIoStatus(null);
        triggerCompile(found.code);
      } catch (err) {
        setIoStatus(err instanceof Error ? err.message : 'Erreur d’ouverture du projet.');
      }
    },
    [triggerCompile],
  );

  const handleCreateModel = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = newModelName.trim();
    if (!raw) return;
    try {
      const created = await createProject(raw);
      const updatedList = await listProjects();
      setCreatingNew(false);
      setNewModelName('');
      setModels(updatedList);
      setActiveModelName(created.name);
      setCode(created.code);
      setAiSummary(null);
      setAiPrintNotes(null);
      setAiPrevCode(null);
      setIoStatus(null);
      triggerCompile(created.code);
    } catch (err) {
      setIoStatus(err instanceof Error ? err.message : 'Impossible de créer le projet.');
    }
  };

  const closePendingImport = useCallback(() => {
    if (pendingImport) {
      for (const p of pendingImport.parts) {
        p.geometry.dispose();
      }
    }
    setPendingImport(null);
    setImportBusyMode(null);
    setImportError(null);
  }, [pendingImport]);

  const handleIncomingFile = async (file: File) => {
    const lower = file.name.toLowerCase();
    setIoStatus(null);

    if (lower.endsWith('.scad') || file.type.startsWith('text/')) {
      try {
        const text = await file.text();
        const baseNormalized = normalizeModelName(file.name) ?? `import_${Date.now()}.scad`;
        let targetName = baseNormalized;
        if (await getProject(targetName)) {
          const stem = targetName.replace(/\.scad$/i, '');
          targetName = `${stem}_${Date.now().toString().slice(-4)}.scad`;
        }
        const created = await createProject(targetName, text);
        const updatedList = await listProjects();
        setModels(updatedList);
        setActiveModelName(created.name);
        setCode(created.code);
        setAiSummary(null);
        setAiPrintNotes(null);
        setAiPrevCode(null);
        triggerCompile(created.code);
      } catch (err) {
        setIoStatus(err instanceof Error ? err.message : 'Échec import .scad.');
      }
      return;
    }

    if (lower.endsWith('.stl') || lower.endsWith('.3mf')) {
      try {
        const parts = await parseImportedMeshFile(file);
        setImportError(null);
        setImportBusyMode(null);
        setPendingImport({ fileName: file.name, parts });
      } catch (err) {
        setIoStatus(err instanceof Error ? err.message : 'Échec lecture fichier 3D.');
      }
      return;
    }

    setIoStatus('Format non reconnu. Importez un fichier .scad, .stl ou .3mf.');
  };

  const handleImportInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await handleIncomingFile(file);
  };

  const buildSelectedGeometry = (
    parts: ParsedMeshPart[],
    selectedIndex: number,
    centerAndGround: boolean,
    fallbackName: string,
  ): { label: string; geom: THREE.BufferGeometry; triangleCount: number } => {
    const part =
      selectedIndex === -1 && parts.length > 1
        ? mergeMeshParts(parts, fallbackName)
        : parts[Math.max(0, Math.min(selectedIndex, parts.length - 1))];

    const normalizedGeom = centerAndGround
      ? centerAndGroundGeometry(part.geometry)
      : part.geometry.clone();

    if (selectedIndex === -1 && parts.length > 1) {
      part.geometry.dispose();
    }

    return {
      label: part.name,
      geom: normalizedGeom,
      triangleCount: part.triangleCount,
    };
  };

  const createUniqueProjectName = async (rawStem: string): Promise<string> => {
    const base = normalizeModelName(rawStem) ?? `modele_${Date.now()}.scad`;
    let candidate = base;
    if (await getProject(candidate)) {
      const stem = candidate.replace(/\.scad$/i, '');
      candidate = `${stem}_${Date.now().toString().slice(-4)}.scad`;
    }
    return candidate;
  };

  const handleConfirmImportRemix = async ({
    selectedIndex,
    centerAndGround,
  }: {
    selectedIndex: number;
    centerAndGround: boolean;
  }) => {
    if (!pendingImport || importBusyMode) return;
    setImportBusyMode('remix');
    setImportError(null);

    let workingGeom: THREE.BufferGeometry | null = null;
    try {
      const { label, geom, triangleCount } = buildSelectedGeometry(
        pendingImport.parts,
        selectedIndex,
        centerAndGround,
        pendingImport.fileName.replace(/\.(stl|3mf)$/i, ''),
      );
      workingGeom = geom;

      const stlBuffer = await geometryToBinaryStlBuffer(geom);
      const metricsInfo = analyzeZUpGeometry(geom);
      let assetName = normalizeAssetName(label);
      if (await getMeshAsset(assetName)) {
        const stem = assetName.replace(/\.stl$/i, '');
        assetName = `${stem}_${Date.now().toString().slice(-4)}.stl`;
      }

      await saveMeshAsset({
        name: assetName,
        stlBuffer,
        triangleCount,
        dimensions: metricsInfo.dimensions,
        createdAt: Date.now(),
      });

      const remixScad = buildBooleanRemixTemplate(assetName, metricsInfo.dimensions);
      const projectName = await createUniqueProjectName(
        `${assetName.replace(/\.stl$/i, '')}_remix`,
      );
      const created = await createProject(projectName, remixScad);
      const updatedList = await listProjects();

      setModels(updatedList);
      setActiveModelName(created.name);
      setCode(created.code);
      setAiSummary(null);
      setAiPrintNotes(null);
      setAiPrevCode(null);
      setActiveTab('params');
      closePendingImport();
      triggerCompile(created.code);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Erreur lors de l’import remix.');
      setImportBusyMode(null);
    } finally {
      workingGeom?.dispose();
    }
  };

  const runReverseEngineeringApi = useCallback(
    async (geom: THREE.BufferGeometry, sourceLabel: string, targetFileName: string, hint: string) => {
      geom.computeBoundingBox();
      if (!geom.attributes.normal) {
        geom.computeVertexNormals();
      }
      const report = extractReverseGeometryReport(geom, sourceLabel);
      const snapshots = renderMultiviewSnapshots(geom);

      const res = await fetch('/api/ai/generate-scad', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'reverse',
          prompt: hint,
          fileName: targetFileName,
          geometryReport: report,
          images: snapshots,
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
      return {
        scadCode: data.scadCode,
        summary: data.summary ?? '',
        printNotes: data.printNotes ?? '',
        snapshotCount: snapshots.length,
      };
    },
    [],
  );

  const handleConfirmImportReverseAi = async ({
    selectedIndex,
    centerAndGround,
    hint,
  }: {
    selectedIndex: number;
    centerAndGround: boolean;
    hint: string;
  }) => {
    if (!pendingImport || importBusyMode) return;
    setImportBusyMode('reverse');
    setImportError(null);

    let workingGeom: THREE.BufferGeometry | null = null;
    try {
      const { label, geom } = buildSelectedGeometry(
        pendingImport.parts,
        selectedIndex,
        centerAndGround,
        pendingImport.fileName.replace(/\.(stl|3mf)$/i, ''),
      );
      workingGeom = geom;

      const projectName = await createUniqueProjectName(`${label}_bosl2`);
      const result = await runReverseEngineeringApi(geom, label, projectName, hint);

      const created = await createProject(projectName, result.scadCode);
      await saveProject(created.name, result.scadCode, {
        summary: result.summary,
        printNotes: result.printNotes,
      });
      const updatedList = await listProjects();

      setModels(updatedList);
      setActiveModelName(created.name);
      setCode(result.scadCode);
      setAiSummary(result.summary);
      setAiPrintNotes(result.printNotes);
      setAiPrevCode(null);
      setActiveTab('params');
      closePendingImport();
      triggerCompile(result.scadCode);
    } catch (err) {
      setImportError(
        err instanceof Error ? err.message : 'Échec du reverse engineering IA.',
      );
      setImportBusyMode(null);
    } finally {
      workingGeom?.dispose();
    }
  };

  const handleReverseImportedAsset = async (assetName: string) => {
    const asset = await getMeshAsset(assetName);
    let sourceGeom: THREE.BufferGeometry | null = null;
    let shouldDisposeSource = false;

    try {
      if (asset) {
        const loader = new (await import('three/examples/jsm/loaders/STLLoader.js')).STLLoader();
        sourceGeom = loader.parse(asset.stlBuffer);
        shouldDisposeSource = true;
      } else if (geometry) {
        sourceGeom = geometry;
      } else {
        throw new Error(`Maillage ${assetName} introuvable dans IndexedDB.`);
      }

      const result = await runReverseEngineeringApi(
        sourceGeom,
        assetName,
        activeModelName,
        'Reconstruis cette pièce en code OpenSCAD + BOSL2 100 % paramétrique (sans import()).',
      );

      setAiPrevCode(code);
      setAiSummary(result.summary);
      setAiPrintNotes(result.printNotes);
      setCode(result.scadCode);
      persistCodeInBrowser(activeModelName, result.scadCode, {
        summary: result.summary,
        printNotes: result.printNotes,
      });
      triggerCompile(result.scadCode);

      return {
        lineCount: result.scadCode.split(/\r?\n/).length,
        paramCount: parseScadParams(result.scadCode).length,
        snapshotCount: result.snapshotCount,
      };
    } finally {
      if (shouldDisposeSource) {
        sourceGeom?.dispose();
      }
    }
  };

  const handleDeleteActiveModel = async () => {
    try {
      const remaining = await deleteProject(activeModelName);
      setModels(remaining);
      setConfirmDelete(false);
      if (remaining[0]) {
        await selectModel(remaining[0].name);
      }
    } catch (err) {
      setIoStatus(err instanceof Error ? err.message : 'Suppression impossible.');
      setConfirmDelete(false);
    }
  };

  const handleCodeChange = (next: string) => {
    setCode(next);
    persistCodeInBrowser(activeModelName, next);
    scheduleCompile(next, 600);
  };

  const handleParamChange = (name: string, val: number | boolean | string) => {
    const next = updateScadParam(code, name, val);
    setCode(next);
    persistCodeInBrowser(activeModelName, next);
    scheduleCompile(next, 320);
  };

  const handleSaveAndCompile = () => {
    persistCodeInBrowser(activeModelName, code);
    triggerCompile(code);
  };

  const handleApplyAiCode = async (nextCode: string, summary: string, printNotes: string) => {
    setAiPrevCode(code);
    setAiSummary(summary);
    setAiPrintNotes(printNotes);
    setCode(nextCode);
    persistCodeInBrowser(activeModelName, nextCode, { summary, printNotes });
    triggerCompile(nextCode);
  };

  const handleRevertAi = () => {
    if (!aiPrevCode) return;
    const prev = aiPrevCode;
    setAiPrevCode(null);
    setCode(prev);
    persistCodeInBrowser(activeModelName, prev);
    triggerCompile(prev);
  };

  const handleFixCompileErrorWithAi = async () => {
    if (!compileError || fixingWithAi) return;
    setFixingWithAi(true);
    try {
      const assetsPayload = await getReferencedAssetsPayload(code);
      const res = await fetch('/api/ai/generate-scad', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Corrige les erreurs de compilation OpenSCAD / BOSL2 de ce script.',
          currentCode: code,
          fileName: activeModelName,
          compileError,
          assets: assetsPayload,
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
    <div
      className="flex h-screen w-screen flex-col overflow-hidden bg-[#0D1014] text-slate-100"
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) {
          setDragOver(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const file = e.dataTransfer?.files?.[0];
        if (file) {
          void handleIncomingFile(file);
        }
      }}
    >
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

      {/* Main Split CAD Workspace: 3D viewport always visible */}
      <main className="relative flex flex-1 min-h-0 flex-col-reverse md:flex-row overflow-hidden">
        {sidebarOpen && (
          <aside className="flex h-[45%] min-h-[240px] w-full flex-col border-t border-slate-800/90 bg-[#12161D] md:h-full md:w-[370px] lg:w-[440px] xl:w-[480px] md:border-t-0 md:border-r shrink-0 overflow-hidden">
            {/* Active IndexedDB project toolbar */}
            <div className="border-b border-slate-800/90 bg-[#151A22] px-3 py-2.5 space-y-2">
              <div className="flex items-center gap-1.5">
                <select
                  value={activeModelName}
                  onChange={(e) => {
                    void selectModel(e.target.value);
                  }}
                  disabled={models.length === 0}
                  aria-label="Projet OpenSCAD actif"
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
                  title="Nouveau projet"
                  aria-label="Nouveau projet"
                  className="flex h-8 w-8 items-center justify-center rounded border border-slate-700 bg-[#0D1014] text-slate-300 transition-colors hover:border-amber-500/50 hover:text-amber-300 shrink-0"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>

                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  title="Importer .scad, .stl ou .3mf"
                  aria-label="Importer un fichier .scad, .stl ou .3mf"
                  className="flex h-8 w-8 items-center justify-center rounded border border-slate-700 bg-[#0D1014] text-slate-300 transition-colors hover:border-amber-500/50 hover:text-amber-300 shrink-0"
                >
                  <Upload className="h-3.5 w-3.5" />
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".scad,.stl,.3mf,text/plain,model/stl,model/3mf"
                  onChange={(e) => {
                    void handleImportInputChange(e);
                  }}
                  className="hidden"
                />

                {models.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setConfirmDelete((v) => !v)}
                    title="Supprimer ce projet"
                    aria-label="Supprimer ce projet"
                    className="flex h-8 w-8 items-center justify-center rounded border border-slate-700 bg-[#0D1014] text-slate-400 transition-colors hover:border-rose-500/50 hover:text-rose-300 shrink-0"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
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

              {confirmDelete && (
                <div className="flex items-center justify-between rounded border border-rose-500/40 bg-rose-950/30 px-2.5 py-1.5 text-[11px] text-rose-200">
                  <span>Supprimer « {activeModelName} » ?</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        void handleDeleteActiveModel();
                      }}
                      className="font-semibold text-rose-300 underline hover:text-white"
                    >
                      Confirmer
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(false)}
                      className="text-slate-400 hover:text-white"
                    >
                      Annuler
                    </button>
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>
                  {storageBackend === 'indexeddb'
                    ? 'BOSL2 embarqué · IndexedDB navigateur'
                    : 'BOSL2 embarqué · Mémoire session'}
                </span>
                <span className="font-mono tabular-nums text-slate-500">
                  {models.length} projets
                </span>
              </div>

              {importedAssetInCode && (
                <div className="flex items-center justify-between text-[11px] text-amber-300/90">
                  <span className="truncate font-mono">
                    Maillage importé : {importedAssetInCode}
                  </span>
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
                  importedAssetInCode={importedAssetInCode}
                  onReverseImportedAsset={handleReverseImportedAsset}
                  getReferencedAssetsPayload={getReferencedAssetsPayload}
                  onSwitchTab={setActiveTab}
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
            modelName={activeModelName || 'Chargement…'}
            compiling={compiling}
            compileError={compileError}
            onFixWithAi={handleFixCompileErrorWithAi}
            fixingWithAi={fixingWithAi}
          />
        </section>

        {dragOver && (
          <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center border-2 border-dashed border-amber-400 bg-[#0D1014]/85">
            <p className="rounded-md border border-amber-500/40 bg-[#141920] px-4 py-2 text-sm font-medium text-amber-300">
              Déposez un fichier .scad, .stl ou .3mf pour l’importer
            </p>
          </div>
        )}
      </main>

      {pendingImport && (
        <ImportMeshModal
          fileName={pendingImport.fileName}
          parts={pendingImport.parts}
          busyMode={importBusyMode}
          error={importError}
          onCancel={closePendingImport}
          onImportRemix={(opts) => {
            void handleConfirmImportRemix(opts);
          }}
          onImportReverseAi={(opts) => {
            void handleConfirmImportReverseAi(opts);
          }}
        />
      )}
    </div>
  );
}
