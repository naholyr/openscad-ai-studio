import 'dotenv/config';
import crypto from 'crypto';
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

interface ReverseBox2DInput {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  w: number;
  d: number;
  cx: number;
  cy: number;
}

interface ReverseCavitySummaryInput {
  bounds: ReverseBox2DInput;
  areaMm2: number;
  isRectangular: boolean;
  hasCurves: boolean;
  contour?: Array<[number, number]>;
}

interface ReverseTierSummaryInput {
  index: number;
  zStart: number;
  zEnd: number;
  height: number;
  outerBounds: ReverseBox2DInput;
  solidBoxes: ReverseBox2DInput[];
  cavities: ReverseCavitySummaryInput[];
  outerContours?: Array<Array<[number, number]>>;
}

interface ReverseVoxelSignatureInput {
  dims: [number, number, number];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  filledCount: number;
  bitsBase64: string;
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
  tiers?: ReverseTierSummaryInput[];
  voxelSignature?: ReverseVoxelSignatureInput;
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
  stlBytes?: Uint8Array;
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
    let stlBytes: Uint8Array;
    try {
      const raw = inst.FS.readFile('/output.stl', { encoding: 'binary' }) as Uint8Array;
      stlBytes = new Uint8Array(raw);
    } catch {
      return {
        ok: false,
        error: 'Aucune géométrie 3D produite (le script ne génère aucun solide top-level).',
        logs,
      };
    }
    if (!stlBytes || stlBytes.byteLength < 20) {
      return {
        ok: false,
        error: 'Le maillage généré est vide (0 triangle).',
        logs,
      };
    }
    return { ok: true, logs, stlBytes };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Erreur de vérification OpenSCAD.',
      logs,
    };
  }
}

interface ParsedStlStats {
  triCoords: Float32Array;
  triCount: number;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  dimensions: [number, number, number];
  volumeCm3: number;
  signedVol6: number;
  surfaceAreaCm2: number;
}

function parseStlBytes(stlBytes: Uint8Array): ParsedStlStats {
  const headText = Buffer.from(stlBytes.subarray(0, Math.min(512, stlBytes.byteLength))).toString(
    'utf8',
  );
  const looksAscii =
    /^\s*solid\b/i.test(headText) &&
    /facet\s+normal/i.test(headText) &&
    /vertex\s+/i.test(headText);

  let triCoords: Float32Array;
  let triCount = 0;

  if (looksAscii) {
    const text = Buffer.from(stlBytes).toString('utf8');
    const vertexMatches = text.matchAll(
      /vertex\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/g,
    );
    const nums: number[] = [];
    for (const m of vertexMatches) {
      nums.push(Number(m[1]), Number(m[2]), Number(m[3]));
    }
    triCount = Math.floor(nums.length / 9);
    triCoords = new Float32Array(nums.slice(0, triCount * 9));
  } else if (stlBytes.byteLength >= 84) {
    const dv = new DataView(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
    const declared = dv.getUint32(80, true);
    const maxPossible = Math.floor((stlBytes.byteLength - 84) / 50);
    triCount = Math.min(declared, maxPossible);
    triCoords = new Float32Array(triCount * 9);
    let off = 84;
    for (let t = 0; t < triCount; t++) {
      for (let v = 0; v < 3; v++) {
        const vOff = off + 12 + v * 12;
        const dst = t * 9 + v * 3;
        triCoords[dst] = dv.getFloat32(vOff, true);
        triCoords[dst + 1] = dv.getFloat32(vOff + 4, true);
        triCoords[dst + 2] = dv.getFloat32(vOff + 8, true);
      }
      off += 50;
    }
  } else {
    triCoords = new Float32Array(0);
  }

  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  let signedVol6 = 0;
  let totalArea2 = 0;

  for (let t = 0; t < triCount; t++) {
    const b = t * 9;
    const x0 = triCoords[b],
      y0 = triCoords[b + 1],
      z0 = triCoords[b + 2];
    const x1 = triCoords[b + 3],
      y1 = triCoords[b + 4],
      z1 = triCoords[b + 5];
    const x2 = triCoords[b + 6],
      y2 = triCoords[b + 7],
      z2 = triCoords[b + 8];

    minX = Math.min(minX, x0, x1, x2);
    minY = Math.min(minY, y0, y1, y2);
    minZ = Math.min(minZ, z0, z1, z2);
    maxX = Math.max(maxX, x0, x1, x2);
    maxY = Math.max(maxY, y0, y1, y2);
    maxZ = Math.max(maxZ, z0, z1, z2);

    const ax = x1 - x0,
      ay = y1 - y0,
      az = z1 - z0;
    const bx = x2 - x0,
      by = y2 - y0,
      bz = z2 - z0;
    const cx = ay * bz - az * by;
    const cy = az * bx - ax * bz;
    const cz = ax * by - ay * bx;
    totalArea2 += Math.sqrt(cx * cx + cy * cy + cz * cz);

    const p1xp2x = y1 * z2 - z1 * y2;
    const p1xp2y = z1 * x2 - x1 * z2;
    const p1xp2z = x1 * y2 - y1 * x2;
    signedVol6 += x0 * p1xp2x + y0 * p1xp2y + z0 * p1xp2z;
  }

  if (triCount === 0 || !Number.isFinite(minX)) {
    return {
      triCoords,
      triCount: 0,
      boundsMin: [0, 0, 0],
      boundsMax: [0, 0, 0],
      dimensions: [0, 0, 0],
      volumeCm3: 0,
      signedVol6: 0,
      surfaceAreaCm2: 0,
    };
  }

  return {
    triCoords,
    triCount,
    boundsMin: [minX, minY, minZ],
    boundsMax: [maxX, maxY, maxZ],
    dimensions: [maxX - minX, maxY - minY, maxZ - minZ],
    volumeCm3: Math.abs(signedVol6) / 6000,
    signedVol6,
    surfaceAreaCm2: totalArea2 / 200,
  };
}

function voxelizeTrianglesInBounds(
  triCoords: Float32Array,
  triCount: number,
  dims: [number, number, number],
  boundsMin: [number, number, number],
  boundsMax: [number, number, number],
  expectedVolCm3?: number,
  orientSign = 1,
): Uint8Array {
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz;
  if (triCount === 0 || total === 0) {
    return new Uint8Array(total);
  }

  const span: [number, number, number] = [
    Math.max(0.1, boundsMax[0] - boundsMin[0]),
    Math.max(0.1, boundsMax[1] - boundsMin[1]),
    Math.max(0.1, boundsMax[2] - boundsMin[2]),
  ];
  const cell: [number, number, number] = [span[0] / nx, span[1] / ny, span[2] / nz];
  const votesSigned = new Uint8Array(total);
  const votesParity = new Uint8Array(total);

  // Cast spatial-bucketed rays along all 3 orthogonal axes (X, Y, Z) with sub-pixel jitter
  // so coplanar walls, open edges, or tiny slivers on one axis are outvoted 2-to-1.
  const castAxisRays = (axis: 0 | 1 | 2) => {
    const uAxis = ((axis + 1) % 3) as 0 | 1 | 2;
    const vAxis = ((axis + 2) % 3) as 0 | 1 | 2;
    const nR = dims[axis];
    const nU = dims[uAxis];
    const nV = dims[vAxis];
    const minR = boundsMin[axis];
    const minU = boundsMin[uAxis];
    const minV = boundsMin[vAxis];
    const cellR = cell[axis];
    const cellU = cell[uAxis];
    const cellV = cell[vAxis];

    const buckets: number[][] = Array.from({ length: nU * nV }, () => []);
    for (let t = 0; t < triCount; t++) {
      const b = t * 9;
      const u0 = triCoords[b + uAxis],
        v0 = triCoords[b + vAxis];
      const u1 = triCoords[b + 3 + uAxis],
        v1 = triCoords[b + 3 + vAxis];
      const u2 = triCoords[b + 6 + uAxis],
        v2 = triCoords[b + 6 + vAxis];

      const area2 = (u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0);
      if (Math.abs(area2) < 1e-10) continue;

      const uMin = Math.min(u0, u1, u2);
      const uMax = Math.max(u0, u1, u2);
      const vMin = Math.min(v0, v1, v2);
      const vMax = Math.max(v0, v1, v2);

      const iu0 = Math.max(0, Math.floor((uMin - minU) / cellU - 0.55));
      const iu1 = Math.min(nU - 1, Math.ceil((uMax - minU) / cellU - 0.45));
      const iv0 = Math.max(0, Math.floor((vMin - minV) / cellV - 0.55));
      const iv1 = Math.min(nV - 1, Math.ceil((vMax - minV) / cellV - 0.45));
      for (let iv = iv0; iv <= iv1; iv++) {
        const rowOff = iv * nU;
        for (let iu = iu0; iu <= iu1; iu++) {
          buckets[rowOff + iu].push(t);
        }
      }
    }

    const hits: Array<{ r: number; delta: number }> = [];
    for (let iv = 0; iv < nV; iv++) {
      const qv = minV + (iv + 0.50137) * cellV;
      for (let iu = 0; iu < nU; iu++) {
        const tris = buckets[iv * nU + iu];
        if (tris.length === 0) continue;
        const qu = minU + (iu + 0.49813) * cellU;
        hits.length = 0;

        for (let ti = 0; ti < tris.length; ti++) {
          const b = tris[ti] * 9;
          const u0 = triCoords[b + uAxis],
            v0 = triCoords[b + vAxis];
          const u1 = triCoords[b + 3 + uAxis],
            v1 = triCoords[b + 3 + vAxis];
          const u2 = triCoords[b + 6 + uAxis],
            v2 = triCoords[b + 6 + vAxis];

          const area2 = (u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0);
          if (Math.abs(area2) < 1e-10) continue;

          const e0 = (u1 - qu) * (v2 - qv) - (v1 - qv) * (u2 - qu);
          const e1 = (u2 - qu) * (v0 - qv) - (v2 - qv) * (u0 - qu);
          const e2 = (u0 - qu) * (v1 - qv) - (v0 - qv) * (u1 - qu);
          if (area2 > 0 ? e0 < 0 || e1 < 0 || e2 < 0 : e0 > 0 || e1 > 0 || e2 > 0) continue;

          const r0 = triCoords[b + axis];
          const r1 = triCoords[b + 3 + axis];
          const r2 = triCoords[b + 6 + axis];
          const rHit = (e0 * r0 + e1 * r1 + e2 * r2) / area2;
          const delta = area2 * orientSign < 0 ? 1 : -1;
          hits.push({ r: rHit, delta });
        }

        if (hits.length === 0) continue;
        hits.sort((a, b) => a.r - b.r);

        let winding = 0;
        let parity = 0;
        let hIdx = 0;
        for (let ir = 0; ir < nR; ir++) {
          const qr = minR + (ir + 0.5) * cellR;
          while (hIdx < hits.length && hits[hIdx].r < qr) {
            winding += hits[hIdx].delta;
            parity ^= 1;
            hIdx++;
          }
          if (winding > 0 || parity === 1) {
            const idx =
              axis === 0
                ? iv * nx * ny + iu * nx + ir
                : axis === 1
                  ? iu * nx * ny + ir * nx + iv
                  : ir * nx * ny + iv * nx + iu;
            if (winding > 0) votesSigned[idx]++;
            if (parity === 1) votesParity[idx]++;
          }
        }
      }
    }
  };

  castAxisRays(0);
  castAxisRays(1);
  castAxisRays(2);

  const bitsSigned = new Uint8Array(total);
  const bitsParity = new Uint8Array(total);
  let countSigned = 0;
  let countParity = 0;
  for (let i = 0; i < total; i++) {
    if (votesSigned[i] >= 2) {
      bitsSigned[i] = 1;
      countSigned++;
    }
    if (votesParity[i] >= 2) {
      bitsParity[i] = 1;
      countParity++;
    }
  }

  if (orientSign === 0) {
    return bitsParity;
  }

  if (expectedVolCm3 !== undefined && expectedVolCm3 > 0.05) {
    const voxelVolCm3 = (cell[0] * cell[1] * cell[2]) / 1000;
    const volSigned = countSigned * voxelVolCm3;
    const volParity = countParity * voxelVolCm3;
    return Math.abs(volSigned - expectedVolCm3) <=
      Math.abs(volParity - expectedVolCm3) + expectedVolCm3 * 0.04
      ? bitsSigned
      : bitsParity;
  }

  return countSigned > 0 ? bitsSigned : bitsParity;
}

interface FidelityReport {
  ok: boolean;
  iouPct: number;
  volumeRatioPct: number;
  genDimensions: [number, number, number];
  genVolumeCm3: number;
  maxDimDiffMm: number;
  missingRegions: string[];
  extraRegions: string[];
  summaryText: string;
}

function evaluateReverseFidelity(
  report: ReverseGeometryReportInput,
  stlBytes: Uint8Array,
): FidelityReport {
  const gen = parseStlBytes(stlBytes);
  const srcDims = report.dimensions;
  const dimDiffs = [
    Math.abs(gen.dimensions[0] - srcDims[0]),
    Math.abs(gen.dimensions[1] - srcDims[1]),
    Math.abs(gen.dimensions[2] - srcDims[2]),
  ];
  const maxDimDiffMm = Number(Math.max(...dimDiffs).toFixed(2));
  const volumeRatioPct =
    report.volumeCm3 > 0.01 ? Number(((gen.volumeCm3 / report.volumeCm3) * 100).toFixed(1)) : 100;

  let iouPct = volumeRatioPct > 0 ? Math.min(100, Math.round(Math.min(volumeRatioPct, 10000 / Math.max(100, volumeRatioPct)))) : 0;
  const missingRegions: string[] = [];
  const extraRegions: string[] = [];

  const sig = report.voxelSignature;
  if (sig && sig.bitsBase64 && sig.filledCount > 0 && gen.triCount > 0) {
    const [nx, ny, nz] = sig.dims;
    const totalVoxels = nx * ny * nz;
    const packed = Buffer.from(sig.bitsBase64, 'base64');
    const srcBits = new Uint8Array(totalVoxels);
    for (let i = 0; i < totalVoxels; i++) {
      srcBits[i] = (packed[i >> 3] >> (i & 7)) & 1;
    }

    const genBits = voxelizeTrianglesInBounds(
      gen.triCoords,
      gen.triCount,
      [nx, ny, nz],
      sig.boundsMin,
      sig.boundsMax,
      gen.volumeCm3,
      Math.abs(gen.signedVol6) > 0.01 ? (gen.signedVol6 >= 0 ? 1 : -1) : 0,
    );

    let inter = 0;
    let union = 0;
    const bMin = sig.boundsMin;
    const bMax = sig.boundsMax;
    const spanX = bMax[0] - bMin[0];
    const spanY = bMax[1] - bMin[1];
    const spanZ = bMax[2] - bMin[2];

    // Divide bounding box into 3x3x2 spatial buckets to report exact regions with missing/extra geometry
    const bxCount = 3,
      byCount = 3,
      bzCount = 2;
    const missingBucket = new Int32Array(bxCount * byCount * bzCount);
    const extraBucket = new Int32Array(bxCount * byCount * bzCount);
    const srcBucket = new Int32Array(bxCount * byCount * bzCount);

    for (let iz = 0; iz < nz; iz++) {
      const bz = Math.min(bzCount - 1, Math.floor((iz / nz) * bzCount));
      for (let iy = 0; iy < ny; iy++) {
        const by = Math.min(byCount - 1, Math.floor((iy / ny) * byCount));
        for (let ix = 0; ix < nx; ix++) {
          const bx = Math.min(bxCount - 1, Math.floor((ix / nx) * bxCount));
          const idx = iz * nx * ny + iy * nx + ix;
          const s = srcBits[idx];
          const g = genBits[idx];
          if (s && g) inter++;
          if (s || g) union++;
          const bIdx = (bz * byCount + by) * bxCount + bx;
          if (s) srcBucket[bIdx]++;
          if (s && !g) missingBucket[bIdx]++;
          if (!s && g) extraBucket[bIdx]++;
        }
      }
    }

    iouPct = union > 0 ? Number(((inter / union) * 100).toFixed(1)) : 0;

    // Penalize IoU if generated geometry extends substantially outside source bounding box
    if (volumeRatioPct > 115 && iouPct > 0) {
      const outPenalty = Math.min(1, 100 / volumeRatioPct);
      iouPct = Number((iouPct * (0.4 + 0.6 * outPenalty)).toFixed(1));
    }

    const formatBucket = (bx: number, by: number, bz: number) => {
      const x0 = (bMin[0] + (bx / bxCount) * spanX).toFixed(0);
      const x1 = (bMin[0] + ((bx + 1) / bxCount) * spanX).toFixed(0);
      const y0 = (bMin[1] + (by / byCount) * spanY).toFixed(0);
      const y1 = (bMin[1] + ((by + 1) / byCount) * spanY).toFixed(0);
      const z0 = (0 + (bz / bzCount) * spanZ).toFixed(0);
      const z1 = (0 + ((bz + 1) / bzCount) * spanZ).toFixed(0);
      return `X[${x0}..${x1}], Y[${y0}..${y1}], Z[${z0}..${z1}] mm`;
    };

    const missList: Array<{ label: string; count: number }> = [];
    const extList: Array<{ label: string; count: number }> = [];
    for (let bz = 0; bz < bzCount; bz++) {
      for (let by = 0; by < byCount; by++) {
        for (let bx = 0; bx < bxCount; bx++) {
          const bIdx = (bz * byCount + by) * bxCount + bx;
          if (missingBucket[bIdx] >= 25 && missingBucket[bIdx] > srcBucket[bIdx] * 0.25) {
            missList.push({ label: formatBucket(bx, by, bz), count: missingBucket[bIdx] });
          }
          if (extraBucket[bIdx] >= 35) {
            extList.push({ label: formatBucket(bx, by, bz), count: extraBucket[bIdx] });
          }
        }
      }
    }
    missList.sort((a, b) => b.count - a.count);
    extList.sort((a, b) => b.count - a.count);
    missingRegions.push(...missList.slice(0, 5).map((m) => m.label));
    extraRegions.push(...extList.slice(0, 4).map((e) => e.label));
  }

  const hasComplexStructure =
    (report.tiers?.length ?? 0) > 1 ||
    (report.tiers ?? []).some((t) => t.cavities.length > 0 || t.solidBoxes.length > 2);

  const ok = hasComplexStructure
    ? iouPct >= 70 && volumeRatioPct >= 65 && volumeRatioPct <= 145 && maxDimDiffMm <= 4
    : iouPct >= 62 && volumeRatioPct >= 60 && volumeRatioPct <= 155 && maxDimDiffMm <= 5;

  const summaryText = `IoU 3D = ${iouPct}% · Volume généré = ${gen.volumeCm3.toFixed(2)} cm³ vs source ${report.volumeCm3} cm³ (${volumeRatioPct}%) · Dimensions générées = ${gen.dimensions.map((v) => v.toFixed(1)).join('×')} mm (écart max ${maxDimDiffMm} mm)`;

  return {
    ok,
    iouPct,
    volumeRatioPct,
    genDimensions: [
      Number(gen.dimensions[0].toFixed(2)),
      Number(gen.dimensions[1].toFixed(2)),
      Number(gen.dimensions[2].toFixed(2)),
    ],
    genVolumeCm3: Number(gen.volumeCm3.toFixed(2)),
    maxDimDiffMm,
    missingRegions,
    extraRegions,
    summaryText,
  };
}

interface DiffZoneSummaryServer {
  id: number;
  label: string;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  dimensions: [number, number, number];
  center: [number, number, number];
  volumeCm3: number;
  voxelCount: number;
}

interface BooleanDiffControlResult {
  method: 'openscad_cgal' | 'voxel_fallback';
  hasDeviations: boolean;
  missingVolumeCm3: number;
  missingPct: number;
  extraVolumeCm3: number;
  extraPct: number;
  missingZones: DiffZoneSummaryServer[];
  extraZones: DiffZoneSummaryServer[];
  missingStlBase64?: string;
  extraStlBase64?: string;
  generatedStlBase64?: string;
  generatedBoundsMin?: [number, number, number];
  generatedBoundsMax?: [number, number, number];
  generatedDimensions?: [number, number, number];
  generatedVolumeCm3?: number;
  regressedFromCm3?: number;
}

function voxelMaskToBinaryStlBytes(
  mask: Uint8Array,
  dims: [number, number, number],
  boundsMin: [number, number, number],
  boundsMax: [number, number, number],
): Uint8Array {
  const [nx, ny, nz] = dims;
  const dx = (boundsMax[0] - boundsMin[0]) / nx;
  const dy = (boundsMax[1] - boundsMin[1]) / ny;
  const dz = (boundsMax[2] - boundsMin[2]) / nz;

  const isSet = (ix: number, iy: number, iz: number) => {
    if (ix < 0 || iy < 0 || iz < 0 || ix >= nx || iy >= ny || iz >= nz) return false;
    return mask[iz * nx * ny + iy * nx + ix] === 1;
  };

  // Emit only exposed boundary quads (2 triangles per face) so mesh is compact and clean
  const tris: number[] = [];
  const pushTri = (
    nxv: number,
    nyv: number,
    nzv: number,
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    cx: number,
    cy: number,
    cz: number,
  ) => {
    tris.push(nxv, nyv, nzv, ax, ay, az, bx, by, bz, cx, cy, cz);
  };

  for (let iz = 0; iz < nz; iz++) {
    const z0 = boundsMin[2] + iz * dz;
    const z1 = z0 + dz;
    for (let iy = 0; iy < ny; iy++) {
      const y0 = boundsMin[1] + iy * dy;
      const y1 = y0 + dy;
      for (let ix = 0; ix < nx; ix++) {
        if (!isSet(ix, iy, iz)) continue;
        const x0 = boundsMin[0] + ix * dx;
        const x1 = x0 + dx;

        if (!isSet(ix - 1, iy, iz)) {
          pushTri(-1, 0, 0, x0, y0, z0, x0, y0, z1, x0, y1, z1);
          pushTri(-1, 0, 0, x0, y0, z0, x0, y1, z1, x0, y1, z0);
        }
        if (!isSet(ix + 1, iy, iz)) {
          pushTri(1, 0, 0, x1, y0, z0, x1, y1, z1, x1, y0, z1);
          pushTri(1, 0, 0, x1, y0, z0, x1, y1, z0, x1, y1, z1);
        }
        if (!isSet(ix, iy - 1, iz)) {
          pushTri(0, -1, 0, x0, y0, z0, x1, y0, z1, x0, y0, z1);
          pushTri(0, -1, 0, x0, y0, z0, x1, y0, z0, x1, y0, z1);
        }
        if (!isSet(ix, iy + 1, iz)) {
          pushTri(0, 1, 0, x0, y1, z0, x0, y1, z1, x1, y1, z1);
          pushTri(0, 1, 0, x0, y1, z0, x1, y1, z1, x1, y1, z0);
        }
        if (!isSet(ix, iy, iz - 1)) {
          pushTri(0, 0, -1, x0, y0, z0, x1, y1, z0, x0, y1, z0);
          pushTri(0, 0, -1, x0, y0, z0, x1, y0, z0, x1, y1, z0);
        }
        if (!isSet(ix, iy, iz + 1)) {
          pushTri(0, 0, 1, x0, y0, z1, x0, y1, z1, x1, y1, z1);
          pushTri(0, 0, 1, x0, y0, z1, x1, y1, z1, x1, y0, z1);
        }
      }
    }
  }

  const triCount = tris.length / 12;
  const buf = new ArrayBuffer(84 + triCount * 50);
  const view = new DataView(buf);
  view.setUint32(80, triCount, true);
  let off = 84;
  for (let t = 0; t < triCount; t++) {
    const b = t * 12;
    for (let k = 0; k < 12; k++) {
      view.setFloat32(off + k * 4, tris[b + k], true);
    }
    off += 50;
  }
  return new Uint8Array(buf);
}

function extractDiffClusters(
  diffBits: Uint8Array,
  otherBits: Uint8Array,
  dims: [number, number, number],
  boundsMin: [number, number, number],
  boundsMax: [number, number, number],
): { zones: DiffZoneSummaryServer[]; significantMask: Uint8Array; volumeCm3: number } {
  const [nx, ny, nz] = dims;
  const dx = (boundsMax[0] - boundsMin[0]) / nx;
  const dy = (boundsMax[1] - boundsMin[1]) / ny;
  const dz = (boundsMax[2] - boundsMin[2]) / nz;
  const voxelVolCm3 = (dx * dy * dz) / 1000;

  const total = nx * ny * nz;
  const visited = new Uint8Array(total);
  const significantMask = new Uint8Array(total);
  const clusters: DiffZoneSummaryServer[] = [];
  let totalSigVoxels = 0;

  const queue = new Int32Array(total);
  const touchesOther = (ix: number, iy: number, iz: number): boolean => {
    const dirs = [
      [-1, 0, 0],
      [1, 0, 0],
      [0, -1, 0],
      [0, 1, 0],
      [0, 0, -1],
      [0, 0, 1],
    ];
    for (const [ox, oy, oz] of dirs) {
      const kx = ix + ox;
      const ky = iy + oy;
      const kz = iz + oz;
      if (kx >= 0 && ky >= 0 && kz >= 0 && kx < nx && ky < ny && kz < nz) {
        if (otherBits[kz * nx * ny + ky * nx + kx] === 1) return true;
      }
    }
    return false;
  };

  for (let start = 0; start < total; start++) {
    if (diffBits[start] !== 1 || visited[start] === 1) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;

    const members: number[] = [];
    let coreVoxels = 0;
    let minIx = nx,
      minIy = ny,
      minIz = nz;
    let maxIx = -1,
      maxIy = -1,
      maxIz = -1;

    while (head < tail) {
      const cur = queue[head++];
      members.push(cur);
      const iz = Math.floor(cur / (nx * ny));
      const rem = cur - iz * nx * ny;
      const iy = Math.floor(rem / nx);
      const ix = rem - iy * nx;

      if (!touchesOther(ix, iy, iz)) coreVoxels++;
      if (ix < minIx) minIx = ix;
      if (ix > maxIx) maxIx = ix;
      if (iy < minIy) minIy = iy;
      if (iy > maxIy) maxIy = iy;
      if (iz < minIz) minIz = iz;
      if (iz > maxIz) maxIz = iz;

      const neighbors: Array<[number, number, number]> = [
        [ix - 1, iy, iz],
        [ix + 1, iy, iz],
        [ix, iy - 1, iz],
        [ix, iy + 1, iz],
        [ix, iy, iz - 1],
        [ix, iy, iz + 1],
      ];
      for (const [kx, ky, kz] of neighbors) {
        if (kx < 0 || ky < 0 || kz < 0 || kx >= nx || ky >= ny || kz >= nz) continue;
        const nIdx = kz * nx * ny + ky * nx + kx;
        if (diffBits[nIdx] === 1 && visited[nIdx] === 0) {
          visited[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      }
    }

    const x0 = boundsMin[0] + minIx * dx;
    const x1 = boundsMin[0] + (maxIx + 1) * dx;
    const y0 = boundsMin[1] + minIy * dy;
    const y1 = boundsMin[1] + (maxIy + 1) * dy;
    const z0 = boundsMin[2] + minIz * dz;
    const z1 = boundsMin[2] + (maxIz + 1) * dz;
    const w = x1 - x0;
    const d = y1 - y0;
    const h = z1 - z0;
    const vol = members.length * voxelVolCm3;
    const maxSpan = Math.max(w, d, h);

    // Filter out negligible 1-voxel surface tessellation noise while keeping real lips/bosses/steps
    const isSignificant =
      (coreVoxels >= 2 && members.length >= 6) ||
      members.length >= 12 ||
      vol >= 0.08 ||
      (maxSpan >= 6.0 && members.length >= 6);

    if (!isSignificant) continue;

    for (const m of members) {
      significantMask[m] = 1;
    }
    totalSigVoxels += members.length;

    const bMin: [number, number, number] = [
      Number(x0.toFixed(1)),
      Number(y0.toFixed(1)),
      Number(z0.toFixed(1)),
    ];
    const bMax: [number, number, number] = [
      Number(x1.toFixed(1)),
      Number(y1.toFixed(1)),
      Number(z1.toFixed(1)),
    ];
    const dimensions: [number, number, number] = [
      Number(w.toFixed(1)),
      Number(d.toFixed(1)),
      Number(h.toFixed(1)),
    ];
    const center: [number, number, number] = [
      Number(((x0 + x1) * 0.5).toFixed(1)),
      Number(((y0 + y1) * 0.5).toFixed(1)),
      Number(((z0 + z1) * 0.5).toFixed(1)),
    ];

    clusters.push({
      id: clusters.length + 1,
      label: `X[${bMin[0]}..${bMax[0]}] Y[${bMin[1]}..${bMax[1]}] Z[${bMin[2]}..${bMax[2]}] (${dimensions[0]}×${dimensions[1]}×${dimensions[2]} mm)`,
      boundsMin: bMin,
      boundsMax: bMax,
      dimensions,
      center,
      volumeCm3: Number(vol.toFixed(2)),
      voxelCount: members.length,
    });
  }

  clusters.sort((a, b) => b.volumeCm3 - a.volumeCm3);
  return {
    zones: clusters.slice(0, 8).map((c, idx) => ({ ...c, id: idx + 1 })),
    significantMask,
    volumeCm3: Number((totalSigVoxels * voxelVolCm3).toFixed(2)),
  };
}

async function runSingleOpenScadBooleanDiff(
  scadSnippet: string,
  sourceBytes: Uint8Array,
  generatedBytes: Uint8Array,
): Promise<{ ok: boolean; empty?: boolean; stlBytes?: Uint8Array }> {
  const logs: string[] = [];
  try {
    const openscad = await createOpenSCAD({
      noInitialRun: true,
      print: (line: string) => logs.push(line),
      printErr: (line: string) => logs.push(line),
    });
    const inst = openscad.getInstance();
    inst.FS.writeFile('/source.stl', sourceBytes);
    inst.FS.writeFile('/generated.stl', generatedBytes);
    inst.FS.writeFile('/diff.scad', scadSnippet);
    const rc = inst.callMain(['/diff.scad', '-o', '/diff.stl']);
    const hasCgalErr = logs.some((l) => /ERROR:\s*CGAL error|CGAL error:/i.test(l));
    // Note: openscad-wasm returns exit code 1 with "Current top level object is empty."
    // when a CGAL boolean difference() results in zero remaining geometry (exact match).
    const isEmptyTopLevel =
      !hasCgalErr &&
      logs.some((l) => /Current top level object is empty|No top level geometry to render/i.test(l));
    if (isEmptyTopLevel) {
      return { ok: true, empty: true, stlBytes: new Uint8Array(0) };
    }
    if (rc !== 0 || hasCgalErr) {
      return { ok: false };
    }
    try {
      const raw = inst.FS.readFile('/diff.stl', { encoding: 'binary' }) as Uint8Array;
      const bytes = new Uint8Array(raw);
      if (bytes.byteLength < 90) {
        return { ok: true, empty: true, stlBytes: new Uint8Array(0) };
      }
      const parsed = parseStlBytes(bytes);
      if (parsed.triCount === 0) {
        return { ok: true, empty: true, stlBytes: new Uint8Array(0) };
      }
      return { ok: true, empty: false, stlBytes: bytes };
    } catch {
      return { ok: true, empty: true, stlBytes: new Uint8Array(0) };
    }
  } catch {
    return { ok: false };
  }
}

async function runBooleanDiffControl(
  sourceStlBytes: Uint8Array,
  generatedStlBytes: Uint8Array,
  report: ReverseGeometryReportInput,
): Promise<BooleanDiffControlResult> {
  const srcParsed = parseStlBytes(sourceStlBytes);
  const genParsed = parseStlBytes(generatedStlBytes);

  const unionMin: [number, number, number] = [
    Math.min(srcParsed.boundsMin[0], genParsed.boundsMin[0]) - 0.5,
    Math.min(srcParsed.boundsMin[1], genParsed.boundsMin[1]) - 0.5,
    Math.min(srcParsed.boundsMin[2], genParsed.boundsMin[2]) - 0.5,
  ];
  const unionMax: [number, number, number] = [
    Math.max(srcParsed.boundsMax[0], genParsed.boundsMax[0]) + 0.5,
    Math.max(srcParsed.boundsMax[1], genParsed.boundsMax[1]) + 0.5,
    Math.max(srcParsed.boundsMax[2], genParsed.boundsMax[2]) + 0.5,
  ];

  const dims: [number, number, number] = [84, 84, 42];
  const srcOrient = Math.abs(srcParsed.signedVol6) > 0.01 ? (srcParsed.signedVol6 >= 0 ? 1 : -1) : 0;
  const genOrient = Math.abs(genParsed.signedVol6) > 0.01 ? (genParsed.signedVol6 >= 0 ? 1 : -1) : 0;

  // Attempt true OpenSCAD CGAL difference() first for exact diff STL visuals and volumes
  const [cgalMissing, cgalExtra] = await Promise.all([
    runSingleOpenScadBooleanDiff(
      'difference() { import("source.stl", convexity=6); import("generated.stl", convexity=6); }',
      sourceStlBytes,
      generatedStlBytes,
    ),
    runSingleOpenScadBooleanDiff(
      'difference() { import("generated.stl", convexity=6); import("source.stl", convexity=6); }',
      sourceStlBytes,
      generatedStlBytes,
    ),
  ]);

  const usedCgal = cgalMissing.ok && cgalExtra.ok;
  const srcBits = voxelizeTrianglesInBounds(
    srcParsed.triCoords,
    srcParsed.triCount,
    dims,
    unionMin,
    unionMax,
    srcParsed.volumeCm3,
    srcOrient,
  );
  const genBits = voxelizeTrianglesInBounds(
    genParsed.triCoords,
    genParsed.triCount,
    dims,
    unionMin,
    unionMax,
    genParsed.volumeCm3,
    genOrient,
  );

  const total = dims[0] * dims[1] * dims[2];
  let missingZones: DiffZoneSummaryServer[] = [];
  let extraZones: DiffZoneSummaryServer[] = [];
  let missingVol = 0;
  let extraVol = 0;
  let missingStlBytes: Uint8Array | undefined;
  let extraStlBytes: Uint8Array | undefined;

  if (usedCgal) {
    if (!cgalMissing.empty && cgalMissing.stlBytes && cgalMissing.stlBytes.byteLength > 84) {
      missingStlBytes = cgalMissing.stlBytes;
      const mParsed = parseStlBytes(cgalMissing.stlBytes);
      const mOrient = Math.abs(mParsed.signedVol6) > 0.01 ? (mParsed.signedVol6 >= 0 ? 1 : -1) : 0;
      const mBits = voxelizeTrianglesInBounds(
        mParsed.triCoords,
        mParsed.triCount,
        dims,
        unionMin,
        unionMax,
        mParsed.volumeCm3,
        mOrient,
      );
      const cAnalysis = extractDiffClusters(mBits, genBits, dims, unionMin, unionMax);
      missingZones = cAnalysis.zones;
      missingVol = Number((mParsed.volumeCm3 > 0 ? mParsed.volumeCm3 : cAnalysis.volumeCm3).toFixed(2));
    }

    if (!cgalExtra.empty && cgalExtra.stlBytes && cgalExtra.stlBytes.byteLength > 84) {
      extraStlBytes = cgalExtra.stlBytes;
      const eParsed = parseStlBytes(cgalExtra.stlBytes);
      const eOrient = Math.abs(eParsed.signedVol6) > 0.01 ? (eParsed.signedVol6 >= 0 ? 1 : -1) : 0;
      const eBits = voxelizeTrianglesInBounds(
        eParsed.triCoords,
        eParsed.triCount,
        dims,
        unionMin,
        unionMax,
        eParsed.volumeCm3,
        eOrient,
      );
      const cAnalysis = extractDiffClusters(eBits, srcBits, dims, unionMin, unionMax);
      extraZones = cAnalysis.zones;
      extraVol = Number((eParsed.volumeCm3 > 0 ? eParsed.volumeCm3 : cAnalysis.volumeCm3).toFixed(2));
    }
  } else {
    const missingBits = new Uint8Array(total);
    const extraBits = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      if (srcBits[i] === 1 && genBits[i] === 0) missingBits[i] = 1;
      if (genBits[i] === 1 && srcBits[i] === 0) extraBits[i] = 1;
    }

    const missingAnalysis = extractDiffClusters(missingBits, genBits, dims, unionMin, unionMax);
    const extraAnalysis = extractDiffClusters(extraBits, srcBits, dims, unionMin, unionMax);
    missingZones = missingAnalysis.zones;
    extraZones = extraAnalysis.zones;
    missingVol = missingAnalysis.volumeCm3;
    extraVol = extraAnalysis.volumeCm3;

    if (missingZones.length > 0) {
      missingStlBytes = voxelMaskToBinaryStlBytes(
        missingAnalysis.significantMask,
        dims,
        unionMin,
        unionMax,
      );
    }
    if (extraZones.length > 0) {
      extraStlBytes = voxelMaskToBinaryStlBytes(
        extraAnalysis.significantMask,
        dims,
        unionMin,
        unionMax,
      );
    }
  }

  const baseVol = Math.max(0.1, report.volumeCm3 || srcParsed.volumeCm3);
  const missingPct = Number(((missingVol / baseVol) * 100).toFixed(1));
  const extraPct = Number(((extraVol / baseVol) * 100).toFixed(1));

  const hasDeviations =
    missingZones.length > 0 ||
    extraZones.length > 0 ||
    missingPct >= 1.0 ||
    extraPct >= 1.0;

  const toB64 = (b?: Uint8Array) =>
    b && b.byteLength > 84 && b.byteLength <= 3_000_000
      ? Buffer.from(b).toString('base64')
      : undefined;

  const round3 = (v: [number, number, number]): [number, number, number] => [
    Number(v[0].toFixed(2)),
    Number(v[1].toFixed(2)),
    Number(v[2].toFixed(2)),
  ];

  return {
    method: usedCgal ? 'openscad_cgal' : 'voxel_fallback',
    hasDeviations,
    missingVolumeCm3: missingVol,
    missingPct,
    extraVolumeCm3: extraVol,
    extraPct,
    missingZones,
    extraZones,
    missingStlBase64: toB64(missingStlBytes),
    extraStlBase64: toB64(extraStlBytes),
    generatedStlBase64: toB64(generatedStlBytes),
    generatedBoundsMin: round3(genParsed.boundsMin),
    generatedBoundsMax: round3(genParsed.boundsMax),
    generatedDimensions: round3(genParsed.dimensions),
    generatedVolumeCm3: Number(genParsed.volumeCm3.toFixed(2)),
  };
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

const SYSTEM_INSTRUCTION_CORE = `Tu es un ingénieur senior en CAO mécanique et fabrication additive (impression 3D FDM/SLA), expert en OpenSCAD et en bibliothèque BOSL2.

Règles strictes pour le code OpenSCAD + BOSL2 généré (doit compiler sans erreur dans OpenSCAD 2021/WASM) :
1. Inclus toujours \`include <BOSL2/std.scad>\` en tête du script (et ajoute \`include <BOSL2/gears.scad>\`, \`include <BOSL2/screws.scad>\`, \`include <BOSL2/threading.scad>\` ou \`include <BOSL2/joiners.scad>\` explicitement si tu utilises leurs modules).
2. Déclare TOUS les paramètres clés en haut du script avec la syntaxe Customizer OpenSCAD : \`nom_param = valeur; // [min:step:max]\` (ou \`[opt1, opt2]\`, ou \`true/false\`). N'utilise pas d'expressions ou appels de fonction avant ces paramètres.
3. Pièges BOSL2 & OpenSCAD à ÉVITER absolument :
   - Dans \`cuboid()\`, ne passe JAMAIS simultanément \`rounding\` et \`chamfer\` (assertion fatale \`is_undef(rounding) || is_undef(chamfer)\`).
   - Pour des boîtiers / bacs à parois ou poches multiples, préfère \`linear_extrude(height=h) rect([w, d], rounding=r)\` avec \`difference() { ... }\` et des chevauchements francs (` +
  '`0.2 mm`' +
  `) plutôt que des \`cuboid(..., rounding=...)\` imbriqués, afin d'éviter toute assertion CGAL.
   - \`tag("remove")\` et \`tag("keep")\` ne fonctionnent QUE comme enfants directs/descendants d'un bloc \`diff() { ... }\`. Pour une soustraction multiple propre, \`difference() { ... }\` est très fiable.
   - N'invente pas de paramètres ou modules BOSL2 inexistants : reste sur les primitives éprouvées (\`cuboid\`, \`cyl\`, \`rect\`, \`prismoid\`, \`wedge\`, \`tube\`, \`torus\`, \`rect_tube\`, \`polygon\`, \`linear_extrude\`, \`rotate_extrude\`, \`difference\`, \`union\`, \`diff\`, \`tag\`, \`up\`, \`down\`, \`left\`, \`right\`, \`fwd\`, \`back\`, \`xcopies\`, \`ycopies\`, \`zrot_copies\`, \`grid_copies\`, \`spur_gear\`, \`threaded_rod\`, \`threaded_nut\`).
   - Instancie toujours au moins un solide 3D au niveau racine (ne laisse pas uniquement des définitions \`module\`).
   - Utilise un \`$fn\` raisonnable (24 à 48) et évite \`minkowski()\`.`;

const SYSTEM_INSTRUCTION_JSON_TAIL = `5. Réponds UNIQUEMENT en JSON valide respectant le schéma fourni :
   - \`scadCode\` : le script OpenSCAD complet prêt à compiler (sans balises markdown \`\`\`).
   - \`summary\` : résumé concis en français des choix mécaniques effectués (2-3 phrases).
   - \`printNotes\` : recommandations d'impression concrètes.`;

const SYSTEM_INSTRUCTION_CREATE = `${SYSTEM_INSTRUCTION_CORE}
4. Conception orientée impression 3D (DFM) :
   - Place la pièce à plat sur le plateau : la face inférieure repose à \`Z = 0\` (ex: \`anchor=BOTTOM\` ou \`linear_extrude\`).
   - Utilise les tolérances mécaniques réelles : jeu d'emboîtement \`0.25\` à \`0.35 mm\`, perçages M3 traversants \`3.4 mm\`, inserts laiton M3 \`4.0 mm\`.
${SYSTEM_INSTRUCTION_JSON_TAIL}`;

const SYSTEM_INSTRUCTION_REVERSE = `${SYSTEM_INSTRUCTION_CORE}
4. Fidélité géométrique stricte (reverse engineering / correction différentielle) :
   - Place la pièce à plat sur \`Z = 0\` avec exactement les bornes XY/Z du maillage source.
   - ZÉRO HALLUCINATION : n'ajoute JAMAIS de perçages M3, trous ronds, inserts, nervures, chanfreins ou parois non visibles sur les vues de référence et absents des cotes extraites.
${SYSTEM_INSTRUCTION_JSON_TAIL}`;

interface TokenUsageSummary {
  promptTokens: number;
  thoughtsTokens: number;
  outputTokens: number;
  totalTokens: number;
}

interface GeminiStreamProgress {
  model: string;
  phase: 'connecting' | 'thinking' | 'writing';
  usage: TokenUsageSummary;
  thoughtChars: number;
  outputChars: number;
}

interface GeminiScadResult {
  scadCode: string;
  summary: string;
  printNotes: string;
  modelUsed: string;
  usage: TokenUsageSummary;
}

function emptyUsage(): TokenUsageSummary {
  return { promptTokens: 0, thoughtsTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function addUsage(acc: TokenUsageSummary, add: TokenUsageSummary): TokenUsageSummary {
  return {
    promptTokens: acc.promptTokens + add.promptTokens,
    thoughtsTokens: acc.thoughtsTokens + add.thoughtsTokens,
    outputTokens: acc.outputTokens + add.outputTokens,
    totalTokens: acc.totalTokens + add.totalTokens,
  };
}

function isDailyQuotaError(msg: string): boolean {
  return /GenerateRequestsPerDay|PerDay|free_tier_requests/i.test(msg);
}

function isTransientError(msg: string): boolean {
  return /503|UNAVAILABLE|429|RESOURCE_EXHAUSTED|high demand/i.test(msg);
}

async function callGeminiWithModel(
  ai: GoogleGenAI,
  model: 'gemini-4-hydrogen' | 'gemini-3.5-flash-lite',
  contents: string | { parts: Part[] },
  thinkingLevel: ThinkingLevel,
  systemInstruction: string,
  onStreamProgress?: (progress: GeminiStreamProgress) => void,
): Promise<GeminiScadResult> {
  const buildConfig = (withIncludeThoughts: boolean): Record<string, unknown> => {
    const cfg: Record<string, unknown> = {
      systemInstruction,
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
    };

    // thinkingConfig with MEDIUM/HIGH is supported on gemini-4-hydrogen, not gemini-3.5-flash-lite
    if (model === 'gemini-4-hydrogen') {
      cfg.thinkingConfig = withIncludeThoughts
        ? { thinkingLevel, includeThoughts: true }
        : { thinkingLevel };
    }
    return cfg;
  };

  const runStream = async (withIncludeThoughts: boolean) => {
    const stream = await ai.models.generateContentStream({
      model,
      contents,
      config: buildConfig(withIncludeThoughts),
    });

    let rawText = '';
    let thoughtChars = 0;
    let outputChars = 0;
    let phase: 'connecting' | 'thinking' | 'writing' = 'connecting';
    let promptTokens = 0;
    let thoughtsTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let lastEmitAt = 0;
    let lastEmittedTokens = -1;
    let lastEmittedPhase = '';

    const emitProgress = (force = false) => {
      if (!onStreamProgress) return;
      const now = Date.now();
      const phaseChanged = phase !== lastEmittedPhase;
      const tokenDelta = totalTokens - lastEmittedTokens;
      if (!force && !phaseChanged && tokenDelta < 40 && now - lastEmitAt < 400) {
        return;
      }
      lastEmitAt = now;
      lastEmittedTokens = totalTokens;
      lastEmittedPhase = phase;
      onStreamProgress({
        model,
        phase,
        usage: {
          promptTokens,
          thoughtsTokens,
          outputTokens,
          totalTokens,
        },
        thoughtChars,
        outputChars,
      });
    };

    emitProgress(true);

    for await (const chunk of stream) {
      const parts = chunk.candidates?.[0]?.content?.parts;
      if (Array.isArray(parts) && parts.length > 0) {
        for (const p of parts) {
          const partObj = p as { text?: string; thought?: boolean };
          if (!partObj.text) continue;
          if (partObj.thought) {
            thoughtChars += partObj.text.length;
            if (phase !== 'writing') phase = 'thinking';
          } else {
            rawText += partObj.text;
            outputChars += partObj.text.length;
            phase = 'writing';
          }
        }
      } else if (typeof chunk.text === 'string' && chunk.text.length > 0) {
        rawText += chunk.text;
        outputChars += chunk.text.length;
        phase = 'writing';
      }

      const um = (chunk as {
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          thoughtsTokenCount?: number;
          totalTokenCount?: number;
        };
      }).usageMetadata;

      if (um) {
        promptTokens = Math.max(promptTokens, Number(um.promptTokenCount ?? 0));
        outputTokens = Math.max(outputTokens, Number(um.candidatesTokenCount ?? 0));
        thoughtsTokens = Math.max(thoughtsTokens, Number(um.thoughtsTokenCount ?? 0));
        totalTokens = Math.max(
          totalTokens,
          Number(um.totalTokenCount ?? promptTokens + outputTokens + thoughtsTokens),
        );
      }

      emitProgress(false);
    }

    emitProgress(true);
    return {
      rawText: rawText.trim(),
      usage: {
        promptTokens,
        thoughtsTokens,
        outputTokens,
        totalTokens,
      },
    };
  };

  let streamed: { rawText: string; usage: TokenUsageSummary };
  try {
    streamed = await runStream(model === 'gemini-4-hydrogen');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      model === 'gemini-4-hydrogen' &&
      /includeThoughts|include_thoughts|thinkingConfig|INVALID_ARGUMENT/i.test(msg)
    ) {
      streamed = await runStream(false);
    } else {
      throw err;
    }
  }

  if (!streamed.rawText) {
    throw new Error('Réponse vide du modèle Gemini.');
  }
  const parsed = JSON.parse(streamed.rawText) as {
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
    modelUsed: model,
    usage: streamed.usage,
  };
}

async function callGeminiScad(
  ai: GoogleGenAI,
  contents: string | { parts: Part[] },
  thinkingLevel: ThinkingLevel = ThinkingLevel.MEDIUM,
  systemInstruction: string = SYSTEM_INSTRUCTION_CREATE,
  onModelStatus?: (model: string, note?: string) => void,
  onStreamProgress?: (progress: GeminiStreamProgress) => void,
): Promise<GeminiScadResult> {
  const modelsToTry: Array<'gemini-4-hydrogen' | 'gemini-3.5-flash-lite'> = [
    'gemini-4-hydrogen',
    'gemini-3.5-flash-lite',
  ];

  let lastErr: unknown = null;

  for (const model of modelsToTry) {
    const maxAttempts = model === 'gemini-4-hydrogen' ? 2 : 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        onModelStatus?.(
          model,
          attempt > 0 ? `Nouvelle tentative (${attempt + 1}/${maxAttempts}) sur ${model}…` : undefined,
        );
        return await callGeminiWithModel(
          ai,
          model,
          contents,
          thinkingLevel,
          systemInstruction,
          onStreamProgress,
        );
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);

        // If daily quota is exhausted on this model, immediately switch to fallback model without retrying
        if (isDailyQuotaError(msg)) {
          onModelStatus?.('gemini-3.5-flash-lite', 'Quota journalier atteint, bascule vers gemini-3.5-flash-lite…');
          break;
        }

        if (!isTransientError(msg)) {
          throw err;
        }

        // Progressive backoff on transient 503 / per-minute 429 before next retry or fallback
        if (attempt + 1 < maxAttempts) {
          const delayMs = attempt === 0 ? 1200 : 2500;
          await new Promise((r) => setTimeout(r, delayMs));
        } else if (model === 'gemini-4-hydrogen') {
          onModelStatus?.('gemini-3.5-flash-lite', 'gemini-4-hydrogen surchargé, bascule vers gemini-3.5-flash-lite…');
        }
      }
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

function formatBox2D(b: ReverseBox2DInput): string {
  return `X[${b.x0}..${b.x1}] Y[${b.y0}..${b.y1}] (${b.w}×${b.d} mm, centre [${b.cx},${b.cy}])`;
}

function formatTiersReport(tiers?: ReverseTierSummaryInput[]): string {
  if (!tiers || tiers.length === 0) {
    return 'Aucune décomposition par étage Z extraite.';
  }

  return tiers
    .map((t) => {
      const lines: string[] = [
        `Étage ${t.index} : Z = ${t.zStart} .. ${t.zEnd} mm (hauteur = ${t.height} mm)`,
        `  - Enveloppe XY : ${formatBox2D(t.outerBounds)}`,
      ];

      if (t.outerContours && t.outerContours.length > 0) {
        t.outerContours.forEach((pts, idx) => {
          lines.push(
            `  - Contour extérieur non-rectangulaire #${idx + 1} (${pts.length} pts) : ${JSON.stringify(pts)}`,
          );
        });
      }

      if (t.solidBoxes.length > 0) {
        lines.push(`  - Blocs pleins / parois / cloisons mesurés (${t.solidBoxes.length}) :`);
        t.solidBoxes.forEach((b, idx) => {
          lines.push(`      • B${idx + 1}: ${formatBox2D(b)}`);
        });
      }

      if (t.cavities.length > 0) {
        lines.push(`  - Cavités / poches intérieures mesurées (${t.cavities.length}) :`);
        t.cavities.forEach((c, idx) => {
          const kind = c.isRectangular
            ? 'rectangulaire'
            : c.hasCurves
              ? 'courbe/encoche'
              : 'polygonale';
          let desc = `      • C${idx + 1} (${kind}, ${c.areaMm2} mm²): ${formatBox2D(c.bounds)}`;
          if (c.contour && c.contour.length > 0) {
            desc += ` | contour=${JSON.stringify(c.contour)}`;
          }
          lines.push(desc);
        });
      } else {
        lines.push('  - Cavités intérieures : aucune (plateau/fond plein sur cet étage)');
      }

      return lines.join('\n');
    })
    .join('\n\n');
}

function buildReverseEngineeringPrompt(
  report: ReverseGeometryReportInput,
  userHint: string,
): string {
  const [w, d, h] = report.dimensions;
  return `TÂCHE DE REVERSE ENGINEERING PARAMÉTRIQUE DE HAUTE FIDÉLITÉ (MAILLAGE 3D -> OPENSCAD + BOSL2 PUR).
N'utilise PAS \`import(...)\` : reconstruis la géométrie COMPLÈTE avec des primitives paramétriques OpenSCAD + BOSL2 à partir des 5 vues fournies (dont carte d'altitude Z cotée en mm, double isométrie opposée, et vues XZ/YZ en rayons X montrant les hauteurs internes) ET des cotes exactes par étage Z ci-dessous.

Fichier source : ${report.sourceName}
Dimensions hors-tout exactes :
- Largeur X = ${w.toFixed(2)} mm (min ${report.boundsMin[0]} à max ${report.boundsMax[0]})
- Profondeur Y = ${d.toFixed(2)} mm (min ${report.boundsMin[1]} à max ${report.boundsMax[1]})
- Hauteur Z = ${h.toFixed(2)} mm (min ${report.boundsMin[2]} à max ${report.boundsMax[2]})
- Volume cible = ${report.volumeCm3} cm³ · Surface cible = ${report.surfaceAreaCm2} cm² · Triangles = ${report.triangleCount}

DÉCOMPOSITION GÉOMÉTRIQUE DÉTERMINISTE PAR ÉTAGE Z (coordonnées exactes extraites du maillage, centré XY et posé sur Z=0) :
${formatTiersReport(report.tiers)}

Plans dominants complémentaires par normale de face :
- ${formatFeaturePlanes(report.zLevels, 'Niveaux Z')}
- ${formatFeaturePlanes(report.xPlanes, 'Plans X')}
- ${formatFeaturePlanes(report.yPlanes, 'Plans Y')}

${userHint ? `Précisions de l'utilisateur :\n${userHint}\n` : ''}
Consignes impératives de reconstruction fidèle :
1. ZÉRO HALLUCINATION (RÈGLE ABSOLUE) : n'invente JAMAIS de trou circulaire au fond, d'évidement, de chanfrein, de nervure, de plot ou de cloison absent à la fois des 5 vues et des listes \`C1..Cn\` / \`B1..Bn\` ci-dessus. En particulier, si \`Cavités intérieures : aucune\` sur le fond (Étage 1), le fond DOIT être 100% plein sans aucun trou traversant.
2. STRATÉGIE SOUSTRACTIVE RECOMMANDÉE (ENVELOPPE − CAVITÉS) pour les bacs, boîtiers et plateaux à compartiments :
   - Privilégie par étage un volume plein borné strictement à \`outerBounds\` (\`X[${report.boundsMin[0]}..${report.boundsMax[0]}]\`, \`Y[${report.boundsMin[1]}..${report.boundsMax[1]}]\`, avec \`linear_extrude\` + \`rect(..., rounding=...)\`) dont tu SOUSTRAIS chaque poche/encoche \`C1..Cn\` via \`difference()\`.
   - Évite d'empiler ou d'accoler séparément des dizaines de petits \`B1..Bn\` sur les bords extérieurs : toute erreur d'addition de demi-épaisseur crée des murs dédoublés/collés à l'extérieur des bornes \`[${report.boundsMin[0]}..${report.boundsMax[0]}]\` !
   - Vérifie mentalement que l'emprise extérieure totale reste STRICTEMENT inscrite dans \`X[${report.boundsMin[0]}..${report.boundsMax[0]}]\` et \`Y[${report.boundsMin[1]}..${report.boundsMax[1]}]\`.
3. RECONSTRUIS CHAQUE ÉTAGE, CHAQUE CLOISON INTERNE ET CHAQUE CAVITÉ/ENCOCHE (\`C1..Cn\`) aux coordonnées exactes :
   - Ne simplifie JAMAIS un plateau multi-compartiments en une boîte vide ou générique.
   - Pour les formes courbes, arcs de support ou contours irréguliers où un \`contour=[[x,y],...]\` ou \`Contour extérieur non-rectangulaire\` est fourni, utilise des primitives BOSL2 (\`cyl\`, \`tube\`, \`difference\`) OU directement \`translate([0,0,z0]) linear_extrude(height=h_etage + 0.2) polygon(points=[...]);\` afin de ne perdre aucun détail courbe ou encoche.
4. Expose clairement en tête du fichier les paramètres clés modifiables par curseurs (\`largeur\`, \`profondeur\`, \`hauteur_totale\`, \`epaisseur_fond\`, \`epaisseur_parois\`, hauteurs des étages/cloisons, rayons d'encoches/arrondis, etc.) et structure le code en modules BOSL2 lisibles.
5. N'utilise JAMAIS \`import(...)\`. Utilise des chevauchements Z de \`0.2 mm\` entre étages empilés et dans les \`difference()\` pour garantir 0 erreur CGAL (une vérification automatique de volume, bornes hors-tout et diff booléen 3D sera exécutée sur le STL compilé).`;
}

interface BooleanDiffControlInput {
  missingVolumeCm3: number;
  missingPct: number;
  extraVolumeCm3: number;
  extraPct: number;
  generatedStlBase64?: string;
  generatedBoundsMin?: [number, number, number];
  generatedBoundsMax?: [number, number, number];
  generatedDimensions?: [number, number, number];
  generatedVolumeCm3?: number;
  missingZones: Array<{
    id: number;
    label: string;
    volumeCm3: number;
  }>;
  extraZones: Array<{
    id: number;
    label: string;
    volumeCm3: number;
  }>;
}

function buildDiffCorrectionPrompt(
  currentCode: string,
  diff: BooleanDiffControlInput,
  report?: ReverseGeometryReportInput,
  userHint?: string,
): string {
  const missingLines =
    diff.missingZones.length > 0
      ? diff.missingZones.map((z) => `  - Zone M${z.id} (${z.volumeCm3} cm³) : ${z.label}`).join('\n')
      : '  - Aucune zone manquante majeure détectée.';
  const extraLines =
    diff.extraZones.length > 0
      ? diff.extraZones.map((z) => `  - Zone E${z.id} (${z.volumeCm3} cm³) : ${z.label}`).join('\n')
      : '  - Aucune zone en trop majeure détectée.';

  let boundsComparisonBlock = '';
  if (report && diff.generatedBoundsMin && diff.generatedBoundsMax && diff.generatedDimensions) {
    const [sw, sd, sh] = report.dimensions;
    const [gw, gd, gh] = diff.generatedDimensions;
    boundsComparisonBlock = `
COMPARAISON DES BORNES HORS-TOUT (Avant vs Après) :
- Cible ("Avant")  : X[${report.boundsMin[0]}..${report.boundsMax[0]}] (${sw.toFixed(2)} mm) · Y[${report.boundsMin[1]}..${report.boundsMax[1]}] (${sd.toFixed(2)} mm) · Z[${report.boundsMin[2]}..${report.boundsMax[2]}] (${sh.toFixed(2)} mm) · Vol = ${report.volumeCm3} cm³
- Actuel ("Après") : X[${diff.generatedBoundsMin[0]}..${diff.generatedBoundsMax[0]}] (${gw.toFixed(2)} mm) · Y[${diff.generatedBoundsMin[1]}..${diff.generatedBoundsMax[1]}] (${gd.toFixed(2)} mm) · Z[${diff.generatedBoundsMin[2]}..${diff.generatedBoundsMax[2]}] (${gh.toFixed(2)} mm)${diff.generatedVolumeCm3 !== undefined ? ` · Vol = ${diff.generatedVolumeCm3} cm³` : ''}
  -> Si une borne "Après" dépasse la borne "Avant" correspondante (ex: max X > ${report.boundsMax[0]} ou min Y < ${report.boundsMin[1]}), c'est un mur décalé ou dédoublé qu'il faut RECALER/SUPPRIMER à la source !
`;
  }

  return `CONTRÔLE DIFFÉRENTIEL BOOLÉEN 3D (ÉTAPE 6 — CORRECTION CIBLÉE DES ÉCARTS À LA RACINE) :
Le script OpenSCAD + BOSL2 ci-dessous compile déjà correctement, mais une double soustraction booléenne 3D entre la géométrie originale ("Avant") et la géométrie générée ("Après") a détecté les écarts géométriques suivants.
Images jointes pour diagnostic visuel :
- Diff 1 (Avant − Après, orange) et Diff 2 (Après − Avant, cyan) : moitié GAUCHE = vue de dessus orthographique (+Z) avec GRILLE XY EN MILLIMÈTRES ; moitié DROITE = vue 3/4 isométrique.
- Vues de référence "Avant" (carte d'altitude + 3/4 iso) et vue 3/4 iso du modèle actuel "Après" (si jointe) pour repérer immédiatement toute forme inventée ou paroi dédoublée.
${boundsComparisonBlock}
1) DIFF 1 : \`Avant − Après\` (MATIÈRE MANQUANTE à restaurer — en orange sur l'image 1) :
   Volume manquant : ${diff.missingVolumeCm3} cm³ (${diff.missingPct}% de l'original)
${missingLines}

2) DIFF 2 : \`Après − Avant\` (MATIÈRE EN TROP / débordante à supprimer — en cyan sur l'image 2) :
   Volume en trop : ${diff.extraVolumeCm3} cm³ (${diff.extraPct}% de l'original)
${extraLines}

${report ? `Rappel des cotes exactes de référence par étage Z (${report.dimensions.join(' × ')} mm, volume ${report.volumeCm3} cm³) :\n${formatTiersReport(report.tiers)}\n` : ''}
${userHint ? `Précisions supplémentaires de l'utilisateur :\n${userHint}\n` : ''}
Script OpenSCAD + BOSL2 actuel à corriger :
\`\`\`openscad
${currentCode}
\`\`\`

MÉTHODE IMPÉRATIVE DE CORRECTION À LA RACINE (NE FAIS PAS DE RUSTINES SUPERFICIELLES) :
1. Pour chaque zone M (matière manquante — orange) :
   - AVANT d'ajouter un bloc, inspecte le script actuel pour vérifier si cette zone M résulte d'une DÉCOUPE INJUSTIFIÉE ou SURDIMENSIONNÉE dans un bloc \`difference()\` / \`diff()\` (ex : trou circulaire inventé dans le fond, encoche trop large, paroi coupée par un \`cuboid\`/\`cyl\`/\`polygon\` parasite aux coordonnées XY de M).
   - Si un tel coupeur parasite existe dans le code, SUPPRIME-LE ou réduis-le directement ! Attention : ajouter un patch de matière *à l'intérieur* du même bloc \`difference()\` ne corrige rien car le coupeur le re-découpe aussitôt.
   - Sinon (cloison ou marche réellement absente), ajoute/prolonge le solide exact aux coordonnées XY/Z de M avec recouvrement \`0.2 mm\`.
2. Pour chaque zone E (matière en trop — cyan) :
   - AVANT d'ajouter un \`difference()\` de découpe, inspecte le script pour identifier quel bloc additif (\`cuboid\`, \`linear_extrude\`, paroi dupliquée, \`anchor=\` inversé ou signe \`+X/-X/+Y/-Y\` erroné) déborde aux coordonnées XY/Z de E (ex : un bout de mur collé à l'extérieur des bornes \`outerBounds\`, ou un bloc qui obstrue une poche \`C1..Cn\`).
   - SUPPRIME ou REPOSITIONNE directement ce bloc coupable à la racine plutôt que d'empiler une découpe par-dessus !
   - Si la matière en trop provient d'un bloc principal qui doit être évidé (ex : poche ou encoche oubliée), ajoute/élargis alors la soustraction dans \`difference()\` en dépassant de \`+1 mm\` sur les faces débouchantes.
3. Vérifie attentivement les signes \`+X / -X / +Y / -Y\` et \`anchor=\` sur la grille XY (mm) pour ne JAMAIS inverser un côté.
4. Conserve les paramètres Customizer utiles et les parties déjà conformes du script. N'utilise JAMAIS \`import(...)\` ni simultanément \`rounding\` et \`chamfer\` sur \`cuboid()\`.`;
}

interface JobStepRecord {
  id: string;
  label: string;
  owner: 'local' | 'ai';
  status: 'pending' | 'running' | 'done' | 'error';
  detail?: string;
  elapsedMs?: number;
  model?: string;
  usage?: TokenUsageSummary;
}

interface AiJobRecord {
  jobId: string;
  status: 'running' | 'done' | 'error';
  estimatedInputTokens: number;
  aiCallsCount: number;
  totalUsage: TokenUsageSummary;
  steps: JobStepRecord[];
  result?: {
    scadCode: string;
    summary: string;
    printNotes: string;
    modelUsed: string;
    verified: boolean;
    repairAttempts: number;
    aiCallsCount: number;
    totalUsage: TokenUsageSummary;
    fidelity?: {
      iouPct: number;
      volumeRatioPct: number;
      passed: boolean;
    };
    diffControl?: BooleanDiffControlResult;
  };
  error?: string;
  errorStatus?: number;
  updatedAt: number;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '15mb' }));

  const aiJobs = new Map<string, AiJobRecord>();
  const scheduleJobCleanup = (jobId: string) => {
    setTimeout(() => {
      aiJobs.delete(jobId);
    }, 30 * 60 * 1000).unref?.();
  };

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
      sourceStlBase64,
      diffControl: inputDiffControl,
      stream,
      async: asyncMode,
    } = (req.body ?? {}) as {
      prompt?: unknown;
      currentCode?: unknown;
      fileName?: unknown;
      compileError?: unknown;
      mode?: unknown;
      images?: unknown;
      geometryReport?: unknown;
      assets?: unknown;
      sourceStlBase64?: unknown;
      diffControl?: unknown;
      stream?: unknown;
      async?: unknown;
    };

    const wantsAsync = asyncMode === true;
    const wantsStream = !wantsAsync && stream === true;
    const isDiffCorrectMode =
      mode === 'diff_correct' &&
      Boolean(inputDiffControl) &&
      typeof inputDiffControl === 'object' &&
      typeof currentCode === 'string' &&
      currentCode.trim().length > 0;
    const isReverseMode = mode === 'reverse' && geometryReport && typeof geometryReport === 'object';
    const isMultimodalReverse = isReverseMode || isDiffCorrectMode;

    if (!isMultimodalReverse && (typeof prompt !== 'string' || prompt.trim().length < 3)) {
      res.status(400).json({ error: 'Décrivez la pièce ou la modification souhaitée (minimum 3 caractères).' });
      return;
    }
    const safePrompt = typeof prompt === 'string' ? prompt.trim().slice(0, 6000) : '';
    const safeCurrentCode = typeof currentCode === 'string' ? currentCode.slice(0, 80000) : '';
    const safeFileName = typeof fileName === 'string' ? fileName.slice(0, 100) : 'modele.scad';
    const safeCompileError = typeof compileError === 'string' ? compileError.slice(0, 4000) : '';

    let sourceStlBytes: Uint8Array | undefined;
    if (typeof sourceStlBase64 === 'string' && sourceStlBase64.length > 0 && sourceStlBase64.length < 11_000_000) {
      const rawSrc = Buffer.from(sourceStlBase64, 'base64');
      if (rawSrc.byteLength > 84 && rawSrc.byteLength <= 8 * 1024 * 1024) {
        sourceStlBytes = new Uint8Array(rawSrc);
      }
    }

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

    // Parse optional rendered PNG snapshots for multimodal reverse engineering / diff correction (up to 6 views)
    const imageParts: Part[] = [];
    let imageCount = 0;
    if (isMultimodalReverse && Array.isArray(images)) {
      for (const img of images.slice(0, 6)) {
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
            imageCount++;
          }
        }
      }
    }

    let ai: GoogleGenAI;
    try {
      ai = createGeminiClient();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Clé API Gemini manquante.';
      res.status(503).json({ error: msg });
      return;
    }

    const activeSystemInstruction = isMultimodalReverse
      ? SYSTEM_INSTRUCTION_REVERSE
      : SYSTEM_INSTRUCTION_CREATE;

    const estimateInputTokens = (c: string | { parts: Part[] }): number => {
      const sysTokens = Math.ceil(activeSystemInstruction.length / 3.8);
      if (typeof c === 'string') {
        return sysTokens + Math.ceil(c.length / 3.8);
      }
      const textLen = c.parts.reduce((acc, p) => acc + (p.text ? p.text.length : 0), 0);
      return sysTokens + Math.ceil(textLen / 3.8) + imageCount * 560;
    };

    let initialContents: string | { parts: Part[] };
    const thinkingLevel = isMultimodalReverse ? ThinkingLevel.HIGH : ThinkingLevel.MEDIUM;

    if (isDiffCorrectMode) {
      const reportOpt =
        geometryReport && typeof geometryReport === 'object'
          ? (geometryReport as ReverseGeometryReportInput)
          : undefined;
      const rawDiff = inputDiffControl as BooleanDiffControlInput;
      let enrichedDiff: BooleanDiffControlInput = rawDiff;
      if (
        (!rawDiff.generatedBoundsMin || !rawDiff.generatedBoundsMax) &&
        typeof rawDiff.generatedStlBase64 === 'string' &&
        rawDiff.generatedStlBase64.length > 0 &&
        rawDiff.generatedStlBase64.length < 11_000_000
      ) {
        try {
          const genRaw = Buffer.from(rawDiff.generatedStlBase64, 'base64');
          if (genRaw.byteLength > 84 && genRaw.byteLength <= 8 * 1024 * 1024) {
            const gParsed = parseStlBytes(new Uint8Array(genRaw));
            const r3 = (v: [number, number, number]): [number, number, number] => [
              Number(v[0].toFixed(2)),
              Number(v[1].toFixed(2)),
              Number(v[2].toFixed(2)),
            ];
            enrichedDiff = {
              ...rawDiff,
              generatedBoundsMin: r3(gParsed.boundsMin),
              generatedBoundsMax: r3(gParsed.boundsMax),
              generatedDimensions: r3(gParsed.dimensions),
              generatedVolumeCm3: Number(gParsed.volumeCm3.toFixed(2)),
            };
          }
        } catch {
          // Ignore optional generated STL bounds parsing fallback
        }
      }
      const diffPrompt = buildDiffCorrectionPrompt(
        safeCurrentCode,
        enrichedDiff,
        reportOpt,
        safePrompt,
      );
      initialContents =
        imageParts.length > 0 ? { parts: [...imageParts, { text: diffPrompt }] } : diffPrompt;
    } else if (isReverseMode) {
      const report = geometryReport as ReverseGeometryReportInput;
      const textPrompt = buildReverseEngineeringPrompt(report, safePrompt);
      initialContents =
        imageParts.length > 0
          ? { parts: [...imageParts, { text: textPrompt }] }
          : textPrompt;
    } else if (safeCurrentCode.trim()) {
      initialContents = safeCompileError.trim()
        ? `Fichier actif : ${safeFileName}\n\nScript OpenSCAD actuel (qui échoue à la compilation) :\n\`\`\`openscad\n${safeCurrentCode}\n\`\`\`\n\nErreur exacte du compilateur OpenSCAD/BOSL2 :\n${safeCompileError}\n\nDemande utilisateur :\n${safePrompt}\n\nCorrige le script pour qu'il compile sans erreur tout en conservant l'intention mécanique.`
        : `Fichier actif : ${safeFileName}\n\nScript OpenSCAD actuel :\n\`\`\`openscad\n${safeCurrentCode}\n\`\`\`\n\nDemande utilisateur :\n${safePrompt}`;
    } else {
      initialContents = `Fichier actif : ${safeFileName}\n\nCrée un nouveau modèle OpenSCAD paramétrique avec BOSL2 répondant à cette demande :\n${safePrompt}`;
    }

    const estimatedInputTokens = estimateInputTokens(initialContents);

    type JobStep = JobStepRecord;

    type JobPayload = {
      scadCode: string;
      summary: string;
      printNotes: string;
      modelUsed: string;
      verified: boolean;
      repairAttempts: number;
      aiCallsCount: number;
      totalUsage: TokenUsageSummary;
      fidelity?: {
        iouPct: number;
        volumeRatioPct: number;
        passed: boolean;
      };
      diffControl?: BooleanDiffControlResult;
    };

    type JobCallbacks = {
      onMeta: (est: number) => void;
      onStep: (step: JobStep, aiCallsCount: number, totalUsage: TokenUsageSummary) => void;
      onDone: (result: JobPayload) => void;
      onError: (status: number, error: string, aiCallsCount: number, totalUsage: TokenUsageSummary) => void;
    };

    const formatUsageDetail = (u: TokenUsageSummary) =>
      `${u.totalTokens.toLocaleString('fr-FR')} tok. (E:${u.promptTokens.toLocaleString('fr-FR')} · R:${u.thoughtsTokens.toLocaleString('fr-FR')} · S:${u.outputTokens.toLocaleString('fr-FR')})`;

    const runPipeline = async (cb: JobCallbacks) => {
      let completedCallsCount = 0;
      let completedUsage = emptyUsage();
      let currentLiveUsage = emptyUsage();

      const currentAiCallsCount = (isAiRunning: boolean) =>
        completedCallsCount + (isAiRunning ? 1 : 0);

      const currentTotalUsage = () => addUsage(completedUsage, currentLiveUsage);

      try {
        cb.onMeta(estimatedInputTokens);

        const runAiPass = async (
          stepId: string,
          label: string,
          contents: string | { parts: Part[] },
          passThinking: ThinkingLevel,
          initialModel: string,
          estTokens: number,
        ): Promise<GeminiScadResult> => {
          const t0 = Date.now();
          let activeModel = initialModel;
          currentLiveUsage = emptyUsage();

          cb.onStep(
            {
              id: stepId,
              label,
              owner: 'ai',
              status: 'running',
              model: activeModel,
              detail: `Connexion Gemini (${passThinking}) · ~${estTokens.toLocaleString('fr-FR')} tok. en entrée…`,
            },
            currentAiCallsCount(true),
            currentTotalUsage(),
          );

          const resCand = await callGeminiScad(
            ai,
            contents,
            passThinking,
            activeSystemInstruction,
            (model, note) => {
              activeModel = model;
              if (note) {
                cb.onStep(
                  {
                    id: stepId,
                    label,
                    owner: 'ai',
                    status: 'running',
                    model: activeModel,
                    usage: currentLiveUsage.totalTokens > 0 ? currentLiveUsage : undefined,
                    detail: note,
                  },
                  currentAiCallsCount(true),
                  currentTotalUsage(),
                );
              }
            },
            (p) => {
              activeModel = p.model;
              currentLiveUsage = p.usage;
              const phaseLabel =
                p.phase === 'thinking'
                  ? 'Raisonnement en cours'
                  : p.phase === 'writing'
                    ? 'Écriture OpenSCAD'
                    : 'Connexion Gemini';

              let detail: string;
              if (p.usage.totalTokens > 0) {
                const extraEst =
                  p.thoughtChars > 0 && p.usage.thoughtsTokens === 0
                    ? ` · +~${Math.ceil(p.thoughtChars / 4).toLocaleString('fr-FR')} tok. rais. est.`
                    : '';
                detail = `${phaseLabel} (${passThinking}) · ${formatUsageDetail(p.usage)}${extraEst}`;
              } else {
                const streamEst = p.thoughtChars + p.outputChars;
                const extraEst =
                  streamEst > 0
                    ? ` + ~${Math.ceil(streamEst / 4).toLocaleString('fr-FR')} tok. générés`
                    : '';
                detail = `${phaseLabel} (${passThinking}) · ~${estTokens.toLocaleString('fr-FR')} tok. entrée${extraEst}…`;
              }

              cb.onStep(
                {
                  id: stepId,
                  label,
                  owner: 'ai',
                  status: 'running',
                  model: activeModel,
                  usage: currentLiveUsage.totalTokens > 0 ? currentLiveUsage : undefined,
                  detail,
                },
                currentAiCallsCount(true),
                currentTotalUsage(),
              );
            },
          );

          completedCallsCount++;
          completedUsage = addUsage(completedUsage, resCand.usage);
          currentLiveUsage = emptyUsage();
          const lines = resCand.scadCode.split(/\r?\n/).length;

          cb.onStep(
            {
              id: stepId,
              label,
              owner: 'ai',
              status: 'done',
              model: resCand.modelUsed,
              elapsedMs: Date.now() - t0,
              usage: resCand.usage,
              detail: `${lines} lignes · ${formatUsageDetail(resCand.usage)}`,
            },
            completedCallsCount,
            completedUsage,
          );

          return resCand;
        };

        const pass1StepId = isDiffCorrectMode ? 'ai_diff_correct' : 'ai_generate_1';
        const pass1Label = isDiffCorrectMode
          ? 'Correction IA ciblée sur diffs booléens (étape 6)'
          : 'Génération OpenSCAD + BOSL2 (passe 1)';

        let candidate = await runAiPass(
          pass1StepId,
          pass1Label,
          initialContents,
          thinkingLevel,
          'gemini-4-hydrogen',
          estimatedInputTokens,
        );

        // Skip server-side verification only in non-reverse mode if script uses import("...") without matching asset payload (e.g. >8MB mesh)
        const importMatch = candidate.scadCode.match(/import\s*\(\s*"([^"]+)"/);
        const missingAssetOnServer =
          !isMultimodalReverse &&
          Boolean(importMatch) &&
          !serverAssets.some((a) => a.name === importMatch![1]);

        const checkCandidate = async (codeToTest: string) => {
          if (isMultimodalReverse && /\bimport\s*\(/i.test(codeToTest)) {
            return {
              ok: false,
              error:
                'La reconstruction doit utiliser des primitives OpenSCAD + BOSL2 pures, sans import().',
              logs: [] as string[],
              stlBytes: undefined as Uint8Array | undefined,
            };
          }
          return verifyOpenScadWithBosl2(codeToTest, serverAssets);
        };

        let repairAttempts = 0;
        let fidelityReport: FidelityReport | null = null;
        let diffControlResult: BooleanDiffControlResult | undefined;
        const bestRef: {
          current: {
            result: GeminiScadResult;
            fidelity: FidelityReport | null;
            stlBytes?: Uint8Array;
            score: number;
          } | null;
        } = { current: null };

        if (!missingAssetOnServer) {
          const reverseReport =
            geometryReport && typeof geometryReport === 'object'
              ? (geometryReport as ReverseGeometryReportInput)
              : null;

          const evaluateIfValid = (
            cand: GeminiScadResult,
            verif: { ok: boolean; stlBytes?: Uint8Array },
          ): FidelityReport | null => {
            if (!verif.ok || !verif.stlBytes || !reverseReport) return null;
            const fid = evaluateReverseFidelity(reverseReport, verif.stlBytes);
            const score = fid.iouPct - fid.maxDimDiffMm * 2;
            if (!bestRef.current || score > bestRef.current.score) {
              bestRef.current = { result: cand, fidelity: fid, stlBytes: verif.stlBytes, score };
            }
            return fid;
          };

          const runVerifyStep = async (passIdx: number, cand: GeminiScadResult) => {
            const vStepId = isDiffCorrectMode ? `local_verify_diff_${passIdx}` : `local_verify_${passIdx}`;
            const vLabel = isMultimodalReverse
              ? `Compilation OpenSCAD & contrôle IoU 3D (${isDiffCorrectMode ? 'correction' : `passe ${passIdx}`})`
              : `Vérification compilation OpenSCAD (passe ${passIdx})`;
            const vT0 = Date.now();
            cb.onStep(
              {
                id: vStepId,
                label: vLabel,
                owner: 'local',
                status: 'running',
                detail: isMultimodalReverse
                  ? 'Compilation BOSL2 WASM puis voxelisation comparative…'
                  : 'Compilation BOSL2 WASM…',
              },
              completedCallsCount,
              completedUsage,
            );

            const verif = await checkCandidate(cand.scadCode);
            const fid = evaluateIfValid(cand, verif);
            const vElapsed = Date.now() - vT0;

            if (!verif.ok) {
              cb.onStep(
                {
                  id: vStepId,
                  label: vLabel,
                  owner: 'local',
                  status: 'error',
                  elapsedMs: vElapsed,
                  detail: `Erreur OpenSCAD : ${(verif.error ?? 'échec').slice(0, 90)}`,
                },
                completedCallsCount,
                completedUsage,
              );
            } else if (fid) {
              cb.onStep(
                {
                  id: vStepId,
                  label: vLabel,
                  owner: 'local',
                  status: 'done',
                  elapsedMs: vElapsed,
                  detail: `Compilé · IoU 3D ${fid.iouPct}% · Volume ${fid.volumeRatioPct}%`,
                },
                completedCallsCount,
                completedUsage,
              );
            } else {
              cb.onStep(
                {
                  id: vStepId,
                  label: vLabel,
                  owner: 'local',
                  status: 'done',
                  elapsedMs: vElapsed,
                  detail: 'Compilé sans erreur',
                },
                completedCallsCount,
                completedUsage,
              );
            }

            return { verif, fid };
          };

          let { verif: verification, fid } = await runVerifyStep(1, candidate);
          fidelityReport = fid;

          // Auto-repair ONLY if OpenSCAD compilation failed (syntax/CGAL error);
          // geometric fidelity refinement happens interactively via Step 5 -> user confirmation -> Step 6.
          const maxCompileRepairs = isMultimodalReverse ? 1 : 2;
          while (!verification.ok && repairAttempts < maxCompileRepairs) {
            repairAttempts++;
            const passNum = repairAttempts + 1;
            const repairThinking = ThinkingLevel.MEDIUM;

            const repairText = `Le script OpenSCAD + BOSL2 ci-dessous a échoué lors de la compilation OpenSCAD WebAssembly.

Demande initiale :
${safePrompt || (isMultimodalReverse ? 'Reconstruction paramétrique du maillage 3D fourni.' : '')}

Script en erreur :
\`\`\`openscad
${candidate.scadCode}
\`\`\`

Erreur exacte renvoyée par OpenSCAD :
${verification.error ?? 'Erreur inconnue'}

Extraits du journal de compilation :
${verification.logs.slice(-12).join('\n')}

Corrige ce script pour qu'il compile proprement avec \`include <BOSL2/std.scad>\` (et les éventuels sous-modules BOSL2 nécessaires), sans utiliser simultanément \`rounding\` et \`chamfer\` sur \`cuboid()\`, sans faces coplanaires provoquant d'assertion CGAL, et en générant un solide 3D valide posé sur Z=0.${isMultimodalReverse ? " N'utilise JAMAIS import()." : ''}`;

            const repairContents =
              isMultimodalReverse && imageParts.length > 0
                ? { parts: [...imageParts, { text: repairText }] }
                : repairText;

            candidate = await runAiPass(
              `ai_repair_${repairAttempts}`,
              `Correction erreurs OpenSCAD (passe ${passNum})`,
              repairContents,
              repairThinking,
              candidate.modelUsed,
              estimateInputTokens(repairContents),
            );

            const nextRun = await runVerifyStep(passNum, candidate);
            verification = nextRun.verif;
            fidelityReport = nextRun.fid;
          }

          if (!verification.ok) {
            if (bestRef.current) {
              candidate = bestRef.current.result;
              fidelityReport = bestRef.current.fidelity;
            } else {
              const errMsg = `Le code généré n'a pas pu être compilé après ${repairAttempts + 1} essais : ${verification.error ?? 'erreur OpenSCAD'}`;
              cb.onError(422, errMsg, completedCallsCount, completedUsage);
              return;
            }
          }

          // Scripted Step 5: deterministic 3D Boolean Diff check (Before - After & After - Before)
          const compiledStlBytes = verification.stlBytes ?? bestRef.current?.stlBytes;
          if (isMultimodalReverse && sourceStlBytes && compiledStlBytes && reverseReport) {
            const diffStepId = isDiffCorrectMode ? 'local_diff_2' : 'local_diff';
            const diffLabel = isDiffCorrectMode
              ? 'Re-contrôle diff booléen 3D (Avant − Après & Après − Avant)'
              : 'Contrôle diff booléen 3D (Avant − Après & Après − Avant)';
            const diffT0 = Date.now();
            cb.onStep(
              {
                id: diffStepId,
                label: diffLabel,
                owner: 'local',
                status: 'running',
                detail: 'Calcul OpenSCAD CGAL des deux différences booléennes…',
              },
              completedCallsCount,
              completedUsage,
            );

            diffControlResult = await runBooleanDiffControl(
              sourceStlBytes,
              compiledStlBytes,
              reverseReport,
            );
            const diffElapsed = Date.now() - diffT0;

            let diffSummary = !diffControlResult.hasDeviations
              ? `Diffs conformes (${diffControlResult.method === 'openscad_cgal' ? 'CGAL' : 'voxels'}) : rien ne dépasse — mission accomplie !`
              : `Écarts détectés · Manquant: ${diffControlResult.missingVolumeCm3} cm³ (${diffControlResult.missingZones.length} z.) · En trop: ${diffControlResult.extraVolumeCm3} cm³ (${diffControlResult.extraZones.length} z.)`;

            if (isDiffCorrectMode) {
              const prevDiff = inputDiffControl as BooleanDiffControlInput;
              const beforeTotal = Number(
                ((prevDiff.missingVolumeCm3 ?? 0) + (prevDiff.extraVolumeCm3 ?? 0)).toFixed(2),
              );
              const afterTotal = Number(
                (diffControlResult.missingVolumeCm3 + diffControlResult.extraVolumeCm3).toFixed(2),
              );
              if (beforeTotal > 0.5 && afterTotal > beforeTotal * 1.12 + 0.4) {
                diffControlResult.regressedFromCm3 = beforeTotal;
                candidate = {
                  ...candidate,
                  scadCode: safeCurrentCode,
                };
                diffSummary = `Régression évitée (${afterTotal} cm³ vs ${beforeTotal} cm³) — script précédent conservé`;
              }
            }

            cb.onStep(
              {
                id: diffStepId,
                label: diffLabel,
                owner: 'local',
                status: 'done',
                elapsedMs: diffElapsed,
                detail: diffSummary,
              },
              completedCallsCount,
              completedUsage,
            );
          }
        }

        cb.onDone({
          scadCode: candidate.scadCode,
          summary: candidate.summary,
          printNotes: candidate.printNotes,
          modelUsed: candidate.modelUsed,
          verified: !missingAssetOnServer,
          repairAttempts,
          aiCallsCount: completedCallsCount,
          totalUsage: completedUsage,
          ...(fidelityReport
            ? {
                fidelity: {
                  iouPct: fidelityReport.iouPct,
                  volumeRatioPct: fidelityReport.volumeRatioPct,
                  passed: fidelityReport.ok,
                },
              }
            : {}),
          ...(diffControlResult ? { diffControl: diffControlResult } : {}),
        });
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : 'Erreur lors de la génération IA.';
        let status = rawMsg.includes('GEMINI_API_KEY') ? 503 : 500;
        let friendlyMsg = rawMsg;

        if (/503|UNAVAILABLE|high demand/i.test(rawMsg)) {
          status = 503;
          friendlyMsg =
            'Les modèles Gemini (gemini-4-hydrogen et gemini-3.5-flash-lite) sont temporairement surchargés (503). Réessayez dans quelques secondes.';
        } else if (/429|RESOURCE_EXHAUSTED/i.test(rawMsg)) {
          status = 429;
          friendlyMsg =
            'Quota gratuit Gemini atteint (erreur 429 — ex: limite de 20 requêtes/jour sur gemini-4-hydrogen). Vous pouvez associer une clé API facturée dans Settings > Secrets pour augmenter le quota.';
        }

        cb.onError(status, friendlyMsg, currentAiCallsCount(false), currentTotalUsage());
      }
    };

    if (wantsAsync) {
      const jobId = crypto.randomUUID();
      const job: AiJobRecord = {
        jobId,
        status: 'running',
        estimatedInputTokens,
        aiCallsCount: 0,
        totalUsage: emptyUsage(),
        steps: [],
        updatedAt: Date.now(),
      };
      aiJobs.set(jobId, job);

      const upsertJobStep = (step: JobStep) => {
        const idx = job.steps.findIndex((s) => s.id === step.id);
        if (idx === -1) job.steps.push(step);
        else job.steps[idx] = step;
      };

      void runPipeline({
        onMeta: (est) => {
          job.estimatedInputTokens = est;
          job.updatedAt = Date.now();
        },
        onStep: (step, calls, usage) => {
          upsertJobStep(step);
          job.aiCallsCount = calls;
          job.totalUsage = usage;
          job.updatedAt = Date.now();
        },
        onDone: (result) => {
          job.status = 'done';
          job.result = result;
          job.aiCallsCount = result.aiCallsCount;
          job.totalUsage = result.totalUsage;
          job.updatedAt = Date.now();
          scheduleJobCleanup(jobId);
        },
        onError: (status, errMsg, calls, usage) => {
          job.status = 'error';
          job.error = errMsg;
          job.errorStatus = status;
          job.aiCallsCount = calls || job.aiCallsCount;
          job.totalUsage = usage.totalTokens > 0 ? usage : job.totalUsage;
          job.steps = job.steps.map((s) =>
            s.status === 'running' ? { ...s, status: 'error', detail: errMsg } : s,
          );
          job.updatedAt = Date.now();
          scheduleJobCleanup(jobId);
        },
      });

      res.status(202).json({ jobId, estimatedInputTokens });
      return;
    }

    if (wantsStream) {
      let clientClosed = false;
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      req.on('close', () => {
        clientClosed = true;
      });
      const keepaliveTimer = setInterval(() => {
        if (!clientClosed && !res.writableEnded) {
          res.write(': ping\n\n');
        }
      }, 10000);
      const emitSse = (payload: Record<string, unknown>) => {
        if (clientClosed || res.writableEnded) return;
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      try {
        await runPipeline({
          onMeta: (est) => emitSse({ type: 'meta', estimatedInputTokens: est }),
          onStep: (step, aiCallsCount, totalUsage) =>
            emitSse({ type: 'step', step, aiCallsCount, totalUsage }),
          onDone: (result) => {
            emitSse({ type: 'done', result });
            res.end();
          },
          onError: (status, error, aiCallsCount, totalUsage) => {
            emitSse({ type: 'error', status, error, aiCallsCount, totalUsage });
            res.end();
          },
        });
      } finally {
        clearInterval(keepaliveTimer);
      }
      return;
    }

    await runPipeline({
      onMeta: () => undefined,
      onStep: () => undefined,
      onDone: (result) => {
        res.json(result);
      },
      onError: (status, error) => {
        res.status(status).json({ error });
      },
    });
  });

  app.get('/api/ai/jobs/:jobId', (req: Request, res: Response) => {
    const job = aiJobs.get(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Tâche IA introuvable ou expirée.' });
      return;
    }
    res.json(job);
  });

  app.post('/api/diff/compare', async (req: Request, res: Response) => {
    const {
      sourceStlBase64,
      sourceScadCode,
      sourceAssets,
      generatedStlBase64,
      generatedScadCode,
      generatedAssets,
      geometryReport,
    } = (req.body ?? {}) as {
      sourceStlBase64?: unknown;
      sourceScadCode?: unknown;
      sourceAssets?: unknown;
      generatedStlBase64?: unknown;
      generatedScadCode?: unknown;
      generatedAssets?: unknown;
      geometryReport?: unknown;
    };

    const parseAssets = (rawList: unknown): ServerAssetFile[] => {
      const out: ServerAssetFile[] = [];
      if (!Array.isArray(rawList)) return out;
      let totalBytes = 0;
      for (const item of rawList.slice(0, 4)) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as { name?: unknown }).name === 'string' &&
          typeof (item as { stlBase64?: unknown }).stlBase64 === 'string'
        ) {
          const buf = Buffer.from((item as { stlBase64: string }).stlBase64, 'base64');
          totalBytes += buf.byteLength;
          if (totalBytes <= 8 * 1024 * 1024) {
            out.push({
              name: (item as { name: string }).name,
              bytes: new Uint8Array(buf),
            });
          }
        }
      }
      return out;
    };

    try {
      let sourceStlBytes: Uint8Array | undefined;
      let compiledSourceBase64: string | undefined;

      if (typeof sourceStlBase64 === 'string' && sourceStlBase64.length > 0 && sourceStlBase64.length < 11_000_000) {
        const raw = Buffer.from(sourceStlBase64, 'base64');
        if (raw.byteLength > 84 && raw.byteLength <= 8 * 1024 * 1024) {
          sourceStlBytes = new Uint8Array(raw);
        }
      } else if (typeof sourceScadCode === 'string' && sourceScadCode.trim().length > 0) {
        const compiled = await verifyOpenScadWithBosl2(
          sourceScadCode.slice(0, 80000),
          parseAssets(sourceAssets),
        );
        if (!compiled.ok || !compiled.stlBytes) {
          res.status(422).json({
            error: `Impossible de compiler le fichier de référence : ${compiled.error ?? 'erreur OpenSCAD'}`,
          });
          return;
        }
        sourceStlBytes = compiled.stlBytes;
        if (compiled.stlBytes.byteLength <= 6 * 1024 * 1024) {
          compiledSourceBase64 = Buffer.from(compiled.stlBytes).toString('base64');
        }
      }

      if (!sourceStlBytes || sourceStlBytes.byteLength <= 84) {
        res.status(400).json({ error: 'Maillage de référence invalide ou manquant.' });
        return;
      }

      let generatedStlBytes: Uint8Array | undefined;
      if (
        typeof generatedStlBase64 === 'string' &&
        generatedStlBase64.length > 0 &&
        generatedStlBase64.length < 11_000_000
      ) {
        const raw = Buffer.from(generatedStlBase64, 'base64');
        if (raw.byteLength > 84 && raw.byteLength <= 8 * 1024 * 1024) {
          generatedStlBytes = new Uint8Array(raw);
        }
      } else if (typeof generatedScadCode === 'string' && generatedScadCode.trim().length > 0) {
        const compiled = await verifyOpenScadWithBosl2(
          generatedScadCode.slice(0, 80000),
          parseAssets(generatedAssets),
        );
        if (!compiled.ok || !compiled.stlBytes) {
          res.status(422).json({
            error: `Impossible de compiler le modèle ouvert : ${compiled.error ?? 'erreur OpenSCAD'}`,
          });
          return;
        }
        generatedStlBytes = compiled.stlBytes;
      }

      if (!generatedStlBytes || generatedStlBytes.byteLength <= 84) {
        res.status(400).json({ error: 'Maillage du fichier ouvert invalide ou manquant.' });
        return;
      }

      const srcParsed = parseStlBytes(sourceStlBytes);
      const fallbackReport: ReverseGeometryReportInput =
        geometryReport && typeof geometryReport === 'object'
          ? (geometryReport as ReverseGeometryReportInput)
          : {
              sourceName: 'reference',
              triangleCount: srcParsed.triCount,
              dimensions: srcParsed.dimensions,
              boundsMin: srcParsed.boundsMin,
              boundsMax: srcParsed.boundsMax,
              volumeCm3: srcParsed.volumeCm3,
              surfaceAreaCm2: srcParsed.surfaceAreaCm2,
              isWatertight: true,
              zLevels: [],
              xPlanes: [],
              yPlanes: [],
            };

      const diffControl = await runBooleanDiffControl(
        sourceStlBytes,
        generatedStlBytes,
        fallbackReport,
      );

      res.json({
        diffControl,
        ...(compiledSourceBase64 ? { sourceStlBase64: compiledSourceBase64 } : {}),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Erreur lors du calcul de diff booléen 3D.',
      });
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
