import { useEffect, useMemo, useState } from 'react';
import { Box, CheckCircle2, Layers, Sparkles, Wrench, X } from 'lucide-react';
import type { PendingDiffReview, ReverseProgressState } from '../types/cad';
import type { ParsedMeshPart } from '../utils/meshImport';
import { BooleanDiffConfirmCard } from './BooleanDiffConfirmCard';
import { ReverseProgressTracker } from './ReverseProgressTracker';

interface ImportMeshModalProps {
  fileName: string;
  parts: ParsedMeshPart[];
  busyMode: 'remix' | 'reverse' | 'slice' | null;
  error: string | null;
  reverseProgress?: ReverseProgressState | null;
  pendingDiffReview?: PendingDiffReview | null;
  fixingDiff?: boolean;
  diffResolvedNotice?: string | null;
  onCancel: () => void;
  onConfirmDiffFix?: () => void;
  onKeepDiffAsIs?: () => void;
  onImportRemix: (opts: {
    selectedIndex: number; // -1 means merge all parts
    centerAndGround: boolean;
  }) => void;
  onImportSliceLocal: (opts: {
    selectedIndex: number;
    centerAndGround: boolean;
  }) => void;
  onImportReverseAi: (opts: {
    selectedIndex: number;
    centerAndGround: boolean;
    hint: string;
  }) => void;
}

export function ImportMeshModal({
  fileName,
  parts,
  busyMode,
  error,
  reverseProgress,
  pendingDiffReview,
  fixingDiff = false,
  diffResolvedNotice,
  onCancel,
  onConfirmDiffFix,
  onKeepDiffAsIs,
  onImportRemix,
  onImportSliceLocal,
  onImportReverseAi,
}: ImportMeshModalProps) {
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [centerAndGround, setCenterAndGround] = useState(true);
  const [hint, setHint] = useState('');
  const [elapsedSec, setElapsedSec] = useState(0);

  const isBusy = busyMode !== null || fixingDiff;

  useEffect(() => {
    if (busyMode !== 'reverse' && !fixingDiff) return;
    const baseStartedAt = reverseProgress?.startedAt ?? Date.now();
    setElapsedSec(Math.max(0, Math.floor((Date.now() - baseStartedAt) / 1000)));
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - baseStartedAt) / 1000)));
    }, 350);
    return () => window.clearInterval(timer);
  }, [busyMode, fixingDiff, reverseProgress?.startedAt]);

  const summary = useMemo(() => {
    if (selectedIndex === -1 && parts.length > 1) {
      let minX = Infinity,
        minY = Infinity,
        minZ = Infinity;
      let maxX = -Infinity,
        maxY = -Infinity,
        maxZ = -Infinity;
      let tris = 0;
      for (const p of parts) {
        tris += p.triangleCount;
        minX = Math.min(minX, p.boundsMin[0]);
        minY = Math.min(minY, p.boundsMin[1]);
        minZ = Math.min(minZ, p.boundsMin[2]);
        maxX = Math.max(maxX, p.boundsMax[0]);
        maxY = Math.max(maxY, p.boundsMax[1]);
        maxZ = Math.max(maxZ, p.boundsMax[2]);
      }
      return {
        label: `Assemblage complet (${parts.length} objets)`,
        triangles: tris,
        dims: [maxX - minX, maxY - minY, maxZ - minZ] as [number, number, number],
      };
    }
    const p = parts[Math.max(0, Math.min(selectedIndex, parts.length - 1))];
    return {
      label: p.name,
      triangles: p.triangleCount,
      dims: p.dimensions,
    };
  }, [parts, selectedIndex]);

  const isHeavyMesh = summary.triangles > 25000;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-mesh-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
    >
      <div
        className={`flex max-h-[90vh] w-full flex-col rounded-lg border border-slate-700/90 bg-[#141920] text-slate-100 shadow-2xl ${
          pendingDiffReview ? 'max-w-2xl' : 'max-w-xl'
        }`}
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Box className="h-4 w-4 text-amber-400 shrink-0" />
            <h2 id="import-mesh-title" className="truncate text-sm font-semibold text-white">
              Importer {fileName}
            </h2>
          </div>
          <button
            type="button"
            disabled={isBusy}
            onClick={onCancel}
            aria-label="Fermer"
            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto px-5 py-4 text-xs">
          {/* Part selector for multi-object 3MF */}
          {parts.length > 1 && (
            <div className="space-y-1.5">
              <label htmlFor="mesh-part-select" className="flex items-center gap-1.5 font-medium text-slate-300">
                <Layers className="h-3.5 w-3.5 text-amber-400" />
                <span>Pièce à extraire ({parts.length} objets détectés dans le .3mf)</span>
              </label>
              <select
                id="mesh-part-select"
                value={selectedIndex}
                disabled={isBusy}
                onChange={(e) => setSelectedIndex(Number(e.target.value))}
                className="w-full rounded-md border border-slate-700 bg-[#0D1014] px-3 py-2 text-xs text-slate-100 outline-none focus:border-amber-500"
              >
                {parts.map((p, idx) => (
                  <option key={p.id} value={idx}>
                    {p.name} ({p.dimensions[0].toFixed(1)} × {p.dimensions[1].toFixed(1)} ×{' '}
                    {p.dimensions[2].toFixed(1)} mm · {p.triangleCount.toLocaleString('fr-FR')} tri.)
                  </option>
                ))}
                <option value={-1}>Tout importer (assemblage complet)</option>
              </select>
            </div>
          )}

          {/* Extracted mesh diagnostics */}
          <div className="grid grid-cols-2 gap-3 rounded-md border border-slate-800 bg-[#0D1014] px-3.5 py-2.5">
            <div>
              <div className="text-[11px] text-slate-500">Encombrement (X × Y × Z)</div>
              <div className="mt-0.5 font-mono tabular-nums text-slate-100">
                {summary.dims[0].toFixed(1)} × {summary.dims[1].toFixed(1)} ×{' '}
                {summary.dims[2].toFixed(1)} mm
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-500">Complexité maillage</div>
              <div
                className={`mt-0.5 font-mono tabular-nums ${
                  isHeavyMesh ? 'text-amber-400' : 'text-slate-100'
                }`}
              >
                {summary.triangles.toLocaleString('fr-FR')} triangles
              </div>
            </div>
          </div>

          {isHeavyMesh && !pendingDiffReview && !diffResolvedNotice && (
            <p className="rounded border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] leading-relaxed text-amber-200">
              Maillage dense : la conversion par tranches Z (locale, sans IA) ou le reverse IA produiront un script .scad beaucoup plus léger que l’import STL brut.
            </p>
          )}

          {!pendingDiffReview && !diffResolvedNotice && (
            <>
              <label className="flex items-center gap-2 text-slate-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={centerAndGround}
                  disabled={isBusy}
                  onChange={(e) => setCenterAndGround(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-600 accent-amber-500"
                />
                <span>Centrer en X/Y et poser la base à Z = 0 mm</span>
              </label>

              {/* Local zero-quota actions + AI reverse engineering */}
              <div className="space-y-2.5 pt-1">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onImportSliceLocal({ selectedIndex, centerAndGround })}
                    className="flex flex-col items-start gap-1 rounded-md bg-amber-500 px-3.5 py-2.5 text-left text-slate-950 transition-colors hover:bg-amber-400 disabled:opacity-50"
                  >
                    <span className="flex items-center gap-1.5 font-semibold">
                      <Layers className="h-3.5 w-3.5" />
                      <span>
                        {busyMode === 'slice' ? 'Extraction tranches Z…' : 'Convertir en .scad (Tranches Z)'}
                      </span>
                    </span>
                    <span className="text-[11px] leading-snug text-slate-900/85">
                      100 % local et instantané (0 crédit IA). Expose épaisseur des murs et hauteurs par étage.
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onImportRemix({ selectedIndex, centerAndGround })}
                    className="flex flex-col items-start gap-1 rounded-md border border-slate-700 bg-[#171D26] px-3.5 py-2.5 text-left transition-colors hover:border-amber-500/50 disabled:opacity-50"
                  >
                    <span className="flex items-center gap-1.5 font-semibold text-slate-100">
                      <Wrench className="h-3.5 w-3.5 text-amber-400" />
                      <span>
                        {busyMode === 'remix' ? 'Importation…' : 'Remix booléen (import)'}
                      </span>
                    </span>
                    <span className="text-[11px] leading-snug text-slate-400">
                      100 % local (0 crédit IA). Garde le maillage exact et permet coupes, perçages et ajouts BOSL2.
                    </span>
                  </button>
                </div>

                <div className="rounded-md border border-slate-800 bg-[#0D1014] p-3 space-y-2">
                  <label htmlFor="reverse-hint" className="block font-medium text-slate-300">
                    Reverse engineering IA en BOSL2 (optionnel)
                  </label>
                  <textarea
                    id="reverse-hint"
                    rows={2}
                    value={hint}
                    disabled={isBusy}
                    onChange={(e) => setHint(e.target.value)}
                    placeholder="Précisions pour Gemini (ex : Boîtier à 3 compartiments avec glissières latérales ; exposer l'épaisseur des murs)."
                    className="w-full rounded-md border border-slate-700 bg-[#141920] p-2 text-xs text-slate-100 outline-none placeholder:text-slate-600 focus:border-amber-500"
                  />
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onImportReverseAi({ selectedIndex, centerAndGround, hint })}
                    className="flex w-full items-center justify-center gap-1.5 rounded border border-amber-500/45 bg-amber-500/15 px-3 py-2 text-xs font-medium text-amber-200 transition-colors hover:bg-amber-500/25 disabled:opacity-50"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>
                      {busyMode === 'reverse'
                        ? 'Conversion IA BOSL2 en cours…'
                        : 'Reconstruire avec Gemini (Reverse IA BOSL2)'}
                    </span>
                  </button>
                  <p className="text-[11px] leading-snug text-slate-400">
                    Flux : 2 étapes locales (<span className="text-slate-300">0 crédit</span>) + 1 passe Gemini (<span className="text-amber-300">crédit IA</span>) + contrôle OpenSCAD & diff booléen 3D (<span className="text-slate-300">0 crédit</span>). Correction IA étape 6 uniquement sur confirmation.
                  </p>
                </div>
              </div>
            </>
          )}

          {reverseProgress &&
            (busyMode === 'reverse' ||
              fixingDiff ||
              pendingDiffReview !== null ||
              diffResolvedNotice !== null ||
              error !== null) && (
              <ReverseProgressTracker
                progress={reverseProgress}
                elapsedSec={elapsedSec}
                isRunning={busyMode === 'reverse' || fixingDiff}
              />
            )}

          {pendingDiffReview && onConfirmDiffFix && onKeepDiffAsIs && (
            <BooleanDiffConfirmCard
              review={pendingDiffReview}
              busy={fixingDiff}
              onConfirmFix={onConfirmDiffFix}
              onKeepAsIs={onKeepDiffAsIs}
            />
          )}

          {diffResolvedNotice && !pendingDiffReview && onKeepDiffAsIs && (
            <div className="rounded-md border border-emerald-500/45 bg-emerald-950/30 p-3.5 space-y-2.5 text-xs">
              <div className="flex items-start gap-2 text-emerald-300 font-semibold">
                <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{diffResolvedNotice}</span>
              </div>
              <button
                type="button"
                onClick={onKeepDiffAsIs}
                className="flex w-full items-center justify-center gap-1.5 rounded bg-emerald-500 px-3 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-emerald-400"
              >
                <span>Ouvrir la pièce dans les paramètres</span>
              </button>
            </div>
          )}

          {error && (
            <div className="rounded border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
