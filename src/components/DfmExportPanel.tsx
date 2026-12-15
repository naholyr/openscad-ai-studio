import { AlertTriangle, CheckCircle2, Download, Printer } from 'lucide-react';
import type { MeshMetrics, PrinterProfile } from '../types/cad';

interface DfmExportPanelProps {
  metrics: MeshMetrics | null;
  printer: PrinterProfile;
  printers: PrinterProfile[];
  onSelectPrinter: (printer: PrinterProfile) => void;
  onExportStl: () => void;
  onExport3mf: () => void;
  onExportScad: () => void;
  exporting3mf: boolean;
  hasGeometry: boolean;
}

export function DfmExportPanel({
  metrics,
  printer,
  printers,
  onSelectPrinter,
  onExportStl,
  onExport3mf,
  onExportScad,
  exporting3mf,
  hasGeometry,
}: DfmExportPanelProps) {
  const fitsBed = metrics
    ? metrics.dimensions[0] <= printer.bedX &&
      metrics.dimensions[1] <= printer.bedY &&
      metrics.dimensions[2] <= printer.maxZ
    : true;

  // PLA density ~ 1.24 g/cm3, typical 25% infill + perimeters factor ~ 0.45 effective solid ratio
  const solidGramsPla = metrics ? metrics.volumeCm3 * 1.24 : 0;
  const typicalPrintGrams = solidGramsPla * 0.45;

  return (
    <div className="flex h-full flex-col overflow-y-auto px-4 py-3 space-y-5">
      {/* Printer Bed Selection */}
      <section className="space-y-2 border-b border-slate-800/80 pb-4">
        <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
          <Printer className="h-3.5 w-3.5 text-amber-400" />
          <span>Volume d’impression cible</span>
        </div>
        <select
          value={printer.id}
          onChange={(e) => {
            const found = printers.find((p) => p.id === e.target.value);
            if (found) onSelectPrinter(found);
          }}
          aria-label="Profil imprimante 3D"
          className="w-full rounded-md border border-slate-700 bg-[#0D1014] px-3 py-2 text-xs text-slate-200 outline-none focus:border-amber-500"
        >
          {printers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.bedX} × {p.bedY} × {p.maxZ} mm)
            </option>
          ))}
        </select>
      </section>

      {/* DFM Geometry Diagnostics */}
      <section className="space-y-2.5 border-b border-slate-800/80 pb-4">
        <h3 className="text-xs font-semibold text-slate-200">Contrôles techniques &amp; géométrie</h3>

        {!metrics || metrics.triangleCount === 0 ? (
          <p className="text-xs text-slate-500">Compilez un modèle pour afficher les mesures.</p>
        ) : (
          <div className="divide-y divide-slate-800/60 text-xs">
            <div className="flex items-center justify-between py-2">
              <span className="text-slate-400">Encombrement (X × Y × Z)</span>
              <span className="font-mono tabular-nums text-slate-100">
                {metrics.dimensions[0].toFixed(2)} × {metrics.dimensions[1].toFixed(2)} ×{' '}
                {metrics.dimensions[2].toFixed(2)} mm
              </span>
            </div>

            <div className="flex items-center justify-between py-2">
              <span className="text-slate-400">Compatibilité plateau</span>
              <span
                className={`flex items-center gap-1.5 font-medium ${
                  fitsBed ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {fitsBed ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>Conforme ({printer.bedX}×{printer.bedY}×{printer.maxZ})</span>
                  </>
                ) : (
                  <>
                    <AlertTriangle className="h-3.5 w-3.5" />
                    <span>Dépasse le volume</span>
                  </>
                )}
              </span>
            </div>

            <div className="flex items-center justify-between py-2">
              <span className="text-slate-400">Intégrité maillage</span>
              <span
                className={`flex items-center gap-1.5 font-medium ${
                  metrics.isWatertight ? 'text-emerald-400' : 'text-amber-400'
                }`}
              >
                {metrics.isWatertight ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>Fermé (manifold)</span>
                  </>
                ) : (
                  <>
                    <AlertTriangle className="h-3.5 w-3.5" />
                    <span>{metrics.openEdges} arêtes ouvertes</span>
                  </>
                )}
              </span>
            </div>

            <div className="flex items-center justify-between py-2">
              <span className="text-slate-400">Assise plateau (Z min)</span>
              <span
                className={`flex items-center gap-1.5 font-mono tabular-nums ${
                  metrics.zGrounded ? 'text-emerald-400' : 'text-amber-400'
                }`}
              >
                {metrics.zGrounded ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>Posé à Z = {metrics.minZ.toFixed(2)} mm</span>
                  </>
                ) : (
                  <>
                    <AlertTriangle className="h-3.5 w-3.5" />
                    <span>Décalé ({metrics.minZ.toFixed(2)} mm)</span>
                  </>
                )}
              </span>
            </div>

            <div className="flex items-center justify-between py-2">
              <span className="text-slate-400">Surplombs (&gt; 45°)</span>
              <span
                className={`flex items-center gap-1.5 font-mono tabular-nums ${
                  metrics.overhangArea60Cm2 > 0.01
                    ? 'text-rose-400'
                    : metrics.overhangArea45Cm2 > 0.01
                      ? 'text-amber-400'
                      : 'text-emerald-400'
                }`}
              >
                {metrics.overhangArea45Cm2 + metrics.overhangArea60Cm2 <= 0.01 ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>Aucun surplomb critique</span>
                  </>
                ) : (
                  <>
                    <AlertTriangle className="h-3.5 w-3.5" />
                    <span>
                      {(metrics.overhangArea45Cm2 + metrics.overhangArea60Cm2).toFixed(2)} cm² (
                      {metrics.overhangRatioPct.toFixed(1)}%)
                    </span>
                  </>
                )}
              </span>
            </div>

            <div className="flex items-center justify-between py-2">
              <span className="text-slate-400">Volume plein / Surface</span>
              <span className="font-mono tabular-nums text-slate-200">
                {metrics.volumeCm3.toFixed(2)} cm³ · {metrics.surfaceAreaCm2.toFixed(1)} cm²
              </span>
            </div>

            <div className="flex items-center justify-between py-2">
              <span className="text-slate-400">Estimation PLA (100% / ~25% infill)</span>
              <span className="font-mono tabular-nums text-slate-200">
                {solidGramsPla.toFixed(1)} g / ~{typicalPrintGrams.toFixed(1)} g
              </span>
            </div>
          </div>
        )}
      </section>

      {/* Export Actions */}
      <section className="space-y-2.5">
        <h3 className="text-xs font-semibold text-slate-200">Exports fabrication &amp; source</h3>
        <div className="grid grid-cols-1 gap-2">
          <button
            type="button"
            disabled={!hasGeometry || exporting3mf}
            onClick={onExport3mf}
            className="flex items-center justify-between rounded-md bg-amber-500 px-3.5 py-2.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span>{exporting3mf ? 'Génération .3mf…' : 'Exporter en .3mf (recommandé trancheur)'}</span>
            <Download className="h-4 w-4" />
          </button>

          <button
            type="button"
            disabled={!hasGeometry}
            onClick={onExportStl}
            className="flex items-center justify-between rounded-md border border-slate-700 bg-[#171D26] px-3.5 py-2 text-xs font-medium text-slate-100 transition-colors hover:border-amber-500/50 hover:text-amber-300 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span>Exporter en .stl binaire (mm, Z-up)</span>
            <Download className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={onExportScad}
            className="flex items-center justify-between rounded-md border border-slate-700 bg-[#171D26] px-3.5 py-2 text-xs font-medium text-slate-100 transition-colors hover:border-amber-500/50 hover:text-amber-300"
          >
            <span>Exporter la source paramétrique .scad</span>
            <Download className="h-4 w-4" />
          </button>
        </div>
      </section>
    </div>
  );
}
