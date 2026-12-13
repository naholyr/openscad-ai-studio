import type { ScadParam } from '../types/cad';

const PARAM_LINE_RE =
  /^([A-Za-z_$][A-Za-z0-9_]*)\s*=\s*([^;]+);\s*(?:\/\/\s*(.*))?$/;

const RANGE_RE =
  /^\[([^\]]+)\]/;

export function parseScadParams(code: string): ScadParam[] {
  const lines = code.split(/\r?\n/);
  const params: ScadParam[] = [];
  let currentGroup = 'Paramètres généraux';
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (braceDepth === 0) {
      // Stop parsing customizer vars once module/function definitions start
      if (/^(module|function)\s+/.test(trimmed)) {
        break;
      }

      // Track section headings from standalone comments
      if (trimmed.startsWith('//') && !trimmed.startsWith('///')) {
        const label = trimmed.replace(/^\/\/\s*/, '').trim();
        if (label.length > 1 && label.length <= 60 && !label.startsWith('[')) {
          currentGroup = label;
        }
        continue;
      }

      const match = trimmed.match(PARAM_LINE_RE);
      if (match) {
        const [, name, rawVal, rawComment = ''] = match;
        const valTrim = rawVal.trim();
        const commentTrim = rawComment.trim();

        // Skip computed expressions referencing other identifiers or functions
        const isBool = valTrim === 'true' || valTrim === 'false';
        const isNum = /^-?\d+(?:\.\d+)?$/.test(valTrim);
        const isStr = /^"[^"]*"$/.test(valTrim);

        if (!isBool && !isNum && !isStr) {
          // Track braces on line just in case
          braceDepth += (raw.match(/\{/g) || []).length;
          braceDepth -= (raw.match(/\}/g) || []).length;
          continue;
        }

        if (isBool) {
          params.push({
            name,
            value: valTrim === 'true',
            type: 'boolean',
            group: currentGroup,
            line: i,
          });
          continue;
        }

        if (isStr) {
          const strVal = valTrim.slice(1, -1);
          const rangeMatch = commentTrim.match(RANGE_RE);
          if (rangeMatch && rangeMatch[1].includes(',')) {
            const opts = rangeMatch[1]
              .split(',')
              .map((s) => s.trim().replace(/^"|"$/g, ''));
            params.push({
              name,
              value: strVal,
              type: 'select',
              options: opts,
              group: currentGroup,
              line: i,
            });
          } else {
            params.push({
              name,
              value: strVal,
              type: 'string',
              group: currentGroup,
              line: i,
            });
          }
          continue;
        }

        const numVal = Number(valTrim);
        const rangeMatch = commentTrim.match(RANGE_RE);

        if (rangeMatch) {
          const spec = rangeMatch[1].trim();
          if (spec.includes(':')) {
            const parts = spec.split(':').map((p) => Number(p.trim()));
            if (parts.length === 2 && parts.every((n) => Number.isFinite(n))) {
              const [min, max] = parts;
              const step = Number.isInteger(numVal) && Number.isInteger(min) && Number.isInteger(max) ? 1 : 0.1;
              params.push({
                name,
                value: numVal,
                type: 'number',
                min,
                max,
                step,
                group: currentGroup,
                line: i,
              });
              continue;
            }
            if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
              const [min, step, max] = parts;
              params.push({
                name,
                value: numVal,
                type: 'number',
                min,
                max,
                step: step > 0 ? step : 0.1,
                group: currentGroup,
                line: i,
              });
              continue;
            }
          } else if (spec.includes(',')) {
            const opts = spec
              .split(',')
              .map((s) => Number(s.trim()))
              .filter((n) => Number.isFinite(n));
            if (opts.length > 0) {
              params.push({
                name,
                value: numVal,
                type: 'select',
                options: opts,
                group: currentGroup,
                line: i,
              });
              continue;
            }
          }
        }

        // Plain numeric fallback without explicit range
        const inferredStep = Number.isInteger(numVal) ? 1 : 0.1;
        const inferredMin = numVal < 0 ? numVal * 2 : 0;
        const inferredMax = Math.max(numVal * 3, numVal + 20, 10);
        params.push({
          name,
          value: numVal,
          type: 'number',
          min: inferredMin,
          max: inferredMax,
          step: inferredStep,
          group: currentGroup,
          line: i,
        });
      }
    }

    braceDepth += (raw.match(/\{/g) || []).length;
    braceDepth -= (raw.match(/\}/g) || []).length;
  }

  return params;
}

export function updateScadParam(
  code: string,
  name: string,
  newValue: number | boolean | string,
): string {
  const lines = code.split(/\r?\n/);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lineRe = new RegExp(`^(\\s*${escaped}\\s*=\\s*)([^;]+)(;.*)$`);

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(lineRe);
    if (m) {
      let formatted: string;
      if (typeof newValue === 'boolean') {
        formatted = newValue ? 'true' : 'false';
      } else if (typeof newValue === 'string') {
        const clean = newValue.replace(/"/g, '\\"');
        formatted = `"${clean}"`;
      } else {
        formatted = Number.isInteger(newValue)
          ? String(newValue)
          : String(Number(newValue.toFixed(4)));
      }
      lines[i] = `${m[1]}${formatted}${m[3]}`;
      break;
    }
  }

  return lines.join('\n');
}
