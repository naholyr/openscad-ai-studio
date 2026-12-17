import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Code2,
  GitCompareArrows,
  Layers,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Sparkles,
  Upload,
} from 'lucide-react';
import type {
  AiTokenUsage,
  BooleanDiffControlReport,
  ModelSummary,
  PendingDiffReview,
  ReverseProgressState,
  StoredAssetSummary,
  WorkspaceTab,
} from '../types/cad';
import { BooleanDiffConfirmCard } from './BooleanDiffConfirmCard';
import { ReverseProgressTracker } from './ReverseProgressTracker';

interface AiPanelProps {
  currentCode: string;
  fileName: string;
  onApplyCode: (nextCode: string, summary: string, printNotes: string) => void;
  canRevert: boolean;
  onRevert: () => void;
  lastSummary: string | null;
  lastPrintNotes: string | null;
  importedAssetInCode: string | null;
  onReverseImportedAsset: (assetName: string) => Promise<{
    projectName: string;
    lineCount: number;
    paramCount: number;
    snapshotCount: number;
    modelUsed?: string;
    fidelity?: { iouPct: number; volumeRatioPct: number; passed: boolean };
    diffControl?: BooleanDiffControlReport;
    aiCallsCount?: number;
    totalUsage?: AiTokenUsage;
  }>;
  onSliceImportedAssetLocally: (assetName: string) => Promise<{
    projectName: string;
    lineCount: number;
    paramCount: number;
    tierCount: number;
  }>;
  getReferencedAssetsPayload: (
    scadCode: string,
  ) => Promise<Array<{ name: string; stlBase64: string }>>;
  onSwitchTab: (tab: WorkspaceTab) => void;
  reverseProgress?: ReverseProgressState | null;
  pendingDiffReview?: PendingDiffReview | null;
  fixingDiff?: boolean;
  comparingDiff?: boolean;
  models?: ModelSummary[];
  meshAssets?: StoredAssetSummary[];
  onCompareWithReference?: (refKey: string) => Promise<{
    hasDeviations: boolean;
    referenceName: string;
    missingVolumeCm3: number;
    extraVolumeCm3: number;
  }>;
  onCompareWithUploadedFile?: (file: File) => Promise<{
    hasDeviations: boolean;
    referenceName: string;
    missingVolumeCm3: number;
    extraVolumeCm3: number;
  }>;
  onConfirmDiffFix?: () => Promise<{
    hasDeviations: boolean;
    regressedFromCm3?: number;
    missingVolumeCm3?: number;
    extraVolumeCm3?: number;
    aiCallsCount?: number;
    totalUsage?: AiTokenUsage;
  }>;
  onDismissDiffReview?: () => void;
}

const QUICK_PROMPTS = [
  'Ajoute des chanfreins de 1 mm sur les arêtes exposées et des congés de renfort.',
  'Ajoute 4 perçages de fixation M3 traversants (diamètre 3,4 mm) aux coins.',
  'Ajoute des ouvertures d’aération ou d’allègement sans affaiblir les parois.',
  'Vérifie le jeu d’assemblage à 0,30 mm et pose bien toutes les pièces à Z = 0.',
];

const DIFF_REF_STORAGE_KEY = 'forgescad.diffRefByProject.v1';

function readRememberedRef(projectName: string): string | null {
  try {
    const raw = window.localStorage.getItem(DIFF_REF_STORAGE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, string>;
    return typeof map[projectName] === 'string' ? map[projectName] : null;
  } catch {
    return null;
  }
}

function saveRememberedRef(projectName: string, refKey: string) {
  try {
    const raw = window.localStorage.getItem(DIFF_REF_STORAGE_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    if (refKey) {
      map[projectName] = refKey;
    } else {
      delete map[projectName];
    }
    window.localStorage.setItem(DIFF_REF_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function extractStemVariants(name: string): { directStem: string; rootStem: string } {
  const noExt = name.replace(/\.(scad|stl)$/i, '');
  const directStem = noExt.replace(/(?:_bosl2|_tranches|_remix)(?:_\d+)?$/i, '').toLowerCase();
  const rootStem = directStem.replace(/(?:_(?:bosl2|tranches|remix)|_\d+)+$/i, '').toLowerCase();
  return { directStem, rootStem };
}

function pickBestMatchingReference(
  fileName: string,
  meshAssets: StoredAssetSummary[],
  otherModels: ModelSummary[],
): string {
  const { directStem, rootStem } = extractStemVariants(fileName);
  const stems = directStem === rootStem ? [directStem] : [directStem, rootStem];

  for (const stem of stems) {
    if (!stem) continue;
    const exactAsset = meshAssets.find((a) => a.name.toLowerCase() === `${stem}.stl`);
    if (exactAsset) return `asset:${exactAsset.name}`;

    const numberedAsset = meshAssets.find((a) => {
      const lower = a.name.toLowerCase();
      return lower.startsWith(`${stem}_`) && lower.endsWith('.stl') && /^_\d+\.stl$/.test(lower.slice(stem.length));
    });
    if (numberedAsset) return `asset:${numberedAsset.name}`;
  }

  for (const stem of stems) {
    if (!stem) continue;
    const exactScad = otherModels.find((m) => m.name.toLowerCase() === `${stem}.scad`);
    if (exactScad) return `project:${exactScad.name}`;

    const remixScad =
      otherModels.find((m) => m.name.toLowerCase() === `${stem}_remix.scad`) ??
      otherModels.find((m) => {
        const lower = m.name.toLowerCase();
        return lower.startsWith(`${stem}_remix_`) && lower.endsWith('.scad');
      });
    if (remixScad) return `project:${remixScad.name}`;
  }

  // Never fall back to an unrelated project or another _bosl2 pass automatically
  return '';
}

export function AiPanel({
  currentCode,
  fileName,
  onApplyCode,
  canRevert,
  onRevert,
  lastSummary,
  lastPrintNotes,
  importedAssetInCode,
  onReverseImportedAsset,
  onSliceImportedAssetLocally,
  getReferencedAssetsPayload,
  onSwitchTab,
  reverseProgress,
  pendingDiffReview,
  fixingDiff = false,
  comparingDiff = false,
  models = [],
  meshAssets = [],
  onCompareWithReference,
  onCompareWithUploadedFile,
  onConfirmDiffFix,
  onDismissDiffReview,
}: AiPanelProps) {
  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState<'create' | 'modify'>('create');
  const [loading, setLoading] = useState(false);
  const [reversing, setReversing] = useState(false);
  const [slicingLocal, setSlicingLocal] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    title: string;
    detail: string;
  } | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [selectedRefKey, setSelectedRefKey] = useState('');
  const refFileInputRef = useRef<HTMLInputElement | null>(null);
  const lastFileNameRef = useRef<string | null>(null);

  const otherModels = useMemo(
    () => models.filter((m) => m.name !== fileName),
    [models, fileName],
  );

  useEffect(() => {
    const fileChanged = lastFileNameRef.current !== fileName;
    lastFileNameRef.current = fileName;

    const validKeys = new Set<string>([
      ...meshAssets.map((a) => `asset:${a.name}`),
      ...otherModels.map((m) => `project:${m.name}`),
    ]);

    if (!fileChanged && selectedRefKey && validKeys.has(selectedRefKey)) {
      return;
    }

    const remembered = readRememberedRef(fileName);
    if (remembered && validKeys.has(remembered)) {
      setSelectedRefKey(remembered);
      return;
    }

    setSelectedRefKey(pickBestMatchingReference(fileName, meshAssets, otherModels));
  }, [fileName, meshAssets, otherModels, selectedRefKey]);

  useEffect(() => {
    if (!loading && !reversing && !fixingDiff && !comparingDiff) return;
    const baseStartedAt =
      (reversing || fixingDiff || comparingDiff) && reverseProgress?.startedAt
        ? reverseProgress.startedAt
        : Date.now();
    setElapsedSec(Math.max(0, Math.floor((Date.now() - baseStartedAt) / 1000)));
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - baseStartedAt) / 1000)));
    }, 350);
    return () => window.clearInterval(timer);
  }, [loading, reversing, fixingDiff, comparingDiff, reverseProgress?.startedAt]);

  const [liveSubmitTokens, setLiveSubmitTokens] = useState<number>(0);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = prompt.trim();
    if (trimmed.length < 3 || loading || reversing || slicingLocal) return;

    setLoading(true);
    setLiveSubmitTokens(0);
    setError(null);
    setFeedback(null);

    try {
      const targetCode = mode === 'modify' ? currentCode : '';
      const assetsPayload = targetCode
        ? await getReferencedAssetsPayload(targetCode)
        : [];

      const res = await fetch('/api/ai/generate-scad', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: trimmed,
          currentCode: targetCode,
          fileName,
          assets: assetsPayload,
          async: true,
        }),
      });
      const startData = (await res.json()) as {
        jobId?: string;
        error?: string;
      };
      if (!res.ok || !startData.jobId) {
        throw new Error(startData.error ?? `Erreur HTTP ${res.status}`);
      }

      type SubmitJobResult = {
        scadCode?: string;
        summary?: string;
        printNotes?: string;
        modelUsed?: string;
        verified?: boolean;
        repairAttempts?: number;
        aiCallsCount?: number;
        totalUsage?: AiTokenUsage;
      };
      let data: SubmitJobResult | null = null;
      let pollErrs = 0;

      while (true) {
        await new Promise((r) => window.setTimeout(r, 700));
        let pollRes: Response;
        try {
          pollRes = await fetch(`/api/ai/jobs/${encodeURIComponent(startData.jobId)}`, {
            cache: 'no-store',
          });
        } catch (netErr) {
          pollErrs++;
          if (pollErrs >= 6) throw netErr;
          continue;
        }
        if (!pollRes.ok) {
          if (pollRes.status === 404) {
            throw new Error('La tâche serveur a expiré.');
          }
          pollErrs++;
          if (pollErrs >= 5) throw new Error(`Erreur HTTP ${pollRes.status}`);
          continue;
        }
        pollErrs = 0;
        const job = (await pollRes.json()) as {
          status: 'running' | 'done' | 'error';
          totalUsage?: AiTokenUsage;
          result?: SubmitJobResult;
          error?: string;
        };
        if (job.totalUsage?.totalTokens) {
          setLiveSubmitTokens(job.totalUsage.totalTokens);
        }
        if (job.status === 'done' && job.result) {
          data = job.result;
          break;
        }
        if (job.status === 'error') {
          throw new Error(job.error ?? 'Échec de génération IA.');
        }
      }

      if (!data?.scadCode) {
        throw new Error('Aucun script OpenSCAD exploitable retourné.');
      }
      onApplyCode(data.scadCode, data.summary ?? '', data.printNotes ?? '');
      const lineCount = data.scadCode.split(/\r?\n/).length;
      const usageTxt =
        data.totalUsage && data.totalUsage.totalTokens > 0
          ? ` · ${data.aiCallsCount ?? 1} appel${(data.aiCallsCount ?? 1) > 1 ? 's' : ''} IA (${data.totalUsage.totalTokens.toLocaleString('fr-FR')} tokens)`
          : '';
      setFeedback({
        title: 'Script OpenSCAD généré et appliqué',
        detail: `${lineCount} lignes${data.verified ? ' · compilé' : ''}${data.modelUsed ? ` · ${data.modelUsed}` : ''}${usageTxt}`,
      });
      setPrompt('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Échec de génération IA.');
    } finally {
      setLoading(false);
      setLiveSubmitTokens(0);
    }
  };

  const handleReverseClick = async () => {
    if (!importedAssetInCode || loading || reversing || slicingLocal || fixingDiff) return;
    setReversing(true);
    setError(null);
    setFeedback(null);
    try {
      const info = await onReverseImportedAsset(importedAssetInCode);
      const fidelityTxt = info.fidelity ? ` · fidélité 3D ${info.fidelity.iouPct}%` : '';
      const usageTxt =
        info.totalUsage && info.totalUsage.totalTokens > 0
          ? ` · ${info.aiCallsCount ?? 1} appel${(info.aiCallsCount ?? 1) > 1 ? 's' : ''} IA (${info.totalUsage.totalTokens.toLocaleString('fr-FR')} tokens)`
          : '';
      const diffTxt =
        info.diffControl && !info.diffControl.hasDeviations
          ? ' · diffs booléens conformes (mission accomplie)'
          : '';
      setFeedback({
        title: info.diffControl?.hasDeviations
          ? `Étape 5 : écarts détectés sur ${info.projectName} — confirmation requise`
          : `Reconstruction BOSL2 créée : ${info.projectName}`,
        detail: `${info.lineCount} lignes · ${info.paramCount} paramètres · ${info.snapshotCount} vues${fidelityTxt}${diffTxt}${info.modelUsed ? ` · ${info.modelUsed}` : ''}${usageTxt} · original conservé`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Échec du reverse engineering IA.');
    } finally {
      setReversing(false);
    }
  };

  const handleConfirmDiffFixClick = async () => {
    if (!onConfirmDiffFix || fixingDiff) return;
    setError(null);
    try {
      const res = await onConfirmDiffFix();
      const usageTxt =
        res.totalUsage && res.totalUsage.totalTokens > 0
          ? ` · ${res.totalUsage.totalTokens.toLocaleString('fr-FR')} tokens`
          : '';
      setFeedback({
        title:
          res.regressedFromCm3 !== undefined
            ? 'Correction étape 6 ignorée (régression évitée)'
            : res.hasDeviations
              ? 'Correction étape 6 appliquée — écarts résiduels détectés'
              : 'Correction étape 6 appliquée — mission accomplie !',
        detail:
          res.regressedFromCm3 !== undefined
            ? `Écarts proposés (${((res.missingVolumeCm3 ?? 0) + (res.extraVolumeCm3 ?? 0)).toFixed(2)} cm³) supérieurs à ${res.regressedFromCm3} cm³ — script précédent conservé${usageTxt}`
            : res.hasDeviations
              ? `Manquant : ${res.missingVolumeCm3 ?? 0} cm³ · En trop : ${res.extraVolumeCm3 ?? 0} cm³${usageTxt}`
              : `Diffs booléens Avant−Après et Après−Avant conformes${usageTxt}`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Échec de la correction étape 6.');
    }
  };

  const handleKeepDiffAsIsClick = () => {
    onDismissDiffReview?.();
    setFeedback({
      title: 'Reconstruction conservée en l’état (Mission accomplie)',
      detail: 'Aucun appel IA supplémentaire effectué.',
    });
  };

  const handleSliceLocalClick = async () => {
    if (!importedAssetInCode || loading || reversing || slicingLocal) return;
    setSlicingLocal(true);
    setError(null);
    setFeedback(null);
    try {
      const info = await onSliceImportedAssetLocally(importedAssetInCode);
      setFeedback({
        title: `Nouveau fichier .scad créé : ${info.projectName}`,
        detail: `${info.tierCount} étages · ${info.paramCount} curseurs · ${info.lineCount} lignes · 0 crédit IA · original conservé`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Échec de la conversion locale par tranches Z.');
    } finally {
      setSlicingLocal(false);
    }
  };

  const handleCompareRefClick = async () => {
    if (!onCompareWithReference || !selectedRefKey || comparingDiff || fixingDiff || reversing || loading) {
      return;
    }
    setError(null);
    setFeedback(null);
    try {
      const res = await onCompareWithReference(selectedRefKey);
      setFeedback({
        title: res.hasDeviations
          ? `Étape 5 : écarts détectés vs ${res.referenceName} — confirmation requise`
          : `Contrôle diff conforme vs ${res.referenceName} (mission accomplie)`,
        detail: res.hasDeviations
          ? `Manquant : ${res.missingVolumeCm3} cm³ · En trop : ${res.extraVolumeCm3} cm³ · 0 crédit IA`
          : 'Rien ne dépasse entre Avant et Après · 0 crédit IA',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Échec du contrôle diff booléen 3D.');
    }
  };

  const handleCompareFileInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !onCompareWithUploadedFile || comparingDiff || fixingDiff || reversing || loading) {
      return;
    }
    setError(null);
    setFeedback(null);
    try {
      const res = await onCompareWithUploadedFile(file);
      const uploadedKey = `asset:${res.referenceName}`;
      setSelectedRefKey(uploadedKey);
      saveRememberedRef(fileName, uploadedKey);
      setFeedback({
        title: res.hasDeviations
          ? `Étape 5 : écarts détectés vs ${res.referenceName} — confirmation requise`
          : `Contrôle diff conforme vs ${res.referenceName} (mission accomplie)`,
        detail: res.hasDeviations
          ? `Manquant : ${res.missingVolumeCm3} cm³ · En trop : ${res.extraVolumeCm3} cm³ · 0 crédit IA`
          : 'Rien ne dépasse entre Avant et Après · 0 crédit IA',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Échec du chargement de la référence STL.');
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#11151B] px-4 py-2.5">
        <div className="flex items-center gap-1 rounded-md bg-[#0D1014] p-0.5 border border-slate-800">
          <button
            type="button"
            onClick={() => setMode('create')}
            className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              mode === 'create'
                ? 'bg-slate-800 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Nouvelle pièce
          </button>
          <button
            type="button"
            onClick={() => setMode('modify')}
            className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              mode === 'modify'
                ? 'bg-slate-800 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Modifier la pièce
          </button>
        </div>

        {canRevert && (
          <button
            type="button"
            onClick={() => {
              onRevert();
              setFeedback(null);
            }}
            className="flex items-center gap-1.5 rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-300 transition-colors hover:border-amber-500/40 hover:text-amber-300 whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>Annuler</span>
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-4">
        {/* Top-of-panel Error & Success Feedback (never hidden below fold) */}
        {error && (
          <div className="rounded-md border border-rose-500/50 bg-rose-950/35 p-3 text-xs text-rose-200">
            <div className="font-semibold text-rose-300">Erreur Assistant IA</div>
            <p className="mt-1 leading-relaxed">{error}</p>
          </div>
        )}

        {feedback && (
          <div className="rounded-md border border-emerald-500/40 bg-emerald-950/25 p-3 text-xs space-y-2">
            <div className="flex items-start gap-2 text-emerald-300 font-semibold">
              <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
              <div>
                <div>{feedback.title}</div>
                <div className="mt-0.5 font-normal text-emerald-200/85 font-mono text-[11px] tabular-nums">
                  {feedback.detail}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap gap-2 pt-0.5">
              <button
                type="button"
                onClick={() => onSwitchTab('params')}
                className="flex items-center gap-1.5 rounded border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/25"
              >
                <SlidersHorizontal className="h-3 w-3" />
                <span>Ajuster les paramètres</span>
              </button>
              <button
                type="button"
                onClick={() => onSwitchTab('editor')}
                className="flex items-center gap-1.5 rounded border border-slate-700 bg-[#171D26] px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:border-amber-500/40"
              >
                <Code2 className="h-3 w-3" />
                <span>Voir le code .scad</span>
              </button>
            </div>
          </div>
        )}

        {reverseProgress &&
          (reversing ||
            fixingDiff ||
            comparingDiff ||
            pendingDiffReview !== null ||
            feedback !== null ||
            error !== null) && (
            <ReverseProgressTracker
              progress={reverseProgress}
              elapsedSec={elapsedSec}
              isRunning={reversing || fixingDiff || comparingDiff}
            />
          )}

        {pendingDiffReview && onConfirmDiffFix && (
          <BooleanDiffConfirmCard
            review={pendingDiffReview}
            busy={fixingDiff}
            compact
            onConfirmFix={() => {
              void handleConfirmDiffFixClick();
            }}
            onKeepAsIs={handleKeepDiffAsIsClick}
          />
        )}

        {onCompareWithReference && (
          <div className="rounded-md border border-slate-800 bg-[#0D1014] p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-slate-200">
                Reprendre le contrôle diff 3D (étape 5)
              </span>
              <span className="rounded-sm border border-slate-700 bg-slate-800/80 px-1.5 py-0.5 font-mono text-[10px] text-slate-400 whitespace-nowrap shrink-0">
                0 crédit IA
              </span>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="diff-ref-select" className="block text-[11px] text-slate-400">
                Comparer <span className="font-mono text-slate-300">{fileName}</span> vs fichier de référence (« Avant ») :
              </label>
              <div className="flex items-center gap-1.5">
                <select
                  id="diff-ref-select"
                  value={selectedRefKey}
                  disabled={comparingDiff || fixingDiff || reversing || loading}
                  onChange={(e) => {
                    const nextKey = e.target.value;
                    setSelectedRefKey(nextKey);
                    saveRememberedRef(fileName, nextKey);
                  }}
                  className="min-w-0 flex-1 rounded border border-slate-700 bg-[#141920] px-2 py-1.5 font-mono text-[11px] text-slate-100 outline-none focus:border-amber-500 disabled:opacity-50"
                >
                  <option value="">
                    {meshAssets.length === 0 && otherModels.length === 0
                      ? 'Aucune référence — chargez un .stl'
                      : '— Choisir le fichier de référence —'}
                  </option>
                  {meshAssets.length > 0 && (
                    <optgroup label="Maillages STL importés">
                      {meshAssets.map((a) => (
                        <option key={`asset:${a.name}`} value={`asset:${a.name}`}>
                          {a.name} ({a.dimensions[0]}×{a.dimensions[1]}×{a.dimensions[2]} mm)
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {otherModels.length > 0 && (
                    <optgroup label="Projets OpenSCAD (.scad)">
                      {otherModels.map((m) => (
                        <option key={`project:${m.name}`} value={`project:${m.name}`}>
                          {m.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>

                {onCompareWithUploadedFile && (
                  <>
                    <button
                      type="button"
                      disabled={comparingDiff || fixingDiff || reversing || loading}
                      onClick={() => refFileInputRef.current?.click()}
                      title="Charger un fichier .stl ou .3mf local comme référence"
                      className="flex items-center gap-1 rounded border border-slate-700 bg-[#171D26] px-2 py-1.5 text-[11px] text-slate-300 transition-colors hover:border-amber-500/45 hover:text-amber-200 disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      <Upload className="h-3 w-3" />
                      <span>.stl</span>
                    </button>
                    <input
                      ref={refFileInputRef}
                      type="file"
                      accept=".stl,.3mf,model/stl,model/3mf"
                      onChange={(e) => {
                        void handleCompareFileInput(e);
                      }}
                      className="hidden"
                    />
                  </>
                )}
              </div>
            </div>

            <button
              type="button"
              disabled={!selectedRefKey || comparingDiff || fixingDiff || reversing || loading}
              onClick={() => {
                void handleCompareRefClick();
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded border border-cyan-500/45 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-200 transition-colors hover:bg-cyan-500/20 disabled:opacity-50"
            >
              <GitCompareArrows className="h-3.5 w-3.5" />
              <span>
                {comparingDiff
                  ? `Calcul diff booléen 3D… (${elapsedSec} s)`
                  : 'Contrôler diff 3D vs cette référence'}
              </span>
            </button>
          </div>
        )}

        {importedAssetInCode && (
          <div className="rounded-md border border-amber-500/35 bg-amber-950/20 p-3 space-y-2">
            <p className="text-[11px] leading-relaxed text-amber-200/90">
              Ce projet importe le maillage <code className="font-mono text-amber-300">{importedAssetInCode}</code>.
              Convertissez-le vers un nouveau fichier <code className="font-mono">.scad</code> autonome (l’original est conservé) pour ajuster directement l’épaisseur des murs et les hauteurs d’étages :
            </p>
            <button
              type="button"
              disabled={slicingLocal || reversing || loading}
              onClick={() => {
                void handleSliceLocalClick();
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:opacity-50"
            >
              <Layers className="h-3.5 w-3.5" />
              <span>
                {slicingLocal
                  ? 'Extraction des tranches Z en cours…'
                  : 'Convertir localement en .scad (Tranches Z · 0 crédit IA)'}
              </span>
            </button>
            <button
              type="button"
              disabled={reversing || slicingLocal || loading}
              onClick={() => {
                void handleReverseClick();
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded border border-amber-500/45 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-200 transition-colors hover:bg-amber-500/20 disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>
                {reversing
                  ? 'Conversion IA BOSL2 en cours…'
                  : 'Reconstruire avec Gemini (Reverse IA BOSL2)'}
              </span>
            </button>
            <p className="text-[11px] leading-snug text-amber-200/75">
              Flux : 2 étapes locales (0 crédit) + 1 passe Gemini (crédit IA) + contrôle OpenSCAD &amp; diff booléen 3D (0 crédit). Étape 6 IA uniquement sur confirmation.
            </p>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label htmlFor="ai-scad-prompt" className="block text-xs font-medium text-slate-300 mb-1.5">
              {mode === 'modify'
                ? 'Contrainte technique ou modification à appliquer'
                : 'Cahier des charges de la pièce à générer (BOSL2)'}
            </label>
            <textarea
              id="ai-scad-prompt"
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={
                mode === 'modify'
                  ? 'Ex : Augmente l’épaisseur des parois à 3 mm et ajoute un passage pour câble USB-C de 10 × 4 mm sur le côté.'
                  : 'Ex : Support mural paramétrique pour rail DIN 35 mm avec 2 vis M4 fraisées et gousset de renfort.'
              }
              className="w-full rounded-md border border-slate-700 bg-[#0D1014] p-2.5 text-xs leading-relaxed text-slate-100 outline-none placeholder:text-slate-600 focus:border-amber-500"
            />
          </div>

          <div className="flex flex-wrap gap-1.5">
            {QUICK_PROMPTS.map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => setPrompt(q)}
                className="rounded border border-slate-800 bg-[#171D26] px-2 py-1 text-left text-[11px] text-slate-300 transition-colors hover:border-amber-500/40 hover:text-amber-200"
              >
                {q}
              </button>
            ))}
          </div>

          <button
            type="submit"
            disabled={loading || reversing || slicingLocal || prompt.trim().length < 3}
            className="flex w-full items-center justify-center gap-2 rounded-md bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" />
            <span>
              {loading
                ? `Génération OpenSCAD & BOSL2… (${elapsedSec} s${liveSubmitTokens > 0 ? ` · ${liveSubmitTokens.toLocaleString('fr-FR')} tok.` : ''})`
                : 'Générer et compiler en 3D'}
            </span>
          </button>
          <p className="text-[11px] text-slate-500">
            1 appel Gemini (crédit IA) + compilation/réparation OpenSCAD locale (0 crédit si valide du premier coup).
          </p>
        </form>

        {(lastSummary || lastPrintNotes) && (
          <div className="space-y-3 border-t border-slate-800 pt-3 text-xs">
            {lastSummary && (
              <div>
                <h4 className="font-semibold text-slate-200">Choix mécaniques</h4>
                <p className="mt-1 leading-relaxed text-slate-300">{lastSummary}</p>
              </div>
            )}
            {lastPrintNotes && (
              <div>
                <h4 className="font-semibold text-slate-200">Recommandations d’impression</h4>
                <p className="mt-1 leading-relaxed text-slate-400">{lastPrintNotes}</p>
              </div>
            )}
          </div>
        )}

        <p className="border-t border-slate-800/70 pt-3 text-[11px] leading-relaxed text-slate-500">
          Les projets et maillages importés (<code className="font-mono text-slate-400">.stl/.3mf</code>) sont sauvegardés dans{' '}
          <code className="font-mono text-slate-400">IndexedDB</code> et compilés côté client avec OpenSCAD + BOSL2.
        </p>
      </div>
    </div>
  );
}
