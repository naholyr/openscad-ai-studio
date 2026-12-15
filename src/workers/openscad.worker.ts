import { createOpenSCAD } from 'openscad-wasm';

interface CompileAssetPayload {
  name: string;
  buffer: ArrayBuffer;
}

interface CompileRequest {
  id: number;
  code: string;
  assets?: CompileAssetPayload[];
}

let bosl2Bundle: Record<string, string> | null = null;
let bosl2Promise: Promise<Record<string, string>> | null = null;
let latestRequestedId = 0;

async function loadBosl2Bundle(): Promise<Record<string, string>> {
  if (bosl2Bundle) return bosl2Bundle;
  if (!bosl2Promise) {
    bosl2Promise = fetch('/libraries/bosl2-bundle.json')
      .then((res) => {
        if (!res.ok) {
          throw new Error(`Impossible de charger BOSL2 (${res.status})`);
        }
        return res.json() as Promise<Record<string, string>>;
      })
      .then((data) => {
        bosl2Bundle = data;
        return data;
      });
  }
  return bosl2Promise;
}

// Serialize compiles sequentially inside the worker while skipping stale queued requests
let compileQueue = Promise.resolve();

self.onmessage = (event: MessageEvent<CompileRequest>) => {
  const { id, code, assets } = event.data;
  latestRequestedId = Math.max(latestRequestedId, id);

  compileQueue = compileQueue.then(async () => {
    if (id < latestRequestedId) {
      return;
    }

    const start = performance.now();
    const logs: string[] = [];

    try {
      const bundle = await loadBosl2Bundle();
      if (id < latestRequestedId) {
        return;
      }

      const openscad = await createOpenSCAD({
        noInitialRun: true,
        print: (line: string) => {
          logs.push(line);
        },
        printErr: (line: string) => {
          logs.push(line);
        },
      });

      const inst = openscad.getInstance();
      try {
        inst.FS.mkdir('/libraries');
      } catch {
        // ignore if already exists
      }
      try {
        inst.FS.mkdir('/libraries/BOSL2');
      } catch {
        // ignore if already exists
      }

      for (const [fileName, fileContent] of Object.entries(bundle)) {
        inst.FS.writeFile(`/libraries/BOSL2/${fileName}`, fileContent);
      }

      if (assets && assets.length > 0) {
        for (const asset of assets) {
          const safeName = asset.name.replace(/[^a-zA-Z0-9._-]/g, '_');
          if (safeName) {
            inst.FS.writeFile(`/${safeName}`, new Uint8Array(asset.buffer));
          }
        }
      }

      inst.FS.writeFile('/input.scad', code);
      const rc = inst.callMain(['/input.scad', '-o', '/output.stl']);
      const elapsedMs = Math.round(performance.now() - start);

      const cgalErrorLines = logs.filter((l) => /ERROR:\s*CGAL error|CGAL error:/i.test(l));
      if (rc !== 0 || cgalErrorLines.length > 0) {
        const errorLines = logs.filter((l) => /error|assertion|syntax|parser|unknown/i.test(l));
        self.postMessage({
          id,
          ok: false,
          logs,
          elapsedMs,
          error:
            errorLines.slice(0, 4).join('\n') || `Erreur de compilation OpenSCAD (code ${rc})`,
        });
        return;
      }

      let stlText = '';
      try {
        stlText = inst.FS.readFile('/output.stl', { encoding: 'utf8' });
      } catch {
        self.postMessage({
          id,
          ok: false,
          logs,
          elapsedMs,
          error: 'Aucune géométrie 3D générée (vérifiez que le script produit un volume 3D).',
        });
        return;
      }

      if (!stlText || stlText.trim().length < 20) {
        self.postMessage({
          id,
          ok: false,
          logs,
          elapsedMs,
          error: 'Le maillage généré est vide.',
        });
        return;
      }

      self.postMessage({
        id,
        ok: true,
        stlText,
        logs,
        elapsedMs,
      });
    } catch (err) {
      const elapsedMs = Math.round(performance.now() - start);
      self.postMessage({
        id,
        ok: false,
        logs,
        elapsedMs,
        error: err instanceof Error ? err.message : 'Erreur interne WebAssembly OpenSCAD.',
      });
    }
  });
};
