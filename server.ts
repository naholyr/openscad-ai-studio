import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { GoogleGenAI, Type, ThinkingLevel, type Part } from '@google/genai';
import { createOpenSCAD } from 'openscad-wasm';

const PORT = Number(process.env.PORT || 3000);

interface ServerAssetFile {
  name: string;
  bytes: Uint8Array;
}

interface SnapshotImageInput {
  label: string;
  dataUrl: string;
}

interface FeatureLevel {
  coord: number;
  areaMm2: number;
  direction: '+' | '-';
}

interface ReverseGeometryReportInput {
  sourceName: string;
  triangleCount: number;
  dimensions: [number, number, number];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  volumeCm3: number;
  surfaceAreaCm2: number;
  isWatertight: boolean;
  zLevels: FeatureLevel[];
  xPlanes: FeatureLevel[];
  yPlanes: FeatureLevel[];
}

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

async function verifyOpenScadWithBosl2(
  scadCode: string,
  assets: ServerAssetFile[] = [],
): Promise<{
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
    for (const asset of assets) {
      const safeName = asset.name.replace(/[^a-zA-Z0-9._-]/g, '_');
      if (safeName) {
        inst.FS.writeFile(`/${safeName}`, asset.bytes);
      }
    }
    inst.FS.writeFile('/input.scad', scadCode);
    const rc = inst.callMain(['/input.scad', '-o', '/output.stl']);
    const cgalErrorLines = logs.filter((l) => /ERROR:\s*CGAL error|CGAL error:/i.test(l));
    if (rc !== 0 || cgalErrorLines.length > 0) {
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
   - Dans \`cuboid()\`, ne passe JAMAIS simultanément \`rounding\` et \`chamfer\` (assertion fatale \`is_undef(rounding) || is_undef(chamfer)\`).
   - Pour des boîtiers / bacs à parois ou poches multiples, préfère \`linear_extrude(height=h) rect([w, d], rounding=r)\` avec \`difference() { ... }\` et des chevauchements francs (` +
  '`0.2 mm`' +
  `) plutôt que des \`cuboid(..., rounding=...)\` imbriqués, afin d'éviter toute assertion CGAL.
   - \`tag("remove")\` et \`tag("keep")\` ne fonctionnent QUE comme enfants directs/descendants d'un bloc \`diff() { ... }\`. Pour une soustraction multiple propre, \`difference() { ... }\` est très fiable.
   - N'invente pas de paramètres ou modules BOSL2 inexistants : reste sur les primitives éprouvées (\`cuboid\`, \`cyl\`, \`rect\`, \`prismoid\`, \`wedge\`, \`tube\`, \`torus\`, \`rect_tube\`, \`linear_extrude\`, \`rotate_extrude\`, \`difference\`, \`union\`, \`diff\`, \`tag\`, \`up\`, \`down\`, \`left\`, \`right\`, \`fwd\`, \`back\`, \`xcopies\`, \`ycopies\`, \`zrot_copies\`, \`grid_copies\`, \`spur_gear\`, \`threaded_rod\`, \`threaded_nut\`).
   - Instancie toujours au moins un solide 3D au niveau racine (ne laisse pas uniquement des définitions \`module\`).
   - Utilise un \`$fn\` raisonnable (24 à 48) et évite \`minkowski()\`.
4. Conception orientée impression 3D (DFM) :
   - Place la pièce à plat sur le plateau : la face inférieure repose à \`Z = 0\` (ex: \`anchor=BOTTOM\` ou \`linear_extrude\`).
   - Utilise les tolérances mécaniques réelles : jeu d'emboîtement \`0.25\` à \`0.35 mm\`, perçages M3 traversants \`3.4 mm\`, inserts laiton M3 \`4.0 mm\`.
5. Réponds UNIQUEMENT en JSON valide respectant le schéma fourni :
   - \`scadCode\` : le script OpenSCAD complet prêt à compiler (sans balises markdown \`\`\`).
   - \`summary\` : résumé concis en français des choix mécaniques effectués (2-3 phrases).
   - \`printNotes\` : recommandations d'impression concrètes.`;

async function callGeminiScad(
  ai: GoogleGenAI,
  contents: string | { parts: Part[] },
  thinkingLevel: ThinkingLevel = ThinkingLevel.MEDIUM,
): Promise<{ scadCode: string; summary: string; printNotes: string }> {
  let lastErr: unknown = null;
  const retryDelays = [1000, 2000, 3500];
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          thinkingConfig: { thinkingLevel },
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
      if (!isTransient || attempt >= retryDelays.length) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, retryDelays[attempt]));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Échec Gemini.');
}

function formatFeaturePlanes(planes: FeatureLevel[], axisLabel: string): string {
  if (!planes || planes.length === 0) return `${axisLabel} : aucun plan majeur détecté`;
  return (
    `${axisLabel} : ` +
    planes
      .map((p) => `${p.coord} mm (${p.direction}, ${p.areaMm2} mm²)`)
      .join(' | ')
  );
}

function buildReverseEngineeringPrompt(
  report: ReverseGeometryReportInput,
  userHint: string,
): string {
  const [w, d, h] = report.dimensions;
  return `TÂCHE DE REVERSE ENGINEERING PARAMÉTRIQUE (MAILLAGE 3D -> OPENSCAD + BOSL2 PUR).
N'utilise PAS \`import(...)\` : reconstruis la géométrie complète avec des primitives paramétriques OpenSCAD + BOSL2 à partir des 4 vues fournies et des cotes géométriques exactes mesurées sur le maillage centré en XY=0 et posé sur Z=0.

Fichier source : ${report.sourceName}
Dimensions hors-tout exactes :
- Largeur X = ${w.toFixed(2)} mm (min ${report.boundsMin[0]} à max ${report.boundsMax[0]})
- Profondeur Y = ${d.toFixed(2)} mm (min ${report.boundsMin[1]} à max ${report.boundsMax[1]})
- Hauteur Z = ${h.toFixed(2)} mm (min ${report.boundsMin[2]} à max ${report.boundsMax[2]})
- Volume = ${report.volumeCm3} cm³ · Surface = ${report.surfaceAreaCm2} cm² · Triangles = ${report.triangleCount}

Plans dominants mesurés par normale de face (permettant de déduire l'épaisseur du fond, des parois, les hauteurs de paliers et la position des cloisons/découpes) :
- ${formatFeaturePlanes(report.zLevels, 'Niveaux Z (horizontaux)')}
- ${formatFeaturePlanes(report.xPlanes, 'Plans X (parois/cloisons)')}
- ${formatFeaturePlanes(report.yPlanes, 'Plans Y (parois/cloisons)')}

${userHint ? `Précisions de l'utilisateur :\n${userHint}\n` : ''}
Consignes impératives de reconstruction :
1. Expose clairement en tête du fichier tous les paramètres mécaniques clés modifiables par curseurs (ex : \`largeur\`, \`profondeur\`, \`hauteur\`, \`epaisseur_mur\`, \`epaisseur_fond\`, \`hauteur_cloisons\`, rayons/chanfreins, positions/tailles d'ouvertures, jeu de glissière s'il y en a).
2. Ne produis JAMAIS un simple bloc générique minimaliste : décompose la pièce en modules BOSL2 clairs (\`corps_principal()\`, \`cavites_et_cloisons()\`, \`decoupes_et_encoches()\`, \`glissieres()\`, etc.) et modélise chaque compartiment, évidement, rebord, rail ou découpe visible sur les 4 vues et aligné sur les cotes ci-dessus.
3. N'utilise JAMAIS \`import(...)\` dans ce mode : toute la géométrie doit être construite en OpenSCAD + BOSL2 pur.
4. Utilise des chevauchements francs (0.2 mm) dans les \`difference()\` et \`union()\` pour garantir 0 erreur CGAL.`;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '15mb' }));

  // AI-assisted OpenSCAD + BOSL2 generation, modification, and multimodal reverse engineering
  app.post('/api/ai/generate-scad', async (req: Request, res: Response) => {
    const {
      prompt,
      currentCode,
      fileName,
      compileError,
      mode,
      images,
      geometryReport,
      assets,
    } = (req.body ?? {}) as {
      prompt?: unknown;
      currentCode?: unknown;
      fileName?: unknown;
      compileError?: unknown;
      mode?: unknown;
      images?: unknown;
      geometryReport?: unknown;
      assets?: unknown;
    };

    const isReverseMode = mode === 'reverse' && geometryReport && typeof geometryReport === 'object';

    if (!isReverseMode && (typeof prompt !== 'string' || prompt.trim().length < 3)) {
      res.status(400).json({ error: 'Décrivez la pièce ou la modification souhaitée (minimum 3 caractères).' });
      return;
    }
    const safePrompt = typeof prompt === 'string' ? prompt.trim().slice(0, 6000) : '';
    const safeCurrentCode = typeof currentCode === 'string' ? currentCode.slice(0, 80000) : '';
    const safeFileName = typeof fileName === 'string' ? fileName.slice(0, 100) : 'modele.scad';
    const safeCompileError = typeof compileError === 'string' ? compileError.slice(0, 4000) : '';

    // Decode optional STL assets (capped at 8 MB total) for server-side verification of import("...")
    const serverAssets: ServerAssetFile[] = [];
    if (Array.isArray(assets)) {
      let totalAssetBytes = 0;
      for (const item of assets.slice(0, 4)) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as { name?: unknown }).name === 'string' &&
          typeof (item as { stlBase64?: unknown }).stlBase64 === 'string'
        ) {
          const rawBuf = Buffer.from((item as { stlBase64: string }).stlBase64, 'base64');
          totalAssetBytes += rawBuf.byteLength;
          if (totalAssetBytes <= 8 * 1024 * 1024) {
            serverAssets.push({
              name: (item as { name: string }).name,
              bytes: new Uint8Array(rawBuf),
            });
          }
        }
      }
    }

    // Parse optional rendered PNG snapshots for multimodal reverse engineering
    const imageParts: Part[] = [];
    if (isReverseMode && Array.isArray(images)) {
      for (const img of images.slice(0, 4)) {
        if (
          img &&
          typeof img === 'object' &&
          typeof (img as SnapshotImageInput).dataUrl === 'string'
        ) {
          const match = (img as SnapshotImageInput).dataUrl.match(
            /^data:(image\/png|image\/jpeg);base64,([A-Za-z0-9+/=]+)$/,
          );
          if (match && match[2].length < 2_500_000) {
            if (typeof (img as SnapshotImageInput).label === 'string') {
              imageParts.push({ text: (img as SnapshotImageInput).label.slice(0, 140) });
            }
            imageParts.push({
              inlineData: {
                mimeType: match[1],
                data: match[2],
              },
            });
          }
        }
      }
    }

    try {
      const ai = createGeminiClient();
      let initialContents: string | { parts: Part[] };
      let thinkingLevel = ThinkingLevel.MEDIUM;

      if (isReverseMode) {
        const report = geometryReport as ReverseGeometryReportInput;
        const textPrompt = buildReverseEngineeringPrompt(report, safePrompt);
        initialContents =
          imageParts.length > 0
            ? { parts: [...imageParts, { text: textPrompt }] }
            : textPrompt;
        thinkingLevel = ThinkingLevel.HIGH;
      } else if (safeCurrentCode.trim()) {
        initialContents = safeCompileError.trim()
          ? `Fichier actif : ${safeFileName}\n\nScript OpenSCAD actuel (qui échoue à la compilation) :\n\`\`\`openscad\n${safeCurrentCode}\n\`\`\`\n\nErreur exacte du compilateur OpenSCAD/BOSL2 :\n${safeCompileError}\n\nDemande utilisateur :\n${safePrompt}\n\nCorrige le script pour qu'il compile sans erreur tout en conservant l'intention mécanique.`
          : `Fichier actif : ${safeFileName}\n\nScript OpenSCAD actuel :\n\`\`\`openscad\n${safeCurrentCode}\n\`\`\`\n\nDemande utilisateur :\n${safePrompt}`;
      } else {
        initialContents = `Fichier actif : ${safeFileName}\n\nCrée un nouveau modèle OpenSCAD paramétrique avec BOSL2 répondant à cette demande :\n${safePrompt}`;
      }

      let candidate = await callGeminiScad(ai, initialContents, thinkingLevel);

      // Skip server-side verification only in non-reverse mode if script uses import("...") without matching asset payload (e.g. >8MB mesh)
      const importMatch = candidate.scadCode.match(/import\s*\(\s*"([^"]+)"/);
      const missingAssetOnServer =
        !isReverseMode &&
        Boolean(importMatch) &&
        !serverAssets.some((a) => a.name === importMatch![1]);

      const checkCandidate = async (codeToTest: string) => {
        if (isReverseMode && /\bimport\s*\(/i.test(codeToTest)) {
          return {
            ok: false,
            error:
              'Le reverse engineering doit reconstruire la pièce en primitives OpenSCAD + BOSL2 pures, sans utiliser import().',
            logs: [] as string[],
          };
        }
        return verifyOpenScadWithBosl2(codeToTest, serverAssets);
      };

      let repairAttempts = 0;
      if (!missingAssetOnServer) {
        let verification = await checkCandidate(candidate.scadCode);

        while (!verification.ok && repairAttempts < 2) {
          repairAttempts++;
          const repairText = `Le script OpenSCAD + BOSL2 ci-dessous a échoué lors de la compilation OpenSCAD WebAssembly.

Demande initiale :
${safePrompt || (isReverseMode ? 'Reverse engineering paramétrique du maillage 3D fourni.' : '')}

Script en erreur :
\`\`\`openscad
${candidate.scadCode}
\`\`\`

Erreur exacte renvoyée par OpenSCAD :
${verification.error ?? 'Erreur inconnue'}

Extraits du journal de compilation :
${verification.logs.slice(-12).join('\n')}

Corrige ce script pour qu'il compile proprement avec \`include <BOSL2/std.scad>\` (et les éventuels sous-modules BOSL2 nécessaires), sans utiliser simultanément \`rounding\` et \`chamfer\` sur \`cuboid()\`, sans faces coplanaires provoquant d'assertion CGAL, et en générant un solide 3D valide posé sur Z=0.${isReverseMode ? " N'utilise JAMAIS import()." : ''}`;

          const repairContents =
            isReverseMode && imageParts.length > 0
              ? { parts: [...imageParts, { text: repairText }] }
              : repairText;

          candidate = await callGeminiScad(ai, repairContents, thinkingLevel);
          verification = await checkCandidate(candidate.scadCode);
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
      }

      res.json({
        scadCode: candidate.scadCode,
        summary: candidate.summary,
        printNotes: candidate.printNotes,
        verified: !missingAssetOnServer,
        repairAttempts,
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Erreur lors de la génération IA.';
      if (/503|UNAVAILABLE|high demand/i.test(rawMsg)) {
        res.status(503).json({
          error:
            'Le service Gemini est temporairement surchargé (erreur 503). Patientez quelques secondes puis relancez.',
        });
        return;
      }
      if (/429|RESOURCE_EXHAUSTED/i.test(rawMsg)) {
        res.status(429).json({
          error:
            'Quota Gemini temporairement atteint (erreur 429). Patientez un instant avant de réessayer.',
        });
        return;
      }
      const status = rawMsg.includes('GEMINI_API_KEY') ? 503 : 500;
      res.status(status).json({ error: rawMsg });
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
