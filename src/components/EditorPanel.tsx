import { useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Code2, Terminal } from 'lucide-react';

interface EditorPanelProps {
  code: string;
  onChange: (next: string) => void;
  onSaveAndCompile: () => void;
  logs: string[];
  compileError: string | null;
  elapsedMs: number | null;
}

const BOSL2_SNIPPETS: Array<{ label: string; snippet: string }> = [
  { label: 'BOSL2 std', snippet: 'include <BOSL2/std.scad>\n' },
  { label: 'BOSL2 gears', snippet: 'include <BOSL2/gears.scad>\n' },
  {
    label: 'cuboid()',
    snippet: 'cuboid([40, 30, 12], rounding=3, edges="Z", anchor=BOTTOM);\n',
  },
  {
    label: 'cyl()',
    snippet: 'cyl(d=20, h=15, chamfer2=1, anchor=BOTTOM);\n',
  },
  {
    label: 'diff() + tag()',
    snippet:
      'diff() {\n    cuboid([30, 30, 10], rounding=2, edges="Z", anchor=BOTTOM)\n    tag("remove") down(0.5) cyl(d=8, h=12, anchor=BOTTOM);\n}\n',
  },
  {
    label: 'spur_gear()',
    snippet: 'spur_gear(mod=1.5, teeth=20, thickness=8, shaft_diam=5.2, anchor=BOTTOM);\n',
  },
];

export function EditorPanel({
  code,
  onChange,
  onSaveAndCompile,
  logs,
  compileError,
  elapsedMs,
}: EditorPanelProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [consoleOpen, setConsoleOpen] = useState(true);

  const insertSnippet = (snippet: string) => {
    const el = textareaRef.current;
    if (!el) {
      onChange(code + '\n' + snippet);
      return;
    }
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const next = code.slice(0, start) + snippet + code.slice(end);
    onChange(next);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + snippet.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      onSaveAndCompile();
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      insertSnippet('    ');
    }
  };

  const lineCount = code.split(/\r?\n/).length;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* BOSL2 snippet bar */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-800/90 bg-[#11151B] px-3 py-2">
        <span className="flex items-center gap-1 text-[11px] font-medium text-slate-400 mr-1">
          <Code2 className="h-3.5 w-3.5 text-amber-400" />
          <span>BOSL2 :</span>
        </span>
        {BOSL2_SNIPPETS.map((item) => (
          <button
            key={item.label}
            type="button"
            onClick={() => insertSnippet(item.snippet)}
            className="rounded border border-slate-800 bg-[#171D26] px-2 py-0.5 font-mono text-[11px] text-slate-300 transition-colors hover:border-amber-500/40 hover:text-amber-300 whitespace-nowrap shrink-0"
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Code textarea */}
      <div className="relative flex-1 overflow-hidden bg-[#0B0E12]">
        <textarea
          ref={textareaRef}
          value={code}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
          spellCheck={false}
          aria-label="Éditeur de script OpenSCAD"
          className="h-full w-full resize-none bg-transparent p-3.5 font-mono text-[12.5px] leading-6 text-slate-200 outline-none placeholder:text-slate-600"
          placeholder="include <BOSL2/std.scad>"
        />
      </div>

      {/* Compiler console */}
      <div className="border-t border-slate-800 bg-[#11151B]">
        <button
          type="button"
          onClick={() => setConsoleOpen((v) => !v)}
          className="flex w-full items-center justify-between px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800/40"
        >
          <span className="flex items-center gap-2">
            <Terminal className="h-3.5 w-3.5 text-slate-400" />
            <span className="font-medium">Console OpenSCAD</span>
            <span className="text-slate-600">·</span>
            <span className="font-mono text-[11px] tabular-nums text-slate-400">
              {lineCount} lignes
            </span>
            {elapsedMs !== null && (
              <>
                <span className="text-slate-600">·</span>
                <span className="font-mono text-[11px] tabular-nums text-slate-400">
                  {elapsedMs} ms
                </span>
              </>
            )}
          </span>
          {consoleOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
        </button>

        {consoleOpen && (
          <div className="max-h-36 overflow-y-auto border-t border-slate-800/80 bg-[#0A0C10] px-3 py-2 font-mono text-[11px] leading-relaxed">
            {compileError && (
              <div className="mb-1 text-rose-400 break-words">{compileError}</div>
            )}
            {logs.length === 0 ? (
              <div className="text-slate-500">Aucun message du compilateur.</div>
            ) : (
              logs.map((line, idx) => (
                <div
                  key={idx}
                  className={
                    /error|assertion/i.test(line)
                      ? 'text-rose-400'
                      : /warning/i.test(line)
                        ? 'text-amber-400'
                        : /echo:/i.test(line)
                          ? 'text-sky-300'
                          : 'text-slate-400'
                  }
                >
                  {line}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
