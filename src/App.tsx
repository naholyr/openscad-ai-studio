import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type * as THREE from 'three';
import {
  Check,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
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
  renderBooleanDiffPreviews,
  renderGeneratedIsoComparisonSnapshot,
  renderMultiviewSnapshots,
  sliceGeometryToOpenScad,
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
  listMeshAssets,
  listProjects,
  normalizeAssetName,
  normalizeModelName,
  renameProject,
  saveMeshAsset,
  saveProject,
  setActiveProjectName,
} from './utils/modelStorage';
import type {
  AiTokenUsage,
  BooleanDiffControlReport,
  BooleanDiffSnapshots,
  CompileAsset,
  CompileResult,
  ConversionProgressStep,
  MeshMetrics,
  ModelSummary,
  PendingDiffReview,
  PrinterProfile,
  ReverseProgressState,
  StoredAssetSummary,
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

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}

function addTokenUsage(a: AiTokenUsage, b?: AiTokenUsage): AiTokenUsage {
  if (!b) return a;
  return {
    promptTokens: a.promptTokens + (b.promptTokens ?? 0),
    thoughtsTokens: a.thoughtsTokens + (b.thoughtsTokens ?? 0),
    outputTokens: a.outputTokens + (b.outputTokens ?? 0),
    totalTokens: a.totalTokens + (b.totalTokens ?? 0),
  };
}

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('editor');
  const [sidebarOpen, setSidebarOpen] = useState(true);

  const [models, setModels] = useState<ModelSummary[]>([]);
  const [meshAssets, setMeshAssets] = useState<StoredAssetSummary[]>([]);
  const [activeModelName, setActiveModelName] = useState<string>('');
  const [code, setCode] = useState<string>('');
  const [storageBackend, setStorageBackend] = useState<'indexeddb' | 'memory'>('indexeddb');

  const [creatingNew, setCreatingNew] = useState(false);
  const [newModelName, setNewModelName] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [renameModelName, setRenameModelName] = useState('');
  const [ioStatus, setIoStatus] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [pendingImport, setPendingImport] = useState<{
    fileName: string;
    parts: ParsedMeshPart[];
  } | null>(null);
  const [importBusyMode, setImportBusyMode] = useState<'remix' | 'reverse' | 'slice' | null>(null);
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
  const [reverseProgress, setReverseProgress] = useState<ReverseProgressState | null>(null);
  const [pendingDiffReview, setPendingDiffReview] = useState<PendingDiffReview | null>(null);
  const [fixingDiff, setFixingDiff] = useState(false);
  const [comparingDiff, setComparingDiff] = useState(false);
  const [importDiffResolvedNotice, setImportDiffResolvedNotice] = useState<string | null>(null);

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
        listMeshAssets()
          .then((assetsList) => {
            if (!cancelled) setMeshAssets(assetsList);
          })
          .catch(() => undefined);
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
        setPendingDiffReview(null);
        setReverseProgress(null);
        setImportDiffResolvedNotice(null);
        setConfirmDelete(false);
        setRenaming(false);
        setRenameModelName('');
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
      setRenaming(false);
      setRenameModelName('');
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

  const handleRenameModel = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = renameModelName.trim();
    if (!raw || !activeModelName) return;
    try {
      await saveQueueRef.current.catch(() => undefined);
      const { project, models: updatedList } = await renameProject(activeModelName, raw);
      setModels(updatedList);
      setActiveModelName(project.name);
      setRenaming(false);
      setRenameModelName('');
      setIoStatus(null);
    } catch (err) {
      setIoStatus(err instanceof Error ? err.message : 'Impossible de renommer le projet.');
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
    setImportDiffResolvedNotice(null);
    setPendingDiffReview(null);
    setReverseProgress(null);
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
        setPendingDiffReview(null);
        setImportDiffResolvedNotice(null);
        setReverseProgress(null);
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
    const cleanedStem = (normalizeModelName(rawStem) ?? `modele_${Date.now()}.scad`)
      .replace(/\.scad$/i, '')
      .slice(0, 56);
    let candidate = `${cleanedStem}.scad`;
    let counter = 2;
    while (await getProject(candidate)) {
      const suffix = `_${counter}`;
      candidate = `${cleanedStem.slice(0, 64 - suffix.length)}${suffix}.scad`;
      counter++;
    }
    return candidate;
  };

  const buildConversionStem = useCallback(
    (assetName: string) => {
      const activeStem = activeModelName
        ? activeModelName
            .replace(/\.scad$/i, '')
            .replace(/_remix(?:_(\d+))?$/i, (_m, n: string | undefined) => (n ? `_${n}` : ''))
        : '';
      return activeStem || assetName.replace(/\.stl$/i, '') || 'modele';
    },
    [activeModelName],
  );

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
      listMeshAssets().then(setMeshAssets).catch(() => undefined);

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
      const startedAt = Date.now();
      const emptyUsage: AiTokenUsage = {
        promptTokens: 0,
        thoughtsTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      };

      const upsertStep = (
        steps: ConversionProgressStep[],
        nextStep: ConversionProgressStep,
      ): ConversionProgressStep[] => {
        const idx = steps.findIndex((s) => s.id === nextStep.id);
        if (idx === -1) return [...steps, nextStep];
        const copy = [...steps];
        copy[idx] = nextStep;
        return copy;
      };

      setPendingDiffReview(null);
      setImportDiffResolvedNotice(null);
      setReverseProgress({
        startedAt,
        aiCallsCount: 0,
        totalUsage: emptyUsage,
        steps: [
          {
            id: 'local_analyze',
            label: 'Extraction géométrique (étages Z, cloisons, cavités)',
            owner: 'local',
            status: 'running',
            detail: 'Découpage du maillage et calcul de la signature 3D…',
          },
          {
            id: 'local_render',
            label: 'Rendu des 5 vues techniques (altitude Z, isos, rayons X)',
            owner: 'local',
            status: 'pending',
          },
        ],
      });

      // Yield a frame so the modal/panel renders the active local step immediately
      await new Promise((r) => window.setTimeout(r, 20));

      geom.computeBoundingBox();
      if (!geom.attributes.normal) {
        geom.computeVertexNormals();
      }
      const tAnalyze0 = performance.now();
      const report = extractReverseGeometryReport(geom, sourceLabel);
      const tAnalyzeMs = performance.now() - tAnalyze0;
      const totalCavities = report.tiers.reduce((acc, t) => acc + t.cavities.length, 0);

      let sourceStlBase64: string | undefined;
      try {
        const stlBuf = await geometryToBinaryStlBuffer(geom);
        if (stlBuf.byteLength > 84 && stlBuf.byteLength <= 6 * 1024 * 1024) {
          sourceStlBase64 = arrayBufferToBase64(stlBuf);
        }
      } catch {
        // Non-blocking: diff control falls back cleanly if STL serialization fails
      }

      setReverseProgress((prev) =>
        prev
          ? {
              ...prev,
              steps: upsertStep(
                upsertStep(prev.steps, {
                  id: 'local_analyze',
                  label: 'Extraction géométrique (étages Z, cloisons, cavités)',
                  owner: 'local',
                  status: 'done',
                  elapsedMs: tAnalyzeMs,
                  detail: `${report.tiers.length} étages Z · ${totalCavities} cavités · ${report.triangleCount.toLocaleString('fr-FR')} tri.`,
                }),
                {
                  id: 'local_render',
                  label: 'Rendu des 5 vues techniques (altitude Z, isos, rayons X)',
                  owner: 'local',
                  status: 'running',
                  detail: 'Génération WebGL 960×720 + grille graduée en mm…',
                },
              ),
            }
          : prev,
      );

      await new Promise((r) => window.setTimeout(r, 20));

      const tRender0 = performance.now();
      const snapshots = renderMultiviewSnapshots(geom);
      const tRenderMs = performance.now() - tRender0;

      setReverseProgress((prev) =>
        prev
          ? {
              ...prev,
              steps: upsertStep(prev.steps, {
                id: 'local_render',
                label: 'Rendu des 5 vues techniques (altitude Z, isos, rayons X)',
                owner: 'local',
                status: 'done',
                elapsedMs: tRenderMs,
                detail: `${snapshots.length} captures PNG 960×720 prêtes`,
              }),
            }
          : prev,
      );

      type ReverseJobResult = {
        scadCode: string;
        summary?: string;
        printNotes?: string;
        modelUsed?: string;
        aiCallsCount?: number;
        totalUsage?: AiTokenUsage;
        fidelity?: { iouPct: number; volumeRatioPct: number; passed: boolean };
        diffControl?: BooleanDiffControlReport;
      };

      type AiJobPollResponse = {
        jobId: string;
        status: 'running' | 'done' | 'error';
        estimatedInputTokens?: number;
        aiCallsCount?: number;
        totalUsage?: AiTokenUsage;
        steps?: ConversionProgressStep[];
        result?: ReverseJobResult;
        error?: string;
      };

      const markRunningStepsError = (errMsg: string) => {
        setReverseProgress((prev) =>
          prev
            ? {
                ...prev,
                steps: prev.steps.map((s) =>
                  s.status === 'running' ? { ...s, status: 'error', detail: errMsg } : s,
                ),
              }
            : prev,
        );
      };

      try {
        const res = await fetch('/api/ai/generate-scad', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'reverse',
            prompt: hint,
            fileName: targetFileName,
            geometryReport: report,
            sourceStlBase64,
            images: snapshots,
            async: true,
          }),
        });

        const startData = (await res.json()) as {
          jobId?: string;
          estimatedInputTokens?: number;
          error?: string;
        };
        if (!res.ok || !startData.jobId) {
          throw new Error(startData.error ?? `Erreur HTTP ${res.status}`);
        }

        const jobId = startData.jobId;
        if (startData.estimatedInputTokens && startData.estimatedInputTokens > 0) {
          setReverseProgress((prev) =>
            prev
              ? {
                  ...prev,
                  estimatedInputTokens: startData.estimatedInputTokens,
                  aiCallsCount: Math.max(prev.aiCallsCount, 1),
                }
              : prev,
          );
        }

        let consecutivePollErrors = 0;
        let finalResult: ReverseJobResult | null = null;

        while (true) {
          await new Promise((r) => window.setTimeout(r, 750));

          let pollRes: Response;
          try {
            pollRes = await fetch(`/api/ai/jobs/${encodeURIComponent(jobId)}`, {
              cache: 'no-store',
            });
          } catch (netErr) {
            consecutivePollErrors++;
            if (consecutivePollErrors >= 6) {
              throw netErr instanceof Error
                ? netErr
                : new Error('Connexion au serveur perdue pendant la conversion.');
            }
            continue;
          }

          if (!pollRes.ok) {
            if (pollRes.status === 404) {
              throw new Error('La tâche serveur a expiré ou le serveur a redémarré.');
            }
            consecutivePollErrors++;
            if (consecutivePollErrors >= 5) {
              throw new Error(`Erreur de suivi serveur HTTP ${pollRes.status}`);
            }
            continue;
          }

          consecutivePollErrors = 0;
          const job = (await pollRes.json()) as AiJobPollResponse;

          setReverseProgress((prev) => {
            if (!prev) return prev;
            let nextSteps = prev.steps;
            if (Array.isArray(job.steps)) {
              for (const s of job.steps) {
                nextSteps = upsertStep(nextSteps, s);
              }
            }
            return {
              ...prev,
              estimatedInputTokens: job.estimatedInputTokens ?? prev.estimatedInputTokens,
              aiCallsCount: job.aiCallsCount ?? prev.aiCallsCount,
              totalUsage: job.totalUsage ?? prev.totalUsage,
              steps: nextSteps,
            };
          });

          if (job.status === 'done') {
            if (!job.result?.scadCode) {
              throw new Error('La tâche IA s’est terminée sans script OpenSCAD exploitable.');
            }
            finalResult = job.result;
            break;
          }

          if (job.status === 'error') {
            throw new Error(job.error ?? 'Erreur pendant la conversion IA.');
          }
        }

        let diffPreviews: BooleanDiffSnapshots | undefined;
        if (finalResult.diffControl?.hasDeviations) {
          diffPreviews = renderBooleanDiffPreviews(geom, {
            generatedStlBase64: finalResult.diffControl.generatedStlBase64,
            missingStlBase64: finalResult.diffControl.missingStlBase64,
            extraStlBase64: finalResult.diffControl.extraStlBase64,
          });
        }

        return {
          scadCode: finalResult.scadCode,
          summary: finalResult.summary ?? '',
          printNotes: finalResult.printNotes ?? '',
          snapshotCount: snapshots.length,
          modelUsed: finalResult.modelUsed,
          fidelity: finalResult.fidelity,
          diffControl: finalResult.diffControl,
          diffPreviews,
          sourceReport: report,
          sourceSnapshots: snapshots,
          sourceStlBase64,
          aiCallsCount: finalResult.aiCallsCount,
          totalUsage: finalResult.totalUsage,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Erreur pendant la conversion IA.';
        markRunningStepsError(msg);
        throw err instanceof Error ? err : new Error(msg);
      }
    },
    [],
  );

  const runDiffCorrectionApi = useCallback(
    async (review: PendingDiffReview) => {
      setFixingDiff(true);
      setImportError(null);

      const baseCalls = reverseProgress?.aiCallsCount ?? 0;
      const baseUsage: AiTokenUsage = reverseProgress?.totalUsage ?? {
        promptTokens: 0,
        thoughtsTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      };
      const stepSuffix = review.passNumber > 1 ? `_p${review.passNumber}` : '';
      const initialStepId = `ai_diff_correct${stepSuffix}`;

      const upsertStep = (
        steps: ConversionProgressStep[],
        nextStep: ConversionProgressStep,
      ): ConversionProgressStep[] => {
        const idx = steps.findIndex((s) => s.id === nextStep.id);
        if (idx === -1) return [...steps, nextStep];
        const copy = [...steps];
        copy[idx] = nextStep;
        return copy;
      };

      setReverseProgress((prev) => {
        const base = prev ?? {
          startedAt: Date.now(),
          aiCallsCount: baseCalls,
          totalUsage: baseUsage,
          steps: [],
        };
        return {
          ...base,
          aiCallsCount: baseCalls + 1,
          steps: upsertStep(base.steps, {
            id: initialStepId,
            label: 'Correction IA ciblée sur diffs booléens (étape 6)',
            owner: 'ai',
            status: 'running',
            detail: 'Envoi des 2 diffs booléens (Avant−Après & Après−Avant) à Gemini…',
          }),
        };
      });

      const markRunningStepsError = (errMsg: string) => {
        setReverseProgress((prev) =>
          prev
            ? {
                ...prev,
                steps: prev.steps.map((s) =>
                  s.status === 'running' ? { ...s, status: 'error', detail: errMsg } : s,
                ),
              }
            : prev,
        );
      };

      type DiffJobResult = {
        scadCode: string;
        summary?: string;
        printNotes?: string;
        modelUsed?: string;
        aiCallsCount?: number;
        totalUsage?: AiTokenUsage;
        diffControl?: BooleanDiffControlReport;
      };

      type DiffPollResponse = {
        jobId: string;
        status: 'running' | 'done' | 'error';
        estimatedInputTokens?: number;
        aiCallsCount?: number;
        totalUsage?: AiTokenUsage;
        steps?: ConversionProgressStep[];
        result?: DiffJobResult;
        error?: string;
      };

      try {
        const imagesPayload: Array<{ label: string; dataUrl: string }> = [];
        if (review.previews.missingImageDataUrl) {
          imagesPayload.push({
            label: 'Diff 1 : Avant − Après (matière manquante en orange)',
            dataUrl: review.previews.missingImageDataUrl,
          });
        }
        if (review.previews.extraImageDataUrl) {
          imagesPayload.push({
            label: 'Diff 2 : Après − Avant (matière en trop en cyan)',
            dataUrl: review.previews.extraImageDataUrl,
          });
        }
        if (review.sourceSnapshots[0]) {
          imagesPayload.push({
            label: `Modèle original ("Avant") — ${review.sourceSnapshots[0].label}`,
            dataUrl: review.sourceSnapshots[0].dataUrl,
          });
        }
        if (review.sourceSnapshots[1]) {
          imagesPayload.push({
            label: `Modèle original ("Avant") — ${review.sourceSnapshots[1].label}`,
            dataUrl: review.sourceSnapshots[1].dataUrl,
          });
        }
        const generatedIsoSnap = renderGeneratedIsoComparisonSnapshot(
          review.diffControl.generatedStlBase64,
        );
        if (generatedIsoSnap) {
          imagesPayload.push(generatedIsoSnap);
        }

        const res = await fetch('/api/ai/generate-scad', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'diff_correct',
            currentCode: review.scadCode,
            fileName: review.projectName,
            geometryReport: review.sourceReport,
            sourceStlBase64: review.sourceStlBase64,
            diffControl: review.diffControl,
            images: imagesPayload,
            async: true,
          }),
        });

        const startData = (await res.json()) as {
          jobId?: string;
          estimatedInputTokens?: number;
          error?: string;
        };
        if (!res.ok || !startData.jobId) {
          throw new Error(startData.error ?? `Erreur HTTP ${res.status}`);
        }

        let consecutivePollErrors = 0;
        let finalResult: DiffJobResult | null = null;

        while (true) {
          await new Promise((r) => window.setTimeout(r, 750));

          let pollRes: Response;
          try {
            pollRes = await fetch(`/api/ai/jobs/${encodeURIComponent(startData.jobId)}`, {
              cache: 'no-store',
            });
          } catch (netErr) {
            consecutivePollErrors++;
            if (consecutivePollErrors >= 6) {
              throw netErr instanceof Error
                ? netErr
                : new Error('Connexion au serveur perdue pendant la correction.');
            }
            continue;
          }

          if (!pollRes.ok) {
            if (pollRes.status === 404) {
              throw new Error('La tâche serveur a expiré ou le serveur a redémarré.');
            }
            consecutivePollErrors++;
            if (consecutivePollErrors >= 5) {
              throw new Error(`Erreur de suivi serveur HTTP ${pollRes.status}`);
            }
            continue;
          }

          consecutivePollErrors = 0;
          const job = (await pollRes.json()) as DiffPollResponse;

          setReverseProgress((prev) => {
            if (!prev) return prev;
            let nextSteps = prev.steps;
            if (Array.isArray(job.steps)) {
              for (const s of job.steps) {
                const scopedStep = stepSuffix ? { ...s, id: `${s.id}${stepSuffix}` } : s;
                nextSteps = upsertStep(nextSteps, scopedStep);
              }
            }
            return {
              ...prev,
              estimatedInputTokens: job.estimatedInputTokens ?? prev.estimatedInputTokens,
              aiCallsCount: baseCalls + (job.aiCallsCount ?? 0),
              totalUsage: addTokenUsage(baseUsage, job.totalUsage),
              steps: nextSteps,
            };
          });

          if (job.status === 'done') {
            if (!job.result?.scadCode) {
              throw new Error('La correction IA s’est terminée sans script OpenSCAD exploitable.');
            }
            finalResult = job.result;
            break;
          }

          if (job.status === 'error') {
            throw new Error(job.error ?? 'Erreur pendant la correction étape 6.');
          }
        }

        const nextDiff = finalResult.diffControl;
        if (nextDiff?.regressedFromCm3 !== undefined) {
          setPendingDiffReview({
            ...review,
            diffControl: {
              ...review.diffControl,
              regressedFromCm3: nextDiff.regressedFromCm3,
            },
          });
          return {
            hasDeviations: true,
            regressedFromCm3: nextDiff.regressedFromCm3,
            missingVolumeCm3: nextDiff.missingVolumeCm3,
            extraVolumeCm3: nextDiff.extraVolumeCm3,
            aiCallsCount: finalResult.aiCallsCount,
            totalUsage: finalResult.totalUsage,
          };
        }

        const nextSummary = finalResult.summary ?? review.summary;
        const nextPrintNotes = finalResult.printNotes ?? review.printNotes;
        await saveProject(review.projectName, finalResult.scadCode, {
          summary: nextSummary,
          printNotes: nextPrintNotes,
        });
        const updatedList = await listProjects();
        setModels(updatedList);
        setActiveModelName(review.projectName);
        setAiPrevCode(review.scadCode);
        setCode(finalResult.scadCode);
        setAiSummary(nextSummary);
        setAiPrintNotes(nextPrintNotes);
        triggerCompile(finalResult.scadCode);

        if (nextDiff?.hasDeviations) {
          const { STLLoader } = await import('three/examples/jsm/loaders/STLLoader.js');
          const loader = new STLLoader();
          const srcGeom = loader.parse(base64ToArrayBuffer(review.sourceStlBase64));
          try {
            const nextPreviews = renderBooleanDiffPreviews(srcGeom, {
              generatedStlBase64: nextDiff.generatedStlBase64,
              missingStlBase64: nextDiff.missingStlBase64,
              extraStlBase64: nextDiff.extraStlBase64,
            });
            setPendingDiffReview({
              ...review,
              scadCode: finalResult.scadCode,
              summary: nextSummary,
              printNotes: nextPrintNotes,
              diffControl: nextDiff,
              previews: nextPreviews,
              passNumber: review.passNumber + 1,
            });
          } finally {
            srcGeom.dispose();
          }
        } else {
          setPendingDiffReview(null);
          if (pendingImport) {
            setImportDiffResolvedNotice(
              'Diffs booléens conformes : rien ne dépasse — mission accomplie !',
            );
          }
        }

        return {
          hasDeviations: Boolean(nextDiff?.hasDeviations),
          missingVolumeCm3: nextDiff?.missingVolumeCm3,
          extraVolumeCm3: nextDiff?.extraVolumeCm3,
          aiCallsCount: finalResult.aiCallsCount,
          totalUsage: finalResult.totalUsage,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Échec de la correction étape 6.';
        markRunningStepsError(msg);
        if (pendingImport) {
          setImportError(msg);
        }
        throw err instanceof Error ? err : new Error(msg);
      } finally {
        setFixingDiff(false);
      }
    },
    [pendingImport, reverseProgress, triggerCompile],
  );

  const handleCompareWithReference = useCallback(
    async (refKey: string) => {
      if (!activeModelName || !code.trim()) {
        throw new Error('Aucun script actif à comparer.');
      }
      setComparingDiff(true);
      setImportError(null);
      setImportDiffResolvedNotice(null);
      setPendingDiffReview(null);

      const startedAt = Date.now();
      const emptyUsage: AiTokenUsage = {
        promptTokens: 0,
        thoughtsTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      };
      const isAsset = refKey.startsWith('asset:');
      const refName = refKey.replace(/^(asset|project):/, '');
      const stepId = 'local_diff_resume';
      const stepLabel = `Contrôle diff booléen 3D vs ${refName}`;

      setReverseProgress({
        startedAt,
        aiCallsCount: 0,
        totalUsage: emptyUsage,
        steps: [
          {
            id: stepId,
            label: stepLabel,
            owner: 'local',
            status: 'running',
            detail: 'Préparation des géométries et calcul OpenSCAD CGAL…',
          },
        ],
      });

      let sourceGeom: THREE.BufferGeometry | null = null;
      try {
        let sourceStlBase64: string | undefined;
        let sourceScadCode: string | undefined;
        let sourceAssets: Array<{ name: string; stlBase64: string }> | undefined;

        const { STLLoader } = await import('three/examples/jsm/loaders/STLLoader.js');
        const loader = new STLLoader();

        if (isAsset) {
          const asset = await getMeshAsset(refName);
          if (!asset) {
            throw new Error(`Maillage STL « ${refName} » introuvable dans IndexedDB.`);
          }
          if (asset.stlBuffer.byteLength > 8 * 1024 * 1024) {
            throw new Error(`Le maillage « ${refName} » dépasse 8 Mo.`);
          }
          sourceStlBase64 = arrayBufferToBase64(asset.stlBuffer);
          sourceGeom = loader.parse(asset.stlBuffer);
        } else {
          const refProject = await getProject(refName);
          if (!refProject) {
            throw new Error(`Projet « ${refName} » introuvable.`);
          }
          sourceScadCode = refProject.code;
          sourceAssets = await getReferencedAssetsPayload(refProject.code);
        }

        let generatedStlBase64: string | undefined;
        let generatedAssets: Array<{ name: string; stlBase64: string }> | undefined;
        if (geometry && !compiling && !compileError) {
          const genBuf = await geometryToBinaryStlBuffer(geometry);
          if (genBuf.byteLength > 84 && genBuf.byteLength <= 8 * 1024 * 1024) {
            generatedStlBase64 = arrayBufferToBase64(genBuf);
          }
        }
        if (!generatedStlBase64) {
          generatedAssets = await getReferencedAssetsPayload(code);
        }

        let sourceReport = sourceGeom ? extractReverseGeometryReport(sourceGeom, refName) : undefined;

        const res = await fetch('/api/diff/compare', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(sourceStlBase64 ? { sourceStlBase64 } : { sourceScadCode, sourceAssets }),
            ...(generatedStlBase64
              ? { generatedStlBase64 }
              : { generatedScadCode: code, generatedAssets }),
            ...(sourceReport ? { geometryReport: sourceReport } : {}),
          }),
        });

        const data = (await res.json()) as {
          diffControl?: BooleanDiffControlReport;
          sourceStlBase64?: string;
          error?: string;
        };
        if (!res.ok || !data.diffControl) {
          throw new Error(data.error ?? `Erreur HTTP ${res.status}`);
        }

        if (!sourceStlBase64 && data.sourceStlBase64) {
          sourceStlBase64 = data.sourceStlBase64;
        }
        if (!sourceGeom && sourceStlBase64) {
          sourceGeom = loader.parse(base64ToArrayBuffer(sourceStlBase64));
        }
        if (!sourceGeom || !sourceStlBase64) {
          throw new Error('Impossible de reconstruire le maillage de référence.');
        }

        sourceGeom.computeBoundingBox();
        if (!sourceGeom.attributes.normal) {
          sourceGeom.computeVertexNormals();
        }
        if (!sourceReport) {
          sourceReport = extractReverseGeometryReport(sourceGeom, refName);
        }

        const diffControl = data.diffControl;
        const elapsed = Date.now() - startedAt;
        const detail = !diffControl.hasDeviations
          ? `Diffs conformes (${diffControl.method === 'openscad_cgal' ? 'CGAL' : 'voxels'}) : rien ne dépasse — mission accomplie !`
          : `Écarts détectés · Manquant: ${diffControl.missingVolumeCm3} cm³ (${diffControl.missingZones.length} z.) · En trop: ${diffControl.extraVolumeCm3} cm³ (${diffControl.extraZones.length} z.)`;

        setReverseProgress((prev) =>
          prev
            ? {
                ...prev,
                steps: prev.steps.map((s) =>
                  s.id === stepId ? { ...s, status: 'done', elapsedMs: elapsed, detail } : s,
                ),
              }
            : prev,
        );

        if (diffControl.hasDeviations) {
          const sourceSnapshots = renderMultiviewSnapshots(sourceGeom);
          const diffPreviews = renderBooleanDiffPreviews(sourceGeom, {
            generatedStlBase64: diffControl.generatedStlBase64,
            missingStlBase64: diffControl.missingStlBase64,
            extraStlBase64: diffControl.extraStlBase64,
          });
          setPendingDiffReview({
            projectName: activeModelName,
            scadCode: code,
            summary: aiSummary ?? '',
            printNotes: aiPrintNotes ?? '',
            sourceStlBase64,
            sourceReport,
            sourceSnapshots,
            diffControl,
            previews: diffPreviews,
            passNumber: 1,
          });
        }

        return {
          hasDeviations: diffControl.hasDeviations,
          referenceName: refName,
          missingVolumeCm3: diffControl.missingVolumeCm3,
          extraVolumeCm3: diffControl.extraVolumeCm3,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Échec de comparaison booléenne 3D.';
        setReverseProgress((prev) =>
          prev
            ? {
                ...prev,
                steps: prev.steps.map((s) =>
                  s.status === 'running' ? { ...s, status: 'error', detail: msg } : s,
                ),
              }
            : prev,
        );
        throw err instanceof Error ? err : new Error(msg);
      } finally {
        sourceGeom?.dispose();
        setComparingDiff(false);
      }
    },
    [
      activeModelName,
      aiPrintNotes,
      aiSummary,
      code,
      compileError,
      compiling,
      geometry,
      getReferencedAssetsPayload,
    ],
  );

  const handleCompareWithUploadedFile = useCallback(
    async (file: File) => {
      const parts = await parseImportedMeshFile(file);
      let workingGeom: THREE.BufferGeometry | null = null;
      try {
        const { label, geom, triangleCount } = buildSelectedGeometry(
          parts,
          parts.length > 1 ? -1 : 0,
          true,
          file.name.replace(/\.(stl|3mf)$/i, ''),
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
        const updatedAssets = await listMeshAssets();
        setMeshAssets(updatedAssets);
        return await handleCompareWithReference(`asset:${assetName}`);
      } finally {
        workingGeom?.dispose();
        for (const p of parts) {
          p.geometry.dispose();
        }
      }
    },
    [handleCompareWithReference],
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
    if (!pendingImport || importBusyMode || fixingDiff) return;
    setImportBusyMode('reverse');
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

      const projectName = await createUniqueProjectName(`${label}_bosl2`);
      const result = await runReverseEngineeringApi(geom, label, projectName, hint);

      if (result.sourceStlBase64) {
        const assetName = normalizeAssetName(label);
        if (!(await getMeshAsset(assetName))) {
          const metricsInfo = analyzeZUpGeometry(geom);
          await saveMeshAsset({
            name: assetName,
            stlBuffer: base64ToArrayBuffer(result.sourceStlBase64),
            triangleCount,
            dimensions: metricsInfo.dimensions,
            createdAt: Date.now(),
          });
          listMeshAssets().then(setMeshAssets).catch(() => undefined);
        }
      }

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
      triggerCompile(result.scadCode);

      if (result.diffControl?.hasDeviations && result.diffPreviews && result.sourceStlBase64) {
        setPendingDiffReview({
          projectName: created.name,
          scadCode: result.scadCode,
          summary: result.summary,
          printNotes: result.printNotes,
          sourceStlBase64: result.sourceStlBase64,
          sourceReport: result.sourceReport,
          sourceSnapshots: result.sourceSnapshots,
          diffControl: result.diffControl,
          previews: result.diffPreviews,
          passNumber: 1,
        });
        setImportBusyMode(null);
      } else if (result.diffControl && !result.diffControl.hasDeviations) {
        setImportDiffResolvedNotice(
          'Contrôle étape 5 validé : rien ne dépasse entre Avant et Après — mission accomplie !',
        );
        setImportBusyMode(null);
      } else {
        setActiveTab('params');
        closePendingImport();
      }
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
    await saveQueueRef.current.catch(() => undefined);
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

      const projectName = await createUniqueProjectName(
        `${buildConversionStem(assetName)}_bosl2`,
      );
      const result = await runReverseEngineeringApi(
        sourceGeom,
        assetName,
        projectName,
        'Reconstruis cette pièce en code OpenSCAD + BOSL2 100 % paramétrique (sans import()).',
      );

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
      setConfirmDelete(false);
      setRenaming(false);
      setRenameModelName('');
      setIoStatus(null);
      triggerCompile(result.scadCode);

      if (result.diffControl?.hasDeviations && result.diffPreviews && result.sourceStlBase64) {
        setPendingDiffReview({
          projectName: created.name,
          scadCode: result.scadCode,
          summary: result.summary,
          printNotes: result.printNotes,
          sourceStlBase64: result.sourceStlBase64,
          sourceReport: result.sourceReport,
          sourceSnapshots: result.sourceSnapshots,
          diffControl: result.diffControl,
          previews: result.diffPreviews,
          passNumber: 1,
        });
      }

      return {
        projectName: created.name,
        lineCount: result.scadCode.split(/\r?\n/).length,
        paramCount: parseScadParams(result.scadCode).length,
        snapshotCount: result.snapshotCount,
        modelUsed: result.modelUsed,
        fidelity: result.fidelity,
        diffControl: result.diffControl,
        aiCallsCount: result.aiCallsCount,
        totalUsage: result.totalUsage,
      };
    } finally {
      if (shouldDisposeSource) {
        sourceGeom?.dispose();
      }
    }
  };

  const handleConfirmImportSliceLocal = async ({
    selectedIndex,
    centerAndGround,
  }: {
    selectedIndex: number;
    centerAndGround: boolean;
  }) => {
    if (!pendingImport || importBusyMode) return;
    setImportBusyMode('slice');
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

      const result = sliceGeometryToOpenScad(geom, label);
      const summary = `Conversion locale par tranches Z (${result.tierCount} étages, ${result.loopCount} contours). Ajustez l'épaisseur des murs avec epaisseur_murs_delta et la hauteur de chaque étage dans l'onglet Paramètres.`;
      const projectName = await createUniqueProjectName(`${label}_tranches`);
      const created = await createProject(projectName, result.scadCode);
      await saveProject(created.name, result.scadCode, { summary, printNotes: '' });
      const updatedList = await listProjects();

      setModels(updatedList);
      setActiveModelName(created.name);
      setCode(result.scadCode);
      setAiSummary(summary);
      setAiPrintNotes('');
      setAiPrevCode(null);
      setActiveTab('params');
      closePendingImport();
      triggerCompile(result.scadCode);
    } catch (err) {
      setImportError(
        err instanceof Error ? err.message : 'Échec de l’extraction locale par tranches Z.',
      );
      setImportBusyMode(null);
    } finally {
      workingGeom?.dispose();
    }
  };

  const handleSliceImportedAssetLocally = async (assetName: string) => {
    await saveQueueRef.current.catch(() => undefined);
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

      const result = sliceGeometryToOpenScad(sourceGeom, assetName);
      const summary = `Conversion locale par tranches Z (${result.tierCount} étages, ${result.loopCount} contours). Ajustez l'épaisseur des murs (epaisseur_murs_delta) et les hauteurs d'étages dans Paramètres.`;

      const projectName = await createUniqueProjectName(
        `${buildConversionStem(assetName)}_tranches`,
      );
      const created = await createProject(projectName, result.scadCode);
      await saveProject(created.name, result.scadCode, {
        summary,
        printNotes: '',
      });
      const updatedList = await listProjects();

      setModels(updatedList);
      setActiveModelName(created.name);
      setCode(result.scadCode);
      setAiSummary(summary);
      setAiPrintNotes('');
      setAiPrevCode(null);
      setConfirmDelete(false);
      setRenaming(false);
      setRenameModelName('');
      setIoStatus(null);
      triggerCompile(result.scadCode);

      return {
        projectName: created.name,
        lineCount: result.scadCode.split(/\r?\n/).length,
        paramCount: parseScadParams(result.scadCode).length,
        tierCount: result.tierCount,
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
                  onClick={() => {
                    setCreatingNew((v) => !v);
                    setRenaming(false);
                    setConfirmDelete(false);
                    setIoStatus(null);
                  }}
                  title="Nouveau projet"
                  aria-label="Nouveau projet"
                  className="flex h-8 w-8 items-center justify-center rounded border border-slate-700 bg-[#0D1014] text-slate-300 transition-colors hover:border-amber-500/50 hover:text-amber-300 shrink-0"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>

                <button
                  type="button"
                  disabled={!activeModelName}
                  onClick={() => {
                    setRenaming((v) => {
                      const next = !v;
                      if (next) {
                        setRenameModelName(activeModelName);
                      }
                      return next;
                    });
                    setCreatingNew(false);
                    setConfirmDelete(false);
                    setIoStatus(null);
                  }}
                  title="Renommer ce projet"
                  aria-label="Renommer ce projet"
                  className="flex h-8 w-8 items-center justify-center rounded border border-slate-700 bg-[#0D1014] text-slate-300 transition-colors hover:border-amber-500/50 hover:text-amber-300 disabled:opacity-40 shrink-0"
                >
                  <Pencil className="h-3.5 w-3.5" />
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
                    onClick={() => {
                      setConfirmDelete((v) => !v);
                      setCreatingNew(false);
                      setRenaming(false);
                    }}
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
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setCreatingNew(false);
                        setNewModelName('');
                      }
                    }}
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

              {renaming && (
                <form onSubmit={handleRenameModel} className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={renameModelName}
                    onChange={(e) => setRenameModelName(e.target.value)}
                    onFocus={(e) => {
                      const dotIdx = e.currentTarget.value.lastIndexOf('.');
                      if (dotIdx > 0) {
                        e.currentTarget.setSelectionRange(0, dotIdx);
                      } else {
                        e.currentTarget.select();
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setRenaming(false);
                        setRenameModelName('');
                        setIoStatus(null);
                      }
                    }}
                    placeholder="nouveau_nom.scad"
                    aria-label="Nouveau nom du projet"
                    className="min-w-0 flex-1 rounded border border-slate-700 bg-[#0D1014] px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-amber-500"
                    autoFocus
                  />
                  <button
                    type="submit"
                    className="flex h-7 w-7 items-center justify-center rounded bg-amber-500 text-slate-950 hover:bg-amber-400 shrink-0"
                    title="Valider le renommage"
                    aria-label="Valider le renommage"
                  >
                    <Check className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRenaming(false);
                      setRenameModelName('');
                      setIoStatus(null);
                    }}
                    className="flex h-7 w-7 items-center justify-center rounded border border-slate-700 text-slate-400 hover:text-white shrink-0"
                    title="Annuler"
                    aria-label="Annuler le renommage"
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
                  onSliceImportedAssetLocally={handleSliceImportedAssetLocally}
                  getReferencedAssetsPayload={getReferencedAssetsPayload}
                  onSwitchTab={setActiveTab}
                  reverseProgress={reverseProgress}
                  pendingDiffReview={pendingDiffReview}
                  fixingDiff={fixingDiff}
                  comparingDiff={comparingDiff}
                  models={models}
                  meshAssets={meshAssets}
                  onCompareWithReference={handleCompareWithReference}
                  onCompareWithUploadedFile={handleCompareWithUploadedFile}
                  onConfirmDiffFix={async () => {
                    if (!pendingDiffReview) {
                      return { hasDeviations: false };
                    }
                    return runDiffCorrectionApi(pendingDiffReview);
                  }}
                  onDismissDiffReview={() => {
                    setPendingDiffReview(null);
                  }}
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
          reverseProgress={reverseProgress}
          pendingDiffReview={pendingDiffReview}
          fixingDiff={fixingDiff}
          diffResolvedNotice={importDiffResolvedNotice}
          onCancel={closePendingImport}
          onConfirmDiffFix={() => {
            if (pendingDiffReview) {
              void runDiffCorrectionApi(pendingDiffReview).catch(() => undefined);
            }
          }}
          onKeepDiffAsIs={() => {
            closePendingImport();
            setActiveTab('params');
          }}
          onImportRemix={(opts) => {
            void handleConfirmImportRemix(opts);
          }}
          onImportSliceLocal={(opts) => {
            void handleConfirmImportSliceLocal(opts);
          }}
          onImportReverseAi={(opts) => {
            void handleConfirmImportReverseAi(opts);
          }}
        />
      )}
    </div>
  );
}
