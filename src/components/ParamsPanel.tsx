import { Download, SlidersHorizontal } from 'lucide-react';
import type { ScadParam } from '../types/cad';

interface ParamsPanelProps {
  params: ScadParam[];
  onParamChange: (name: string, value: number | boolean | string) => void;
  onExportScad: () => void;
}

export function ParamsPanel({ params, onParamChange, onExportScad }: ParamsPanelProps) {
  // Group params preserving order
  const groups = new Map<string, ScadParam[]>();
  for (const p of params) {
    const arr = groups.get(p.group) ?? [];
    arr.push(p);
    groups.set(p.group, arr);
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex items-center justify-between border-b border-slate-800/90 bg-[#11151B] px-4 py-2.5">
        <div className="flex items-center gap-2 text-xs text-slate-300">
          <SlidersHorizontal className="h-3.5 w-3.5 text-amber-400" />
          <span className="font-medium">Variables Customizer</span>
          <span className="text-slate-600">·</span>
          <span className="font-mono tabular-nums text-slate-400">{params.length} paramètres</span>
        </div>
        <button
          type="button"
          onClick={onExportScad}
          className="flex items-center gap-1.5 rounded border border-slate-700 bg-[#171D26] px-2.5 py-1 text-xs font-medium text-slate-200 transition-colors hover:border-amber-500/50 hover:text-amber-300 whitespace-nowrap shrink-0"
        >
          <Download className="h-3.5 w-3.5" />
          <span>Exporter .scad</span>
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-5">
        {params.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-400 leading-relaxed">
            Aucun paramètre détecté en tête du script.
            <br />
            Déclarez vos cotes sous la forme{' '}
            <code className="font-mono text-amber-300">largeur = 40; // [10:1:120]</code>.
          </div>
        ) : (
          Array.from(groups.entries()).map(([groupName, items]) => (
            <section key={groupName} className="space-y-3 border-b border-slate-800/70 pb-4 last:border-b-0">
              <h3 className="text-xs font-semibold text-slate-300">{groupName}</h3>
              <div className="space-y-3">
                {items.map((param) => {
                  if (param.type === 'boolean') {
                    return (
                      <label
                        key={param.name}
                        className="flex items-center justify-between gap-3 py-1 cursor-pointer"
                      >
                        <span className="font-mono text-xs text-slate-200">{param.name}</span>
                        <input
                          type="checkbox"
                          checked={Boolean(param.value)}
                          onChange={(e) => onParamChange(param.name, e.target.checked)}
                          className="h-4 w-4 rounded border-slate-700 bg-[#0D1014] accent-amber-500 cursor-pointer"
                        />
                      </label>
                    );
                  }

                  if (param.type === 'select' && param.options) {
                    return (
                      <div key={param.name} className="flex items-center justify-between gap-3">
                        <label
                          htmlFor={`param-${param.name}`}
                          className="font-mono text-xs text-slate-200"
                        >
                          {param.name}
                        </label>
                        <select
                          id={`param-${param.name}`}
                          value={String(param.value)}
                          onChange={(e) => {
                            const raw = e.target.value;
                            const isNumOption = typeof param.options?.[0] === 'number';
                            onParamChange(param.name, isNumOption ? Number(raw) : raw);
                          }}
                          className="rounded border border-slate-700 bg-[#0D1014] px-2.5 py-1 font-mono text-xs text-slate-200 outline-none focus:border-amber-500"
                        >
                          {param.options.map((opt) => (
                            <option key={String(opt)} value={String(opt)}>
                              {String(opt)}
                            </option>
                          ))}
                        </select>
                      </div>
                    );
                  }

                  if (param.type === 'string') {
                    return (
                      <div key={param.name} className="space-y-1">
                        <label
                          htmlFor={`param-${param.name}`}
                          className="block font-mono text-xs text-slate-200"
                        >
                          {param.name}
                        </label>
                        <input
                          id={`param-${param.name}`}
                          type="text"
                          value={String(param.value)}
                          onChange={(e) => onParamChange(param.name, e.target.value)}
                          className="w-full rounded border border-slate-700 bg-[#0D1014] px-2.5 py-1 font-mono text-xs text-slate-200 outline-none focus:border-amber-500"
                        />
                      </div>
                    );
                  }

                  const numVal = Number(param.value);
                  const min = param.min ?? 0;
                  const max = param.max ?? 100;
                  const step = param.step ?? 1;

                  return (
                    <div key={param.name} className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor={`param-${param.name}`}
                          className="font-mono text-xs text-slate-200 truncate"
                        >
                          {param.name}
                        </label>
                        <input
                          id={`param-${param.name}`}
                          type="number"
                          min={min}
                          max={max}
                          step={step}
                          value={numVal}
                          onChange={(e) => {
                            const parsed = Number(e.target.value);
                            if (Number.isFinite(parsed)) {
                              onParamChange(param.name, parsed);
                            }
                          }}
                          className="w-20 rounded border border-slate-700 bg-[#0D1014] px-2 py-0.5 text-right font-mono text-xs tabular-nums text-amber-300 outline-none focus:border-amber-500"
                        />
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="w-8 font-mono text-[10px] tabular-nums text-slate-500">
                          {min}
                        </span>
                        <input
                          type="range"
                          min={min}
                          max={max}
                          step={step}
                          value={Math.min(Math.max(numVal, min), max)}
                          onChange={(e) => onParamChange(param.name, Number(e.target.value))}
                          aria-label={param.name}
                          className="h-1.5 flex-1 accent-amber-500 cursor-pointer"
                        />
                        <span className="w-8 text-right font-mono text-[10px] tabular-nums text-slate-500">
                          {max}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))
        )}
      </div>
    </div>
  );
}
