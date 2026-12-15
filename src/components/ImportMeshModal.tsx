import { useMemo, useState } from 'react';
import { Box, Layers, Sparkles, Wrench, X } from 'lucide-react';
import type { ParsedMeshPart } from '../utils/meshImport';

interface ImportMeshModalProps {
  fileName: string;
  parts: ParsedMeshPart[];
  busyMode: 'remix' | 'reverse' | null;
  error: string | null;
  onCancel: () => void;
  onImportRemix: (opts: {
    selectedIndex: number; // -1 means merge all parts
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
  onCancel,
  onImportRemix,
  onImportReverseAi,
}: ImportMeshModalProps) {
  const [selectedIndex, setSelectedIndex] = useState<number>(parts.length > 1 ? 0 : 0);
  const [centerAndGround, setCenterAndGround] = useState(true);
  const [hint, setHint] = useState('');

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
      <div className="w-full max-w-lg rounded-lg border border-slate-700/90 bg-[#141920] text-slate-100 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2 min-w-0">
            <Box className="h-4 w-4 text-amber-400 shrink-0" />
            <h2 id="import-mesh-title" className="truncate text-sm font-semibold text-white">
              Importer {fileName}
            </h2>
          </div>
          <button
            type="button"
            disabled={busyMode !== null}
            onClick={onCancel}
            aria-label="Fermer"
            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4 text-xs">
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
                disabled={busyMode !== null}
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

          {isHeavyMesh && (
            <p className="rounded border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] leading-relaxed text-amber-200">
              Maillage dense : le reverse engineering IA produira un script BOSL2 beaucoup plus léger
              et rapide à compiler que les opérations booléennes directes sur le STL.
            </p>
          )}

          <label className="flex items-center gap-2 text-slate-300 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={centerAndGround}
              disabled={busyMode !== null}
              onChange={(e) => setCenterAndGround(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-600 accent-amber-500"
            />
            <span>Centrer en X/Y et poser la base à Z = 0 mm</span>
          </label>

          <div className="space-y-1.5">
            <label htmlFor="reverse-hint" className="block font-medium text-slate-300">
              Précisions pour le reverse engineering IA (optionnel)
            </label>
            <textarea
              id="reverse-hint"
              rows={2}
              value={hint}
              disabled={busyMode !== null}
              onChange={(e) => setHint(e.target.value)}
              placeholder="Ex : Boîtier à 3 compartiments avec glissières latérales ; exposer l'épaisseur des murs et la hauteur des cloisons."
              className="w-full rounded-md border border-slate-700 bg-[#0D1014] p-2.5 text-xs text-slate-100 outline-none placeholder:text-slate-600 focus:border-amber-500"
            />
          </div>

          {error && (
            <div className="rounded border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}

          {/* Dual Import Actions */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
            <button
              type="button"
              disabled={busyMode !== null}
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
                Garde la géométrie exacte et permet coupes, perçages et ajouts BOSL2.
              </span>
            </button>

            <button
              type="button"
              disabled={busyMode !== null}
              onClick={() => onImportReverseAi({ selectedIndex, centerAndGround, hint })}
              className="flex flex-col items-start gap-1 rounded-md bg-amber-500 px-3.5 py-2.5 text-left text-slate-950 transition-colors hover:bg-amber-400 disabled:opacity-50"
            >
              <span className="flex items-center gap-1.5 font-semibold">
                <Sparkles className="h-3.5 w-3.5" />
                <span>
                  {busyMode === 'reverse'
                    ? 'Analyse & reconstruction…'
                    : 'Reverse IA en BOSL2'}
                </span>
              </span>
              <span className="text-[11px] leading-snug text-slate-900/85">
                Analyse cotes + 4 vues et génère un script OpenSCAD 100 % paramétrique.
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
