import { useState } from 'react';
import {
  CheckCircle2,
  Code2,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import type { WorkspaceTab } from '../types/cad';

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
    lineCount: number;
    paramCount: number;
    snapshotCount: number;
  }>;
  getReferencedAssetsPayload: (
    scadCode: string,
  ) => Promise<Array<{ name: string; stlBase64: string }>>;
  onSwitchTab: (tab: WorkspaceTab) => void;
}

const QUICK_PROMPTS = [
  'Ajoute des chanfreins de 1 mm sur les arêtes exposées et des congés de renfort.',
  'Ajoute 4 perçages de fixation M3 traversants (diamètre 3,4 mm) aux coins.',
  'Ajoute des ouvertures d’aération ou d’allègement sans affaiblir les parois.',
  'Vérifie le jeu d’assemblage à 0,30 mm et pose bien toutes les pièces à Z = 0.',
];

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
  getReferencedAssetsPayload,
  onSwitchTab,
}: AiPanelProps) {
  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState<'create' | 'modify'>('create');
  const [loading, setLoading] = useState(false);
  const [reversing, setReversing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    title: string;
    detail: string;
  } | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = prompt.trim();
    if (trimmed.length < 3 || loading || reversing) return;

    setLoading(true);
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
        }),
      });
      const data = (await res.json()) as {
        scadCode?: string;
        summary?: string;
        printNotes?: string;
        verified?: boolean;
        repairAttempts?: number;
        error?: string;
      };
      if (!res.ok || !data.scadCode) {
        throw new Error(data.error ?? `Erreur HTTP ${res.status}`);
      }
      onApplyCode(data.scadCode, data.summary ?? '', data.printNotes ?? '');
      const lineCount = data.scadCode.split(/\r?\n/).length;
      setFeedback({
        title: 'Script OpenSCAD généré et appliqué',
        detail: `${lineCount} lignes${data.verified ? ' · compilation OpenSCAD vérifiée' : ''}.`,
      });
      setPrompt('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Échec de génération IA.');
    } finally {
      setLoading(false);
    }
  };

  const handleReverseClick = async () => {
    if (!importedAssetInCode || loading || reversing) return;
    setReversing(true);
    setError(null);
    setFeedback(null);
    try {
      const info = await onReverseImportedAsset(importedAssetInCode);
      setFeedback({
        title: 'Reconstruction BOSL2 paramétrique réussie',
        detail: `${info.lineCount} lignes · ${info.paramCount} paramètres exposés · ${info.snapshotCount} vues analysées.`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Échec du reverse engineering IA.');
    } finally {
      setReversing(false);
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

        {importedAssetInCode && (
          <div className="rounded-md border border-amber-500/35 bg-amber-950/20 p-3 space-y-2">
            <p className="text-[11px] leading-relaxed text-amber-200/90">
              Ce projet importe le maillage <code className="font-mono text-amber-300">{importedAssetInCode}</code>.
              Vous pouvez demander à l’IA de le reconstruire en pur code BOSL2 paramétrique (sans <code className="font-mono">import()</code>).
            </p>
            <button
              type="button"
              disabled={reversing || loading}
              onClick={() => {
                void handleReverseClick();
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded border border-amber-500/50 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-200 transition-colors hover:bg-amber-500/25 disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>
                {reversing
                  ? 'Capture 4 vues & reconstruction BOSL2…'
                  : 'Convertir en BOSL2 paramétrique (Reverse IA)'}
              </span>
            </button>
            {reversing && (
              <p className="text-[11px] text-amber-300/80">
                Analyse des plans Z/X/Y, génération du code BOSL2 et vérification de compilation en cours (15 à 35 s)…
              </p>
            )}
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
            disabled={loading || reversing || prompt.trim().length < 3}
            className="flex w-full items-center justify-center gap-2 rounded-md bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" />
            <span>{loading ? 'Génération OpenSCAD & BOSL2…' : 'Générer et compiler en 3D'}</span>
          </button>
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
