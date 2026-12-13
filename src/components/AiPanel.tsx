import { useState } from 'react';
import { RotateCcw, Send } from 'lucide-react';

interface AiPanelProps {
  currentCode: string;
  fileName: string;
  onApplyCode: (nextCode: string, summary: string, printNotes: string) => void;
  canRevert: boolean;
  onRevert: () => void;
  lastSummary: string | null;
  lastPrintNotes: string | null;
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
}: AiPanelProps) {
  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState<'create' | 'modify'>('create');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = prompt.trim();
    if (trimmed.length < 3 || loading) return;

    setLoading(true);
    setError(null);

    try {
      const res = await fetch('/api/ai/generate-scad', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: trimmed,
          currentCode: mode === 'modify' ? currentCode : '',
          fileName,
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
      onApplyCode(data.scadCode, data.summary ?? '', data.printNotes ?? '');
      setPrompt('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Échec de génération IA.');
    } finally {
      setLoading(false);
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
            onClick={onRevert}
            className="flex items-center gap-1.5 rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-300 transition-colors hover:border-amber-500/40 hover:text-amber-300 whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>Annuler</span>
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-4">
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
            disabled={loading || prompt.trim().length < 3}
            className="flex w-full items-center justify-center gap-2 rounded-md bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" />
            <span>{loading ? 'Génération OpenSCAD & BOSL2…' : 'Générer et compiler en 3D'}</span>
          </button>
        </form>

        {error && (
          <div className="rounded-md border border-rose-500/40 bg-rose-950/30 p-3 text-xs text-rose-200">
            {error}
          </div>
        )}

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
          Vous pouvez également demander directement dans la conversation AI Studio de modifier le
          fichier <code className="font-mono text-slate-400">{fileName}</code> sur le disque, puis
          cliquer sur <strong className="text-slate-300">Recharger</strong> (ou activer{' '}
          <strong className="text-slate-300">Auto-sync</strong>).
        </p>
      </div>
    </div>
  );
}
