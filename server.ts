import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';
import { createOpenSCAD } from 'openscad-wasm';

const PORT = Number(process.env.PORT || 3000);
const MODELS_DIR = path.resolve(process.cwd(), 'models');
const MAX_CODE_BYTES = 512 * 1024;
const SAFE_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.scad$/;

let cachedBosl2Bundle: Record<string, string> | null = null;

function getBosl2Bundle(): Record<string, string> {
  if (cachedBosl2Bundle) return cachedBosl2Bundle;
  const candidates = [
    path.resolve(process.cwd(), 'public', 'libraries', 'bosl2-bundle.json'),
    path.resolve(process.cwd(), 'dist', 'libraries', 'bosl2-bundle.json'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      cachedBosl2Bundle = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, string>;
      return cachedBosl2Bundle;
    }
  }
  throw new Error('Bundle BOSL2 introuvable sur le serveur.');
}

async function verifyOpenScadWithBosl2(scadCode: string): Promise<{
  ok: boolean;
  error?: string;
  logs: string[];
}> {
  const logs: string[] = [];
  try {
    const bundle = getBosl2Bundle();
    const openscad = await createOpenSCAD({
      noInitialRun: true,
      print: (line: string) => logs.push(line),
      printErr: (line: string) => logs.push(line),
    });
    const inst = openscad.getInstance();
    try {
      inst.FS.mkdir('/libraries');
    } catch {
      // ignore
    }
    try {
      inst.FS.mkdir('/libraries/BOSL2');
    } catch {
      // ignore
    }
    for (const [fileName, fileContent] of Object.entries(bundle)) {
      inst.FS.writeFile(`/libraries/BOSL2/${fileName}`, fileContent);
    }
    inst.FS.writeFile('/input.scad', scadCode);
    const rc = inst.callMain(['/input.scad', '-o', '/output.stl']);
    if (rc !== 0) {
      const errorLines = logs.filter((l) => /error|assertion|syntax|parser|unknown/i.test(l));
      return {
        ok: false,
        error: errorLines.slice(0, 5).join('\n') || `Erreur OpenSCAD (code ${rc})`,
        logs,
      };
    }
    let stl = '';
    try {
      stl = inst.FS.readFile('/output.stl', { encoding: 'utf8' });
    } catch {
      return {
        ok: false,
        error: 'Aucune géométrie 3D produite (le script ne génère aucun solide top-level).',
        logs,
      };
    }
    if (!stl || stl.trim().length < 20) {
      return {
        ok: false,
        error: 'Le maillage généré est vide (0 triangle).',
        logs,
      };
    }
    return { ok: true, logs };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Erreur de vérification OpenSCAD.',
      logs,
    };
  }
}

function stripMarkdownFences(code: string): string {
  return code
    .replace(/^```(?:openscad|scad)?\s*\r?\n/i, '')
    .replace(/\r?\n```\s*$/i, '')
    .trim();
}

function ensureModelsDir() {
  if (!fs.existsSync(MODELS_DIR)) {
    fs.mkdirSync(MODELS_DIR, { recursive: true });
  }
}

function resolveModelPath(rawName: string): string | null {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!SAFE_FILENAME_RE.test(trimmed)) return null;
  const resolved = path.resolve(MODELS_DIR, trimmed);
  if (!resolved.startsWith(MODELS_DIR + path.sep)) return null;
  return resolved;
}

function createGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('GEMINI_API_KEY manquante ou non configurée dans les secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

const SYSTEM_INSTRUCTION = `Tu es un ingénieur senior en CAO mécanique et fabrication additive (impression 3D FDM/SLA), expert en OpenSCAD et en bibliothèque BOSL2.

Règles strictes pour le code OpenSCAD + BOSL2 généré (doit compiler sans erreur dans OpenSCAD 2021/WASM) :
1. Inclus toujours \`include <BOSL2/std.scad>\` en tête du script (et ajoute \`include <BOSL2/gears.scad>\`, \`include <BOSL2/screws.scad>\`, \`include <BOSL2/threading.scad>\` ou \`include <BOSL2/joiners.scad>\` explicitement si tu utilises leurs modules).
2. Déclare TOUS les paramètres clés en haut du script avec la syntaxe Customizer OpenSCAD : \`nom_param = valeur; // [min:step:max]\` (ou \`[opt1, opt2]\`, ou \`true/false\`). N'utilise pas d'expressions ou appels de fonction avant ces paramètres.
3. Pièges BOSL2 & OpenSCAD à ÉVITER absolument :
   - Dans \`cuboid()\`, ne passe JAMAIS simultanément \`rounding\` et \`chamfer\` (assertion fatale \`is_undef(rounding) || is_undef(chamfer)\`). Utilise soit \`rounding\`, soit \`chamfer\`.
   - \`tag("remove")\` et \`tag("keep")\` ne fonctionnent QUE comme enfants directs/descendants d'un bloc \`diff() { ... }\`. Pour une soustraction simple, \`difference() { ... }\` est aussi fiable.
   - N'invente pas de paramètres ou modules BOSL2 inexistants : reste sur les primitives éprouvées (\`cuboid\`, \`cyl\`, \`prismoid\`, \`wedge\`, \`tube\`, \`torus\`, \`rect_tube\`, \`linear_extrude\`, \`rotate_extrude\`, \`diff\`, \`tag\`, \`attach\`, \`position\`, \`up\`, \`down\`, \`left\`, \`right\`, \`fwd\`, \`back\`, \`xcopies\`, \`ycopies\`, \`zrot_copies\`, \`grid_copies\`, \`spur_gear\`, \`threaded_rod\`, \`threaded_nut\`).
   - Instancie toujours au moins un solide 3D au niveau racine (ne laisse pas uniquement des définitions \`module\`).
   - Utilise un \`$fn\` raisonnable (24 à 48) et évite \`minkowski()\`.
4. Conception orientée impression 3D (DFM) :
   - Place la pièce à plat sur le plateau : la face inférieure repose à \`Z = 0\` (ex: \`anchor=BOTTOM\`).
   - Utilise les tolérances mécaniques réelles : jeu d'emboîtement \`0.25\` à \`0.35 mm\`, perçages M3 traversants \`3.4 mm\`, inserts laiton M3 \`4.0 mm\`.
5. Réponds UNIQUEMENT en JSON valide respectant le schéma fourni :
   - \`scadCode\` : le script OpenSCAD complet prêt à compiler (sans balises markdown \`\`\`).
   - \`summary\` : résumé concis en français des choix mécaniques effectués (2-3 phrases).
   - \`printNotes\` : recommandations d'impression concrètes.`;

async function callGeminiScad(
  ai: GoogleGenAI,
  contents: string,
): Promise<{ scadCode: string; summary: string; printNotes: string }> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              scadCode: {
                type: Type.STRING,
                description: 'Code source OpenSCAD complet utilisant BOSL2, sans balises markdown.',
              },
              summary: {
                type: Type.STRING,
                description: 'Explication technique concise des choix de conception en français.',
              },
              printNotes: {
                type: Type.STRING,
                description: 'Conseils pratiques pour le trancheur et l’impression 3D en français.',
              },
            },
            required: ['scadCode', 'summary', 'printNotes'],
          },
        },
      });
      const rawText = (response.text ?? '').trim();
      if (!rawText) {
        throw new Error('Réponse vide du modèle Gemini.');
      }
      const parsed = JSON.parse(rawText) as {
        scadCode?: string;
        summary?: string;
        printNotes?: string;
      };
      if (!parsed.scadCode || typeof parsed.scadCode !== 'string') {
        throw new Error('Le modèle n’a pas retourné de script OpenSCAD exploitable.');
      }
      return {
        scadCode: stripMarkdownFences(parsed.scadCode) + '\n',
        summary: parsed.summary ?? '',
        printNotes: parsed.printNotes ?? '',
      };
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient = /503|UNAVAILABLE|429|RESOURCE_EXHAUSTED|high demand/i.test(msg);
      if (!isTransient || attempt === 2) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Échec Gemini.');
}

async function startServer() {
  ensureModelsDir();

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // List available .scad models in /models
  app.get('/api/models', (_req: Request, res: Response) => {
    try {
      ensureModelsDir();
      const entries = fs.readdirSync(MODELS_DIR, { withFileTypes: true });
      const models = entries
        .filter((e) => e.isFile() && SAFE_FILENAME_RE.test(e.name))
        .map((e) => {
          const full = path.join(MODELS_DIR, e.name);
          const stat = fs.statSync(full);
          return {
            name: e.name,
            size: stat.size,
            updatedAt: stat.mtimeMs,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      res.json({ models });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur lecture dossier models' });
    }
  });

  // Read a single .scad model
  app.get('/api/models/:name', (req: Request, res: Response) => {
    const filePath = resolveModelPath(String(req.params.name ?? ''));
    if (!filePath) {
      res.status(400).json({ error: 'Nom de fichier .scad invalide.' });
      return;
    }
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Modèle introuvable.' });
      return;
    }
    try {
      const code = fs.readFileSync(filePath, 'utf8');
      const stat = fs.statSync(filePath);
      res.json({
        name: path.basename(filePath),
        code,
        updatedAt: stat.mtimeMs,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Impossible de lire le fichier.' });
    }
  });

  // Create or overwrite a .scad model
  app.put('/api/models/:name', (req: Request, res: Response) => {
    const filePath = resolveModelPath(String(req.params.name ?? ''));
    if (!filePath) {
      res.status(400).json({ error: 'Nom de fichier invalide. Utilisez uniquement lettres, chiffres, _ ou - suivi de .scad.' });
      return;
    }
    const { code } = (req.body ?? {}) as { code?: unknown };
    if (typeof code !== 'string') {
      res.status(400).json({ error: 'Le champ code (string) est requis.' });
      return;
    }
    if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) {
      res.status(413).json({ error: 'Script trop volumineux (max 512 Ko).' });
      return;
    }
    try {
      ensureModelsDir();
      fs.writeFileSync(filePath, code, 'utf8');
      const stat = fs.statSync(filePath);
      res.json({
        name: path.basename(filePath),
        updatedAt: stat.mtimeMs,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Échec de sauvegarde.' });
    }
  });

  // Create a new model
  app.post('/api/models', (req: Request, res: Response) => {
    const { name, code } = (req.body ?? {}) as { name?: unknown; code?: unknown };
    if (typeof name !== 'string') {
      res.status(400).json({ error: 'Nom requis.' });
      return;
    }
    const normalized = name.trim().endsWith('.scad') ? name.trim() : `${name.trim()}.scad`;
    const filePath = resolveModelPath(normalized);
    if (!filePath) {
      res.status(400).json({ error: 'Nom invalide. Caractères autorisés : a-z, A-Z, 0-9, _, -' });
      return;
    }
    if (fs.existsSync(filePath)) {
      res.status(409).json({ error: 'Un modèle portant ce nom existe déjà.' });
      return;
    }
    const initialCode =
      typeof code === 'string' && code.length > 0
        ? code
        : `include <BOSL2/std.scad>\n\n// Paramètres principaux\nlargeur = 40; // [10:1:150]\nprofondeur = 30; // [10:1:150]\nhauteur = 15; // [4:1:100]\nrayon = 3; // [0:0.5:10]\n$fn = 32;\n\ncuboid([largeur, profondeur, hauteur], rounding=rayon, edges="Z", anchor=BOTTOM);\n`;
    if (Buffer.byteLength(initialCode, 'utf8') > MAX_CODE_BYTES) {
      res.status(413).json({ error: 'Script trop volumineux.' });
      return;
    }
    try {
      ensureModelsDir();
      fs.writeFileSync(filePath, initialCode, 'utf8');
      const stat = fs.statSync(filePath);
      res.status(201).json({
        name: path.basename(filePath),
        code: initialCode,
        updatedAt: stat.mtimeMs,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur création modèle.' });
    }
  });

  // Delete a model
  app.delete('/api/models/:name', (req: Request, res: Response) => {
    const filePath = resolveModelPath(String(req.params.name ?? ''));
    if (!filePath) {
      res.status(400).json({ error: 'Nom de fichier invalide.' });
      return;
    }
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Modèle introuvable.' });
      return;
    }
    try {
      fs.unlinkSync(filePath);
      res.json({ deleted: path.basename(filePath) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur suppression.' });
    }
  });

  // AI-assisted OpenSCAD + BOSL2 generation/iteration with server-side compile verification
  app.post('/api/ai/generate-scad', async (req: Request, res: Response) => {
    const { prompt, currentCode, fileName, compileError } = (req.body ?? {}) as {
      prompt?: unknown;
      currentCode?: unknown;
      fileName?: unknown;
      compileError?: unknown;
    };

    if (typeof prompt !== 'string' || prompt.trim().length < 3) {
      res.status(400).json({ error: 'Décrivez la pièce ou la modification souhaitée (minimum 3 caractères).' });
      return;
    }
    if (prompt.length > 6000) {
      res.status(400).json({ error: 'Description trop longue (max 6000 caractères).' });
      return;
    }

    const safeCurrentCode = typeof currentCode === 'string' ? currentCode.slice(0, 80000) : '';
    const safeFileName = typeof fileName === 'string' ? fileName.slice(0, 100) : 'modele.scad';
    const safeCompileError = typeof compileError === 'string' ? compileError.slice(0, 4000) : '';

    try {
      const ai = createGeminiClient();
      const initialPrompt = safeCurrentCode.trim()
        ? safeCompileError.trim()
          ? `Fichier actif : ${safeFileName}\n\nScript OpenSCAD actuel (qui échoue à la compilation) :\n\`\`\`openscad\n${safeCurrentCode}\n\`\`\`\n\nErreur exacte du compilateur OpenSCAD/BOSL2 :\n${safeCompileError}\n\nDemande utilisateur :\n${prompt.trim()}\n\nCorrige le script pour qu'il compile sans erreur tout en conservant l'intention mécanique.`
          : `Fichier actif : ${safeFileName}\n\nScript OpenSCAD actuel :\n\`\`\`openscad\n${safeCurrentCode}\n\`\`\`\n\nDemande utilisateur :\n${prompt.trim()}`
        : `Fichier actif : ${safeFileName}\n\nCrée un nouveau modèle OpenSCAD paramétrique avec BOSL2 répondant à cette demande :\n${prompt.trim()}`;

      let candidate = await callGeminiScad(ai, initialPrompt);
      let verification = await verifyOpenScadWithBosl2(candidate.scadCode);
      let repairAttempts = 0;

      while (!verification.ok && repairAttempts < 2) {
        repairAttempts++;
        const repairPrompt = `Le script OpenSCAD + BOSL2 ci-dessous a échoué lors de la compilation OpenSCAD WebAssembly.

Demande initiale de l'utilisateur :
${prompt.trim()}

Script en erreur :
\`\`\`openscad
${candidate.scadCode}
\`\`\`

Erreur exacte renvoyée par OpenSCAD :
${verification.error ?? 'Erreur inconnue'}

Extraits du journal de compilation :
${verification.logs.slice(-12).join('\n')}

Corrige ce script pour qu'il compile proprement avec \`include <BOSL2/std.scad>\` (et les éventuels sous-modules BOSL2 nécessaires), sans utiliser simultanément \`rounding\` et \`chamfer\` sur \`cuboid()\`, et en générant un solide 3D valide posé sur Z=0.`;

        candidate = await callGeminiScad(ai, repairPrompt);
        verification = await verifyOpenScadWithBosl2(candidate.scadCode);
      }

      if (!verification.ok) {
        res.status(422).json({
          error: `Le code généré n'a pas pu être compilé après ${repairAttempts + 1} essais : ${verification.error ?? 'erreur OpenSCAD'}`,
          scadCode: candidate.scadCode,
          summary: candidate.summary,
          printNotes: candidate.printNotes,
        });
        return;
      }

      res.json({
        scadCode: candidate.scadCode,
        summary: candidate.summary,
        printNotes: candidate.printNotes,
        verified: true,
        repairAttempts,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erreur lors de la génération IA.';
      const status = message.includes('GEMINI_API_KEY') ? 503 : 500;
      res.status(status).json({ error: message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ForgeSCAD server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
