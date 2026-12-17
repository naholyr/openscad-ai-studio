import { CheckCircle2, Cpu, Loader2, Sparkles, XCircle } from 'lucide-react';
import type { ReverseProgressState } from '../types/cad';

interface ReverseProgressTrackerProps {
  progress: ReverseProgressState;
  elapsedSec: number;
  isRunning: boolean;
}

function formatMs(ms?: number): string {
  if (ms === undefined) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export function ReverseProgressTracker({
  progress,
  elapsedSec,
  isRunning,
}: ReverseProgressTrackerProps) {
  const { steps, aiCallsCount, totalUsage, estimatedInputTokens } = progress;
  const hasRunningAi = steps.some((s) => s.owner === 'ai' && s.status === 'running');

  return (
    <div className="rounded-md border border-slate-800 bg-[#0D1014] p-3 space-y-2.5 text-xs">
      <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
        <span className="font-semibold text-slate-200">
          {isRunning ? 'Progression de la conversion' : 'Bilan de la conversion'}
        </span>
        <span className="font-mono text-[11px] tabular-nums text-amber-300">
          {elapsedSec} s · {aiCallsCount} appel{aiCallsCount > 1 ? 's' : ''} IA
          {hasRunningAi ? ' (en cours)' : ''}
        </span>
      </div>

      <ol className="space-y-2">
        {steps.map((step) => {
          const isAi = step.owner === 'ai';
          const liveOrDoneTokens = step.usage?.totalTokens ?? 0;
          return (
            <li key={step.id} className="flex items-start gap-2">
              <span className="mt-0.5 shrink-0">
                {step.status === 'running' && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400" />
                )}
                {step.status === 'done' && (
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                )}
                {step.status === 'error' && (
                  <XCircle className="h-3.5 w-3.5 text-rose-400" />
                )}
                {step.status === 'pending' && (
                  <span className="inline-block h-3.5 w-3.5 rounded-sm border border-slate-700" />
                )}
              </span>

              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide shrink-0 ${
                        isAi
                          ? 'border border-amber-500/40 bg-amber-500/10 text-amber-300'
                          : 'border border-slate-700 bg-slate-800/70 text-slate-300'
                      }`}
                    >
                      {isAi ? (
                        <Sparkles className="h-2.5 w-2.5" />
                      ) : (
                        <Cpu className="h-2.5 w-2.5" />
                      )}
                      <span>{isAi ? 'IA · crédit' : 'Local · 0 crédit'}</span>
                    </span>
                    <span className="font-medium text-slate-200 truncate">{step.label}</span>
                  </div>

                  <div className="flex items-center gap-2 shrink-0 font-mono text-[11px] tabular-nums">
                    {isAi && liveOrDoneTokens > 0 && (
                      <span className="text-amber-300">
                        {liveOrDoneTokens.toLocaleString('fr-FR')} tok.
                      </span>
                    )}
                    {step.elapsedMs !== undefined && (
                      <span className="text-slate-400">{formatMs(step.elapsedMs)}</span>
                    )}
                  </div>
                </div>

                {step.detail && (
                  <p className="font-mono text-[11px] leading-snug text-slate-400 break-words">
                    {step.detail}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      <div className="border-t border-slate-800/80 pt-2 font-mono text-[11px] tabular-nums text-slate-300 space-y-0.5">
        {totalUsage.totalTokens > 0 ? (
          <>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400">
                Crédits / tokens IA consommés{hasRunningAi ? ' (en direct)' : ''} :
              </span>
              <span className="font-semibold text-amber-300">
                {totalUsage.totalTokens.toLocaleString('fr-FR')} tokens
              </span>
            </div>
            <div className="text-[10px] text-slate-500">
              Entrée {totalUsage.promptTokens.toLocaleString('fr-FR')} · Raisonnement{' '}
              {totalUsage.thoughtsTokens.toLocaleString('fr-FR')} · Sortie{' '}
              {totalUsage.outputTokens.toLocaleString('fr-FR')}
            </div>
          </>
        ) : (
          <div className="text-[10px] text-slate-400">
            {estimatedInputTokens
              ? `Estimation entrée : ~${estimatedInputTokens.toLocaleString('fr-FR')} tokens / appel Gemini · suivi en direct dès réception…`
              : 'Étapes locales sans coût · 1 à 3 appels Gemini selon fidélité 3D'}
          </div>
        )}
      </div>
    </div>
  );
}
