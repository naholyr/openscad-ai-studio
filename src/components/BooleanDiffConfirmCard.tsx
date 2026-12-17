import { AlertTriangle, CheckCircle2, Loader2, Sparkles } from 'lucide-react';
import type { PendingDiffReview } from '../types/cad';

interface BooleanDiffConfirmCardProps {
  review: PendingDiffReview;
  busy: boolean;
  compact?: boolean;
  onConfirmFix: () => void;
  onKeepAsIs: () => void;
}

export function BooleanDiffConfirmCard({
  review,
  busy,
  compact = false,
  onConfirmFix,
  onKeepAsIs,
}: BooleanDiffConfirmCardProps) {
  const { diffControl, previews, passNumber } = review;
  const methodLabel =
    diffControl.method === 'openscad_cgal' ? 'Diff booléen CGAL OpenSCAD' : 'Diff volumique 3D';

  return (
    <div className="rounded-md border border-amber-500/45 bg-[#0D1014] p-3.5 space-y-3 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-800 pb-2.5">
        <div className="flex items-start gap-2 min-w-0">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" />
          <div className="min-w-0">
            <div className="font-semibold text-slate-100">
              Étape 5 · Contrôle diff booléen 3D ({passNumber > 1 ? `contrôle #${passNumber}` : 'Avant / Après'})
            </div>
            <p className="mt-0.5 text-[11px] leading-snug text-slate-400">
              Des écarts subsistent entre la pièce originale et la reconstruction{' '}
              <span className="font-mono text-slate-300">{review.projectName}</span>. Confirmez pour
              lancer la correction IA ciblée (étape 6).
            </p>
          </div>
        </div>
        <span className="rounded-sm border border-slate-700 bg-slate-800/80 px-1.5 py-0.5 font-mono text-[10px] text-slate-300 whitespace-nowrap shrink-0">
          {methodLabel}
        </span>
      </div>

      {diffControl.regressedFromCm3 !== undefined && (
        <div className="rounded border border-rose-500/45 bg-rose-950/30 px-2.5 py-2 text-[11px] leading-snug text-rose-200">
          La dernière tentative IA augmentait les écarts (script précédent à{' '}
          <span className="font-mono font-semibold">{diffControl.regressedFromCm3} cm³</span>{' '}
          conservé). Vous pouvez relancer une passe ou ajuster manuellement dans{' '}
          <span className="font-semibold">Modifier la pièce</span>.
        </div>
      )}

      <div className={`grid grid-cols-1 ${compact ? '' : 'sm:grid-cols-2'} gap-3`}>
        {/* Diff 1: Avant - Après (Missing material) */}
        <div className="rounded border border-amber-500/35 bg-[#12171F] overflow-hidden flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-slate-800 px-2.5 py-1.5">
            <span className="rounded-sm border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-300 whitespace-nowrap shrink-0">
              Avant − Après
            </span>
            <span className="font-mono text-[11px] tabular-nums text-amber-200 whitespace-nowrap">
              -{diffControl.missingVolumeCm3} cm³ ({diffControl.missingPct}%)
            </span>
          </div>
          {previews.missingImageDataUrl ? (
            <img
              src={previews.missingImageDataUrl}
              alt="Diff booléen Avant moins Après (matière manquante)"
              className="w-full aspect-[960/440] object-contain bg-[#0B0F14]"
            />
          ) : (
            <div className="flex aspect-[960/440] items-center justify-center bg-[#0B0F14] text-[11px] text-slate-500">
              Aperçu indisponible
            </div>
          )}
          <div className="p-2.5 space-y-1 text-[11px]">
            <div className="font-medium text-amber-300">
              Matière manquante ({diffControl.missingZones.length} zone
              {diffControl.missingZones.length > 1 ? 's' : ''})
            </div>
            {diffControl.missingZones.length > 0 ? (
              <ul className="space-y-0.5 font-mono text-[10px] text-slate-400">
                {diffControl.missingZones.slice(0, 3).map((z) => (
                  <li key={z.id} className="truncate" title={z.label}>
                    • M{z.id} ({z.volumeCm3} cm³) : {z.dimensions[0]}×{z.dimensions[1]}×
                    {z.dimensions[2]} mm @ [{z.center[0]},{z.center[1]},{z.center[2]}]
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[10px] text-slate-500">Aucun volume manquant notable.</p>
            )}
          </div>
        </div>

        {/* Diff 2: Après - Avant (Extra material) */}
        <div className="rounded border border-cyan-500/35 bg-[#12171F] overflow-hidden flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-slate-800 px-2.5 py-1.5">
            <span className="rounded-sm border border-cyan-500/40 bg-cyan-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-cyan-300 whitespace-nowrap shrink-0">
              Après − Avant
            </span>
            <span className="font-mono text-[11px] tabular-nums text-cyan-200 whitespace-nowrap">
              +{diffControl.extraVolumeCm3} cm³ ({diffControl.extraPct}%)
            </span>
          </div>
          {previews.extraImageDataUrl ? (
            <img
              src={previews.extraImageDataUrl}
              alt="Diff booléen Après moins Avant (matière en trop)"
              className="w-full aspect-[960/440] object-contain bg-[#0B0F14]"
            />
          ) : (
            <div className="flex aspect-[960/440] items-center justify-center bg-[#0B0F14] text-[11px] text-slate-500">
              Aperçu indisponible
            </div>
          )}
          <div className="p-2.5 space-y-1 text-[11px]">
            <div className="font-medium text-cyan-300">
              Matière en trop ({diffControl.extraZones.length} zone
              {diffControl.extraZones.length > 1 ? 's' : ''})
            </div>
            {diffControl.extraZones.length > 0 ? (
              <ul className="space-y-0.5 font-mono text-[10px] text-slate-400">
                {diffControl.extraZones.slice(0, 3).map((z) => (
                  <li key={z.id} className="truncate" title={z.label}>
                    • E{z.id} ({z.volumeCm3} cm³) : {z.dimensions[0]}×{z.dimensions[1]}×
                    {z.dimensions[2]} mm @ [{z.center[0]},{z.center[1]},{z.center[2]}]
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[10px] text-slate-500">Aucun débordement notable.</p>
            )}
          </div>
        </div>
      </div>

      <div className="flex flex-col sm:flex-row gap-2 pt-1">
        <button
          type="button"
          disabled={busy}
          onClick={onConfirmFix}
          className="flex flex-1 items-center justify-center gap-1.5 rounded bg-amber-500 px-3 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:opacity-50"
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Sparkles className="h-3.5 w-3.5" />
          )}
          <span>
            {busy
              ? 'Correction IA en cours (étape 6)…'
              : 'Confirmer · Lancer étape 6 : Correction IA (1 appel Gemini)'}
          </span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={onKeepAsIs}
          className="flex items-center justify-center gap-1.5 rounded border border-slate-700 bg-[#171D26] px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-emerald-500/45 hover:text-emerald-200 disabled:opacity-50"
        >
          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          <span>Conserver en l’état</span>
        </button>
      </div>
    </div>
  );
}
