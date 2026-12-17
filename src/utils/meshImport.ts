import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import JSZip from 'jszip';
import type {
  BooleanDiffSnapshots,
  ReverseBox2D,
  ReverseCavitySummary,
  ReverseFeatureLevel,
  ReverseGeometryReport,
  ReverseTierSummary,
  ReverseVoxelSignature,
} from '../types/cad';
import { analyzeZUpGeometry, exportBinaryStl } from './meshAnalysis';

export interface ParsedMeshPart {
  id: string;
  name: string;
  geometry: THREE.BufferGeometry;
  triangleCount: number;
  dimensions: [number, number, number];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
}

export interface MultiviewSnapshot {
  label: string;
  dataUrl: string;
}

const stlLoader = new STLLoader();

const UNIT_SCALE_MM: Record<string, number> = {
  millimeter: 1,
  millimeters: 1,
  mm: 1,
  centimeter: 10,
  centimeters: 10,
  cm: 10,
  meter: 1000,
  meters: 1000,
  m: 1000,
  inch: 25.4,
  inches: 25.4,
  foot: 304.8,
  micron: 0.001,
};

function parse3mfTransform(raw: string | null): THREE.Matrix4 {
  const mat = new THREE.Matrix4();
  if (!raw) return mat;
  const nums = raw.trim().split(/\s+/).map(Number);
  if (nums.length !== 12 || nums.some((n) => !Number.isFinite(n))) {
    return mat;
  }
  // 3MF uses row-vector affine matrix (m00 m01 m02  m10 m11 m12  m20 m21 m22  tx ty tz)
  mat.set(
    nums[0], nums[3], nums[6], nums[9],
    nums[1], nums[4], nums[7], nums[10],
    nums[2], nums[5], nums[8], nums[11],
    0, 0, 0, 1,
  );
  return mat;
}

function getAttrIgnoreNs(el: Element, localName: string): string | null {
  const direct = el.getAttribute(localName);
  if (direct !== null) return direct;
  for (let i = 0; i < el.attributes.length; i++) {
    const attr = el.attributes[i];
    if (attr.localName === localName || attr.name.endsWith(`:${localName}`)) {
      return attr.value;
    }
  }
  return null;
}

function childElementsByLocalName(parent: Element, name: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i];
    if (child.localName === name) out.push(child);
  }
  return out;
}

interface ModelMeshData {
  vertices: Float32Array;
  indices: Uint32Array;
}

interface ModelComponentRef {
  objectId: string;
  path?: string;
  transform: THREE.Matrix4;
}

interface ModelObjectData {
  id: string;
  name: string;
  mesh?: ModelMeshData;
  components: ModelComponentRef[];
}

interface ParsedModelDoc {
  path: string;
  scaleMm: number;
  objects: Map<string, ModelObjectData>;
  buildItems: Array<{ objectId: string; path?: string; transform: THREE.Matrix4 }>;
}

function normalizeZipPath(p: string): string {
  return p.replace(/^\/+/, '');
}

function parse3mfModelXml(xmlText: string, zipPath: string): ParsedModelDoc {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  const root = doc.documentElement;
  const unitAttr = (root.getAttribute('unit') || 'millimeter').toLowerCase();
  const scaleMm = UNIT_SCALE_MM[unitAttr] ?? 1;

  const objects = new Map<string, ModelObjectData>();
  const resourcesEl = childElementsByLocalName(root, 'resources')[0];
  if (resourcesEl) {
    for (const objEl of childElementsByLocalName(resourcesEl, 'object')) {
      const id = objEl.getAttribute('id') || '';
      if (!id) continue;
      const name = objEl.getAttribute('name') || `object_${id}`;

      const meshEl = childElementsByLocalName(objEl, 'mesh')[0];
      let mesh: ModelMeshData | undefined;
      if (meshEl) {
        const vertsEl = childElementsByLocalName(meshEl, 'vertices')[0];
        const trisEl = childElementsByLocalName(meshEl, 'triangles')[0];
        const vEls = vertsEl ? childElementsByLocalName(vertsEl, 'vertex') : [];
        const tEls = trisEl ? childElementsByLocalName(trisEl, 'triangle') : [];

        const vertices = new Float32Array(vEls.length * 3);
        for (let i = 0; i < vEls.length; i++) {
          const v = vEls[i];
          vertices[i * 3] = (Number(v.getAttribute('x')) || 0) * scaleMm;
          vertices[i * 3 + 1] = (Number(v.getAttribute('y')) || 0) * scaleMm;
          vertices[i * 3 + 2] = (Number(v.getAttribute('z')) || 0) * scaleMm;
        }

        const indices = new Uint32Array(tEls.length * 3);
        for (let i = 0; i < tEls.length; i++) {
          const t = tEls[i];
          indices[i * 3] = Number(t.getAttribute('v1')) || 0;
          indices[i * 3 + 1] = Number(t.getAttribute('v2')) || 0;
          indices[i * 3 + 2] = Number(t.getAttribute('v3')) || 0;
        }
        mesh = { vertices, indices };
      }

      const components: ModelComponentRef[] = [];
      const compsEl = childElementsByLocalName(objEl, 'components')[0];
      if (compsEl) {
        for (const cEl of childElementsByLocalName(compsEl, 'component')) {
          const objectId = cEl.getAttribute('objectid') || '';
          if (!objectId) continue;
          const compPath = getAttrIgnoreNs(cEl, 'path');
          components.push({
            objectId,
            path: compPath ? normalizeZipPath(compPath) : undefined,
            transform: parse3mfTransform(cEl.getAttribute('transform')),
          });
        }
      }

      objects.set(id, { id, name, mesh, components });
    }
  }

  const buildItems: Array<{ objectId: string; path?: string; transform: THREE.Matrix4 }> = [];
  const buildEl = childElementsByLocalName(root, 'build')[0];
  if (buildEl) {
    for (const itemEl of childElementsByLocalName(buildEl, 'item')) {
      const objectId = itemEl.getAttribute('objectid') || '';
      if (!objectId) continue;
      const itemPath = getAttrIgnoreNs(itemEl, 'path');
      buildItems.push({
        objectId,
        path: itemPath ? normalizeZipPath(itemPath) : undefined,
        transform: parse3mfTransform(itemEl.getAttribute('transform')),
      });
    }
  }

  return { path: zipPath, scaleMm, objects, buildItems };
}

function collectTransformedTriangles(
  modelsByPath: Map<string, ParsedModelDoc>,
  docPath: string,
  objectId: string,
  matrix: THREE.Matrix4,
  outChunks: Float32Array[],
  depth = 0,
): string | null {
  if (depth > 16) return null;
  const doc = modelsByPath.get(docPath);
  if (!doc) return null;
  const obj = doc.objects.get(objectId);
  if (!obj) return null;

  if (obj.mesh && obj.mesh.indices.length > 0) {
    const { vertices, indices } = obj.mesh;
    const chunk = new Float32Array(indices.length * 3);
    const vec = new THREE.Vector3();
    const flipWinding = matrix.determinant() < 0;

    for (let t = 0; t < indices.length; t += 3) {
      const i0 = indices[t] * 3;
      const i1 = indices[flipWinding ? t + 2 : t + 1] * 3;
      const i2 = indices[flipWinding ? t + 1 : t + 2] * 3;

      vec.set(vertices[i0], vertices[i0 + 1], vertices[i0 + 2]).applyMatrix4(matrix);
      chunk[t * 3] = vec.x;
      chunk[t * 3 + 1] = vec.y;
      chunk[t * 3 + 2] = vec.z;

      vec.set(vertices[i1], vertices[i1 + 1], vertices[i1 + 2]).applyMatrix4(matrix);
      chunk[(t + 1) * 3] = vec.x;
      chunk[(t + 1) * 3 + 1] = vec.y;
      chunk[(t + 1) * 3 + 2] = vec.z;

      vec.set(vertices[i2], vertices[i2 + 1], vertices[i2 + 2]).applyMatrix4(matrix);
      chunk[(t + 2) * 3] = vec.x;
      chunk[(t + 2) * 3 + 1] = vec.y;
      chunk[(t + 2) * 3 + 2] = vec.z;
    }
    outChunks.push(chunk);
  }

  for (const comp of obj.components) {
    const childMat = new THREE.Matrix4().multiplyMatrices(matrix, comp.transform);
    const targetPath = comp.path || docPath;
    collectTransformedTriangles(
      modelsByPath,
      targetPath,
      comp.objectId,
      childMat,
      outChunks,
      depth + 1,
    );
  }

  return obj.name;
}

function buildGeometryFromChunks(chunks: Float32Array[]): THREE.BufferGeometry {
  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(merged, 3));
  geom.computeVertexNormals();
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

function summarizePart(id: string, name: string, geometry: THREE.BufferGeometry): ParsedMeshPart {
  geometry.computeBoundingBox();
  const bb = geometry.boundingBox!;
  const posAttr = geometry.getAttribute('position');
  const idx = geometry.getIndex();
  const triangleCount = idx ? Math.floor(idx.count / 3) : Math.floor((posAttr?.count ?? 0) / 3);
  return {
    id,
    name,
    geometry,
    triangleCount,
    dimensions: [bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z],
    boundsMin: [bb.min.x, bb.min.y, bb.min.z],
    boundsMax: [bb.max.x, bb.max.y, bb.max.z],
  };
}

export async function parseImportedMeshFile(file: File): Promise<ParsedMeshPart[]> {
  const lower = file.name.toLowerCase();
  const buf = await file.arrayBuffer();

  if (lower.endsWith('.stl')) {
    const geom = stlLoader.parse(buf);
    if (!geom.attributes.normal) {
      geom.computeVertexNormals();
    }
    const baseName = file.name.replace(/\.stl$/i, '');
    return [summarizePart('stl_0', baseName, geom)];
  }

  if (!lower.endsWith('.3mf')) {
    throw new Error('Format non supporté. Utilisez un fichier .scad, .stl ou .3mf.');
  }

  const zip = await JSZip.loadAsync(buf);
  const modelsByPath = new Map<string, ParsedModelDoc>();

  const modelPaths = Object.keys(zip.files).filter(
    (p) => !zip.files[p].dir && p.toLowerCase().endsWith('.model'),
  );
  if (modelPaths.length === 0) {
    throw new Error('Archive .3mf invalide : aucun fichier .model trouvé.');
  }

  await Promise.all(
    modelPaths.map(async (p) => {
      const xmlText = await zip.files[p].async('string');
      const norm = normalizeZipPath(p);
      modelsByPath.set(norm, parse3mfModelXml(xmlText, norm));
    }),
  );

  // Locate root 3dmodel.model (via _rels/.rels or conventional 3D/3dmodel.model)
  let rootModelPath = modelPaths.find((p) => normalizeZipPath(p).toLowerCase() === '3d/3dmodel.model');
  if (rootModelPath) rootModelPath = normalizeZipPath(rootModelPath);

  const relsFile = zip.file('_rels/.rels');
  if (relsFile) {
    const relsXml = await relsFile.async('string');
    const relsDoc = new DOMParser().parseFromString(relsXml, 'application/xml');
    const rels = relsDoc.getElementsByTagName('Relationship');
    for (let i = 0; i < rels.length; i++) {
      const type = rels[i].getAttribute('Type') || '';
      const target = rels[i].getAttribute('Target') || '';
      if (type.endsWith('/3dmodel') && target) {
        const candidate = normalizeZipPath(target);
        if (modelsByPath.has(candidate)) {
          rootModelPath = candidate;
          break;
        }
      }
    }
  }
  if (!rootModelPath) {
    rootModelPath = normalizeZipPath(modelPaths[0]);
  }

  const rootDoc = modelsByPath.get(rootModelPath);
  if (!rootDoc) {
    throw new Error('Modèle racine .3mf introuvable.');
  }

  const parts: ParsedMeshPart[] = [];
  if (rootDoc.buildItems.length > 0) {
    rootDoc.buildItems.forEach((item, idx) => {
      const chunks: Float32Array[] = [];
      const targetDoc = item.path || rootModelPath!;
      const resolvedName =
        collectTransformedTriangles(modelsByPath, targetDoc, item.objectId, item.transform, chunks) ||
        `piece_${idx + 1}`;
      if (chunks.length > 0) {
        const geom = buildGeometryFromChunks(chunks);
        parts.push(summarizePart(`item_${idx}`, resolvedName, geom));
      }
    });
  } else {
    // Fallback: export every mesh-bearing object directly
    for (const [objId, obj] of rootDoc.objects.entries()) {
      if (obj.mesh || obj.components.length > 0) {
        const chunks: Float32Array[] = [];
        collectTransformedTriangles(
          modelsByPath,
          rootModelPath,
          objId,
          new THREE.Matrix4(),
          chunks,
        );
        if (chunks.length > 0) {
          const geom = buildGeometryFromChunks(chunks);
          parts.push(summarizePart(`obj_${objId}`, obj.name || `piece_${objId}`, geom));
        }
      }
    }
  }

  if (parts.length === 0) {
    throw new Error('Aucune géométrie 3D exploitable trouvée dans ce fichier .3mf.');
  }

  return parts;
}

export function mergeMeshParts(parts: ParsedMeshPart[], mergedName: string): ParsedMeshPart {
  if (parts.length === 1) {
    return summarizePart(parts[0].id, mergedName, parts[0].geometry.clone());
  }
  const chunks: Float32Array[] = [];
  for (const part of parts) {
    const nonIdx = part.geometry.index ? part.geometry.toNonIndexed() : part.geometry;
    const pos = nonIdx.getAttribute('position');
    if (pos) {
      chunks.push(new Float32Array(pos.array as Float32Array));
    }
    if (nonIdx !== part.geometry) nonIdx.dispose();
  }
  const mergedGeom = buildGeometryFromChunks(chunks);
  return summarizePart('merged', mergedName, mergedGeom);
}

export function centerAndGroundGeometry(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const geom = source.clone();
  geom.computeBoundingBox();
  const bb = geom.boundingBox;
  if (!bb) return geom;

  const cx = (bb.min.x + bb.max.x) / 2;
  const cy = (bb.min.y + bb.max.y) / 2;
  const minZ = bb.min.z;

  geom.translate(-cx, -cy, -minZ);
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

export async function geometryToBinaryStlBuffer(geometry: THREE.BufferGeometry): Promise<ArrayBuffer> {
  const blob = exportBinaryStl(geometry);
  return blob.arrayBuffer();
}

function isPointInLoop2D(px: number, py: number, loop: Pt2D[]): boolean {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const xi = loop[i].x;
    const yi = loop[i].y;
    const xj = loop[j].x;
    const yj = loop[j].y;
    if ((yi > py) !== (yj > py)) {
      const xHit = ((xj - xi) * (py - yi)) / (yj - yi) + xi;
      if (px < xHit) inside = !inside;
    }
  }
  return inside;
}

function isPointInsideLoops2D(px: number, py: number, loops: Pt2D[][]): boolean {
  let hits = 0;
  for (const loop of loops) {
    if (isPointInLoop2D(px, py, loop)) hits++;
  }
  return hits % 2 === 1;
}

function makeReverseBox2D(x0: number, y0: number, x1: number, y1: number): ReverseBox2D {
  const rx0 = Number(x0.toFixed(2));
  const ry0 = Number(y0.toFixed(2));
  const rx1 = Number(x1.toFixed(2));
  const ry1 = Number(y1.toFixed(2));
  return {
    x0: rx0,
    y0: ry0,
    x1: rx1,
    y1: ry1,
    w: Number((rx1 - rx0).toFixed(2)),
    d: Number((ry1 - ry0).toFixed(2)),
    cx: Number(((rx0 + rx1) * 0.5).toFixed(2)),
    cy: Number(((ry0 + ry1) * 0.5).toFixed(2)),
  };
}

function clusterAxisCoords1D(values: number[], tol = 0.2, maxBands = 84): number[] {
  if (values.length === 0) return [];
  const sorted = [...values].sort((a, b) => a - b);
  const clustered: number[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] - clustered[clustered.length - 1] >= tol) {
      clustered.push(sorted[i]);
    }
  }
  if (clustered.length <= maxBands) return clustered;
  // Subsample evenly while preserving exact min/max bounds
  const out: number[] = [clustered[0]];
  const step = (clustered.length - 1) / (maxBands - 1);
  for (let k = 1; k < maxBands - 1; k++) {
    out.push(clustered[Math.round(k * step)]);
  }
  out.push(clustered[clustered.length - 1]);
  return out;
}

function downsampleLoop2D(loop: Pt2D[], maxPts = 42): Array<[number, number]> {
  const simplified = simplifyClosedLoop2D(loop, 0.08);
  let pts = simplified;
  if (pts.length > maxPts) {
    const stride = pts.length / maxPts;
    const sampled: Pt2D[] = [];
    for (let i = 0; i < maxPts; i++) {
      sampled.push(pts[Math.floor(i * stride)]);
    }
    pts = sampled;
  }
  return pts.map((p) => [Number(p.x.toFixed(2)), Number(p.y.toFixed(2))]);
}

function analyzeLoopGeometry(loop: Pt2D[]) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of loop) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const signed = signedArea2D(loop);
  const absArea = Math.abs(signed);
  const w = Math.max(0.01, maxX - minX);
  const d = Math.max(0.01, maxY - minY);
  const fillRatio = absArea / (w * d);
  const simplified = simplifyClosedLoop2D(loop, 0.08);
  const isRectangular = fillRatio > 0.94 && simplified.length <= 8;
  const hasCurves = simplified.length > 10 || fillRatio < 0.88;
  return {
    signedArea: signed,
    absArea,
    bounds: makeReverseBox2D(minX, minY, maxX, maxY),
    isRectangular,
    hasCurves,
    simplifiedLen: simplified.length,
  };
}

function decomposeTierSolidBoxes(
  loops: Pt2D[][],
  outerMinX: number,
  outerMaxX: number,
  outerMinY: number,
  outerMaxY: number,
): ReverseBox2D[] {
  const rawXs: number[] = [outerMinX, outerMaxX];
  const rawYs: number[] = [outerMinY, outerMaxY];
  for (const loop of loops) {
    for (const p of loop) {
      rawXs.push(p.x);
      rawYs.push(p.y);
    }
  }
  const xs = clusterAxisCoords1D(rawXs, 0.25, 72);
  const ys = clusterAxisCoords1D(rawYs, 0.25, 72);
  const nx = xs.length - 1;
  const ny = ys.length - 1;
  if (nx <= 0 || ny <= 0) return [];

  const solid = new Uint8Array(nx * ny);
  const cellArea = new Float32Array(nx * ny);
  let totalSolidArea = 0;

  for (let ix = 0; ix < nx; ix++) {
    const cx = (xs[ix] + xs[ix + 1]) * 0.5;
    const dx = xs[ix + 1] - xs[ix];
    for (let iy = 0; iy < ny; iy++) {
      const cy = (ys[iy] + ys[iy + 1]) * 0.5;
      const dy = ys[iy + 1] - ys[iy];
      const idx = ix * ny + iy;
      if (dx > 0.05 && dy > 0.05 && isPointInsideLoops2D(cx, cy, loops)) {
        solid[idx] = 1;
        const a = dx * dy;
        cellArea[idx] = a;
        totalSolidArea += a;
      }
    }
  }

  if (totalSolidArea <= 0) return [];

  const covered = new Uint8Array(nx * ny);
  const boxes: ReverseBox2D[] = [];
  let coveredArea = 0;
  const targetArea = totalSolidArea * 0.992;

  for (let iter = 0; iter < 36 && coveredArea < targetArea; iter++) {
    let bestArea = 0;
    let bestRect: [number, number, number, number] | null = null;

    for (let ix0 = 0; ix0 < nx; ix0++) {
      for (let iy0 = 0; iy0 < ny; iy0++) {
        const startIdx = ix0 * ny + iy0;
        if (!solid[startIdx] || covered[startIdx]) continue;

        let maxIy1 = ny;
        for (let ix1 = ix0; ix1 < nx; ix1++) {
          if (!solid[ix1 * ny + iy0]) break;
          let iy1 = iy0;
          while (iy1 < maxIy1 && solid[ix1 * ny + iy1]) {
            iy1++;
          }
          maxIy1 = iy1;

          let uncoveredArea = 0;
          for (let ax = ix0; ax <= ix1; ax++) {
            for (let ay = iy0; ay < maxIy1; ay++) {
              const k = ax * ny + ay;
              if (!covered[k]) uncoveredArea += cellArea[k];
            }
          }
          if (uncoveredArea > bestArea) {
            bestArea = uncoveredArea;
            bestRect = [ix0, iy0, ix1, maxIy1 - 1];
          }
        }
      }
    }

    if (!bestRect || bestArea < 0.25) break;
    const [rx0, ry0, rx1, ry1] = bestRect;
    for (let ax = rx0; ax <= rx1; ax++) {
      for (let ay = ry0; ay <= ry1; ay++) {
        covered[ax * ny + ay] = 1;
      }
    }
    coveredArea += bestArea;
    boxes.push(makeReverseBox2D(xs[rx0], ys[ry0], xs[rx1 + 1], ys[ry1 + 1]));
  }

  return boxes;
}

function packVoxelBitsBase64(bits: Uint8Array): string {
  const byteLen = Math.ceil(bits.length / 8);
  const packed = new Uint8Array(byteLen);
  for (let i = 0; i < bits.length; i++) {
    if (bits[i]) {
      packed[i >> 3] |= 1 << (i & 7);
    }
  }
  let bin = '';
  for (let i = 0; i < packed.length; i++) {
    bin += String.fromCharCode(packed[i]);
  }
  return btoa(bin);
}

function rasterizeLoopsIntoVoxelSlice(
  loops: Pt2D[][],
  minX: number,
  spanX: number,
  minY: number,
  spanY: number,
  nx: number,
  ny: number,
  outBits: Uint8Array,
  sliceOffset: number,
): number {
  let filled = 0;
  for (let iy = 0; iy < ny; iy++) {
    const py = minY + ((iy + 0.5) / ny) * spanY;
    const xs: number[] = [];
    for (const loop of loops) {
      for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
        const yi = loop[i].y;
        const yj = loop[j].y;
        if ((yi > py) !== (yj > py)) {
          const xi = loop[i].x;
          const xj = loop[j].x;
          xs.push(((xj - xi) * (py - yi)) / (yj - yi) + xi);
        }
      }
    }
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);

    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xStart = xs[k];
      const xEnd = xs[k + 1];
      const ix0 = Math.max(0, Math.ceil(((xStart - minX) / spanX) * nx - 0.5));
      const ix1 = Math.min(nx - 1, Math.floor(((xEnd - minX) / spanX) * nx - 0.5));
      for (let ix = ix0; ix <= ix1; ix++) {
        const idx = sliceOffset + iy * nx + ix;
        if (!outBits[idx]) {
          outBits[idx] = 1;
          filled++;
        }
      }
    }
  }
  return filled;
}

export function computeVoxelSignatureFromGeometry(
  geometry: THREE.BufferGeometry,
  dims: [number, number, number] = [40, 40, 24],
): ReverseVoxelSignature | undefined {
  geometry.computeBoundingBox();
  const bb = geometry.boundingBox;
  const posAttr = geometry.getAttribute('position');
  const index = geometry.getIndex();
  const triCount = index ? Math.floor(index.count / 3) : Math.floor((posAttr?.count ?? 0) / 3);
  if (!bb || !posAttr || triCount === 0) return undefined;

  const [nx, ny, nz] = dims;
  const spanX = Math.max(0.1, bb.max.x - bb.min.x);
  const spanY = Math.max(0.1, bb.max.y - bb.min.y);
  const spanZ = Math.max(0.1, bb.max.z - bb.min.z);
  const arr = posAttr.array as Float32Array;

  const bits = new Uint8Array(nx * ny * nz);
  let filledCount = 0;

  for (let iz = 0; iz < nz; iz++) {
    const z0 = bb.min.z + (iz / nz) * spanZ;
    const z1 = bb.min.z + ((iz + 1) / nz) * spanZ;
    const zCut = chooseSafeZCut(arr, index, triCount, z0, z1);
    const loops = extractClosedLoopsAtZ(arr, index, triCount, zCut);
    if (loops.length === 0) continue;
    filledCount += rasterizeLoopsIntoVoxelSlice(
      loops,
      bb.min.x,
      spanX,
      bb.min.y,
      spanY,
      nx,
      ny,
      bits,
      iz * nx * ny,
    );
  }

  return {
    dims: [nx, ny, nz],
    boundsMin: [
      Number(bb.min.x.toFixed(2)),
      Number(bb.min.y.toFixed(2)),
      Number(bb.min.z.toFixed(2)),
    ],
    boundsMax: [
      Number(bb.max.x.toFixed(2)),
      Number(bb.max.y.toFixed(2)),
      Number(bb.max.z.toFixed(2)),
    ],
    filledCount,
    bitsBase64: packVoxelBitsBase64(bits),
  };
}

function summarizeReverseTiers(geometry: THREE.BufferGeometry): ReverseTierSummary[] {
  try {
    const { minZ, rawTiers } = extractZSliceTiers(geometry, {
      maxInterior: 18,
      minAreaRatio: 0.00025,
      minAbsAreaMm2: 0.8,
    });

    return rawTiers.slice(0, 14).map((tier, idx) => {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      const outerInfos: Array<{ loop: Pt2D[]; info: ReturnType<typeof analyzeLoopGeometry> }> = [];
      const cavities: ReverseCavitySummary[] = [];

      for (const loop of tier.loops) {
        for (const p of loop) {
          if (p.x < minX) minX = p.x;
          if (p.x > maxX) maxX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.y > maxY) maxY = p.y;
        }
        const info = analyzeLoopGeometry(loop);
        if (info.signedArea < 0) {
          cavities.push({
            bounds: info.bounds,
            areaMm2: Number(info.absArea.toFixed(1)),
            isRectangular: info.isRectangular,
            hasCurves: info.hasCurves,
            ...(info.isRectangular ? {} : { contour: downsampleLoop2D(loop, 36) }),
          });
        } else {
          outerInfos.push({ loop, info });
        }
      }

      cavities.sort((a, b) => b.areaMm2 - a.areaMm2);

      const outerBounds =
        Number.isFinite(minX)
          ? makeReverseBox2D(minX, minY, maxX, maxY)
          : makeReverseBox2D(0, 0, 0, 0);

      const solidBoxes =
        Number.isFinite(minX)
          ? decomposeTierSolidBoxes(tier.loops, minX, maxX, minY, maxY)
          : [];

      const nonRectOuters = outerInfos
        .filter((o) => !o.info.isRectangular)
        .slice(0, 4)
        .map((o) => downsampleLoop2D(o.loop, 44));

      const zStart = Number((tier.zStart - minZ).toFixed(2));
      const zEnd = Number((tier.zEnd - minZ).toFixed(2));

      return {
        index: idx + 1,
        zStart,
        zEnd,
        height: Number((zEnd - zStart).toFixed(2)),
        outerBounds,
        solidBoxes: solidBoxes.slice(0, 32),
        cavities: cavities.slice(0, 24),
        ...(nonRectOuters.length > 0 ? { outerContours: nonRectOuters } : {}),
      };
    });
  } catch {
    return [];
  }
}

function clusterAxisFeatures(
  bins: Map<string, { coordSum: number; areaSum: number; dir: '+' | '-' }>,
  limit: number,
): ReverseFeatureLevel[] {
  return Array.from(bins.values())
    .sort((a, b) => b.areaSum - a.areaSum)
    .slice(0, limit)
    .map((b) => ({
      coord: Number((b.coordSum / b.areaSum).toFixed(2)),
      areaMm2: Number(b.areaSum.toFixed(1)),
      direction: b.dir,
    }))
    .sort((a, b) => a.coord - b.coord);
}

export function extractReverseGeometryReport(
  geometry: THREE.BufferGeometry,
  sourceName: string,
): ReverseGeometryReport {
  const metrics = analyzeZUpGeometry(geometry);
  const posAttr = geometry.getAttribute('position');
  const index = geometry.getIndex();
  const triCount = index ? Math.floor(index.count / 3) : Math.floor((posAttr?.count ?? 0) / 3);
  const arr = (posAttr?.array ?? new Float32Array(0)) as Float32Array;

  const zBins = new Map<string, { coordSum: number; areaSum: number; dir: '+' | '-' }>();
  const xBins = new Map<string, { coordSum: number; areaSum: number; dir: '+' | '-' }>();
  const yBins = new Map<string, { coordSum: number; areaSum: number; dir: '+' | '-' }>();

  const accumulate = (
    map: Map<string, { coordSum: number; areaSum: number; dir: '+' | '-' }>,
    coord: number,
    area: number,
    dir: '+' | '-',
  ) => {
    const bucket = Math.round(coord * 5) / 5; // 0.2 mm clustering
    const key = `${dir}:${bucket.toFixed(1)}`;
    const prev = map.get(key);
    if (prev) {
      prev.coordSum += coord * area;
      prev.areaSum += area;
    } else {
      map.set(key, { coordSum: coord * area, areaSum: area, dir });
    }
  };

  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

    const x0 = arr[i0 * 3], y0 = arr[i0 * 3 + 1], z0 = arr[i0 * 3 + 2];
    const x1 = arr[i1 * 3], y1 = arr[i1 * 3 + 1], z1 = arr[i1 * 3 + 2];
    const x2 = arr[i2 * 3], y2 = arr[i2 * 3 + 1], z2 = arr[i2 * 3 + 2];

    const ax = x1 - x0, ay = y1 - y0, az = z1 - z0;
    const bx = x2 - x0, by = y2 - y0, bz = z2 - z0;
    const cx = ay * bz - az * by;
    const cy = az * bx - ax * bz;
    const cz = ax * by - ay * bx;
    const len = Math.sqrt(cx * cx + cy * cy + cz * cz);
    if (len < 1e-8) continue;

    const area = len * 0.5;
    const nx = cx / len;
    const ny = cy / len;
    const nz = cz / len;

    if (Math.abs(nz) > 0.96) {
      accumulate(zBins, (z0 + z1 + z2) / 3, area, nz >= 0 ? '+' : '-');
    } else if (Math.abs(nx) > 0.96) {
      accumulate(xBins, (x0 + x1 + x2) / 3, area, nx >= 0 ? '+' : '-');
    } else if (Math.abs(ny) > 0.96) {
      accumulate(yBins, (y0 + y1 + y2) / 3, area, ny >= 0 ? '+' : '-');
    }
  }

  const tiers = summarizeReverseTiers(geometry);
  const voxelSignature = computeVoxelSignatureFromGeometry(geometry);

  return {
    sourceName,
    triangleCount: metrics.triangleCount,
    dimensions: metrics.dimensions.map((v) => Number(v.toFixed(2))) as [number, number, number],
    boundsMin: metrics.boundsMin.map((v) => Number(v.toFixed(2))) as [number, number, number],
    boundsMax: metrics.boundsMax.map((v) => Number(v.toFixed(2))) as [number, number, number],
    volumeCm3: Number(metrics.volumeCm3.toFixed(2)),
    surfaceAreaCm2: Number(metrics.surfaceAreaCm2.toFixed(1)),
    isWatertight: metrics.isWatertight,
    zLevels: clusterAxisFeatures(zBins, 20),
    xPlanes: clusterAxisFeatures(xBins, 24),
    yPlanes: clusterAxisFeatures(yBins, 24),
    tiers,
    ...(voxelSignature ? { voxelSignature } : {}),
  };
}

function sampleHeightColor(t: number, out: THREE.Color): void {
  const c = Math.max(0, Math.min(1, t));
  if (c < 0.25) {
    const k = c / 0.25;
    out.setRGB(0.11 + 0.0 * k, 0.31 + 0.41 * k, 0.85 + 0.03 * k);
  } else if (c < 0.5) {
    const k = (c - 0.25) / 0.25;
    out.setRGB(0.11 + 0.03 * k, 0.72 + 0.09 * k, 0.88 - 0.42 * k);
  } else if (c < 0.75) {
    const k = (c - 0.5) / 0.25;
    out.setRGB(0.14 + 0.79 * k, 0.81 - 0.09 * k, 0.46 - 0.41 * k);
  } else {
    const k = (c - 0.75) / 0.25;
    out.setRGB(0.93 + 0.02 * k, 0.72 - 0.45 * k, 0.05 + 0.22 * k);
  }
}

function buildHeightmapColoredGeometry(source: THREE.BufferGeometry): {
  geom: THREE.BufferGeometry;
  minZ: number;
  maxZ: number;
} {
  const geom = source.index ? source.toNonIndexed() : source.clone();
  geom.computeBoundingBox();
  const bb = geom.boundingBox;
  const posAttr = geom.getAttribute('position');
  if (!bb || !posAttr || posAttr.count === 0) {
    return { geom, minZ: 0, maxZ: 1 };
  }
  const minZ = bb.min.z;
  const maxZ = bb.max.z;
  const spanZ = Math.max(0.01, maxZ - minZ);
  const arr = posAttr.array as Float32Array;
  const colors = new Float32Array(posAttr.count * 3);
  const col = new THREE.Color();

  for (let i = 0; i < posAttr.count; i++) {
    const z = arr[i * 3 + 2];
    sampleHeightColor((z - minZ) / spanZ, col);
    colors[i * 3] = col.r;
    colors[i * 3 + 1] = col.g;
    colors[i * 3 + 2] = col.b;
  }
  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return { geom, minZ, maxZ };
}

function pickNiceGridStep(spanMm: number): number {
  if (spanMm <= 40) return 5;
  if (spanMm <= 90) return 10;
  if (spanMm <= 220) return 20;
  return 50;
}

function annotateTopHeightmapCanvas(
  webglCanvas: HTMLCanvasElement,
  width: number,
  height: number,
  centerX: number,
  centerYOpenScad: number,
  halfW: number,
  halfH: number,
  heightMm: number,
): string {
  const overlay = document.createElement('canvas');
  overlay.width = width;
  overlay.height = height;
  const ctx = overlay.getContext('2d');
  if (!ctx) return webglCanvas.toDataURL('image/png');

  ctx.drawImage(webglCanvas, 0, 0);

  const minX = centerX - halfW;
  const maxX = centerX + halfW;
  const minY = centerYOpenScad - halfH;
  const maxY = centerYOpenScad + halfH;
  const step = pickNiceGridStep(Math.max(halfW, halfH) * 1.6);

  const toPxX = (x: number) => ((x - minX) / (maxX - minX)) * width;
  const toPxY = (y: number) => ((maxY - y) / (maxY - minY)) * height;

  ctx.font = '11px monospace';
  ctx.textBaseline = 'middle';

  const startX = Math.ceil(minX / step) * step;
  for (let x = startX; x <= maxX; x += step) {
    const px = Math.round(toPxX(x)) + 0.5;
    if (px < 36 || px > width - 86) continue;
    ctx.strokeStyle = Math.abs(x) < 0.01 ? 'rgba(255,255,255,0.45)' : 'rgba(255,255,255,0.16)';
    ctx.lineWidth = Math.abs(x) < 0.01 ? 1.2 : 1;
    ctx.beginPath();
    ctx.moveTo(px, 24);
    ctx.lineTo(px, height - 24);
    ctx.stroke();

    ctx.fillStyle = 'rgba(226,232,240,0.88)';
    ctx.textAlign = 'center';
    ctx.fillText(`${Math.round(x)}`, px, height - 12);
  }

  const startY = Math.ceil(minY / step) * step;
  for (let y = startY; y <= maxY; y += step) {
    const py = Math.round(toPxY(y)) + 0.5;
    if (py < 26 || py > height - 26) continue;
    ctx.strokeStyle = Math.abs(y) < 0.01 ? 'rgba(255,255,255,0.45)' : 'rgba(255,255,255,0.16)';
    ctx.lineWidth = Math.abs(y) < 0.01 ? 1.2 : 1;
    ctx.beginPath();
    ctx.moveTo(32, py);
    ctx.lineTo(width - 84, py);
    ctx.stroke();

    ctx.fillStyle = 'rgba(226,232,240,0.88)';
    ctx.textAlign = 'left';
    ctx.fillText(`${Math.round(y)}`, 6, py);
  }

  // Title banner
  ctx.fillStyle = 'rgba(15,23,42,0.84)';
  ctx.fillRect(6, 4, 340, 20);
  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'left';
  ctx.fillText(`XY (mm) · Grille ${step} mm · Hauteur Z = ${heightMm.toFixed(1)} mm`, 12, 14);

  // Z-height color legend bar on right
  const barX = width - 66;
  const barY = 44;
  const barW = 16;
  const barH = height - 88;
  ctx.fillStyle = 'rgba(15,23,42,0.84)';
  ctx.fillRect(barX - 8, barY - 22, 70, barH + 38);

  const tmpCol = new THREE.Color();
  for (let i = 0; i < barH; i++) {
    const t = 1 - i / Math.max(1, barH - 1);
    sampleHeightColor(t, tmpCol);
    ctx.fillStyle = `rgb(${Math.round(tmpCol.r * 255)},${Math.round(tmpCol.g * 255)},${Math.round(tmpCol.b * 255)})`;
    ctx.fillRect(barX, barY + i, barW, 1);
  }
  ctx.strokeStyle = 'rgba(255,255,255,0.45)';
  ctx.strokeRect(barX, barY, barW, barH);

  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'left';
  ctx.fillText('Z (mm)', barX - 2, barY - 11);
  for (let s = 0; s <= 4; s++) {
    const frac = s / 4;
    const zVal = heightMm * (1 - frac);
    const ly = barY + frac * barH;
    ctx.fillText(zVal.toFixed(1), barX + barW + 5, ly);
  }

  return overlay.toDataURL('image/png');
}

function annotateProfileXrayCanvas(
  webglCanvas: HTMLCanvasElement,
  width: number,
  height: number,
  horizCenter: number,
  halfW: number,
  halfH: number,
  centerZWorld: number,
  minZWorld: number,
  axisLabel: string,
): string {
  const overlay = document.createElement('canvas');
  overlay.width = width;
  overlay.height = height;
  const ctx = overlay.getContext('2d');
  if (!ctx) return webglCanvas.toDataURL('image/png');

  ctx.drawImage(webglCanvas, 0, 0);

  const minH = horizCenter - halfW;
  const maxH = horizCenter + halfW;
  const minZ = centerZWorld - halfH - minZWorld;
  const maxZ = centerZWorld + halfH - minZWorld;

  const stepH = pickNiceGridStep(halfW * 1.6);
  const stepZ = pickNiceGridStep(halfH * 1.4);

  const toPxX = (v: number) => ((v - minH) / (maxH - minH)) * width;
  const toPxY = (z: number) => ((maxZ - z) / (maxZ - minZ)) * height;

  ctx.font = '11px monospace';
  ctx.textBaseline = 'middle';

  for (let z = 0; z <= maxZ; z += stepZ) {
    const py = Math.round(toPxY(z)) + 0.5;
    if (py < 24 || py > height - 24) continue;
    ctx.strokeStyle = z === 0 ? 'rgba(251,191,36,0.5)' : 'rgba(148,163,184,0.22)';
    ctx.lineWidth = z === 0 ? 1.2 : 1;
    ctx.beginPath();
    ctx.moveTo(40, py);
    ctx.lineTo(width - 12, py);
    ctx.stroke();

    ctx.fillStyle = z === 0 ? '#fcd34d' : 'rgba(226,232,240,0.88)';
    ctx.textAlign = 'left';
    ctx.fillText(`Z${Math.round(z)}`, 6, py);
  }

  const startH = Math.ceil(minH / stepH) * stepH;
  for (let h = startH; h <= maxH; h += stepH) {
    const px = Math.round(toPxX(h)) + 0.5;
    if (px < 44 || px > width - 16) continue;
    ctx.strokeStyle = 'rgba(148,163,184,0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px, 24);
    ctx.lineTo(px, height - 22);
    ctx.stroke();

    ctx.fillStyle = 'rgba(226,232,240,0.85)';
    ctx.textAlign = 'center';
    ctx.fillText(`${Math.round(h)}`, px, height - 11);
  }

  ctx.fillStyle = 'rgba(15,23,42,0.84)';
  ctx.fillRect(6, 4, 300, 20);
  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'left';
  ctx.fillText(`Rayons X ${axisLabel} (arêtes internes visibles)`, 12, 14);

  return overlay.toDataURL('image/png');
}

export function renderMultiviewSnapshots(geometry: THREE.BufferGeometry): MultiviewSnapshot[] {
  const width = 960;
  const height = 720;
  let renderer: THREE.WebGLRenderer | null = null;
  let meshGeom: THREE.BufferGeometry | null = null;
  let heightGeom: THREE.BufferGeometry | null = null;
  let edgesGeom: THREE.EdgesGeometry | null = null;
  let meshMat: THREE.MeshStandardMaterial | null = null;
  let heightMat: THREE.MeshBasicMaterial | null = null;
  let xrayMat: THREE.MeshBasicMaterial | null = null;
  let edgeMat: THREE.LineBasicMaterial | null = null;
  let xrayEdgeMat: THREE.LineBasicMaterial | null = null;

  try {
    renderer = new THREE.WebGLRenderer({
      antialias: true,
      preserveDrawingBuffer: true,
      alpha: false,
    });
    renderer.setSize(width, height, false);
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0f141c);

    const hemi = new THREE.HemisphereLight(0xf8fafc, 0x334155, 1.2);
    scene.add(hemi);
    const key = new THREE.DirectionalLight(0xfff7ed, 1.4);
    key.position.set(160, 240, 140);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0x93c5fd, 0.95);
    fill.position.set(-160, 140, -160);
    scene.add(fill);

    const cadGroup = new THREE.Group();
    cadGroup.rotation.x = -Math.PI / 2;
    scene.add(cadGroup);

    meshGeom = geometry.clone();
    meshMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      roughness: 0.5,
      metalness: 0.04,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(meshGeom, meshMat);
    cadGroup.add(mesh);

    const hData = buildHeightmapColoredGeometry(geometry);
    heightGeom = hData.geom;
    heightMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      side: THREE.DoubleSide,
    });
    const heightMesh = new THREE.Mesh(heightGeom, heightMat);
    heightMesh.visible = false;
    cadGroup.add(heightMesh);

    xrayMat = new THREE.MeshBasicMaterial({
      color: 0x64748b,
      transparent: true,
      opacity: 0.2,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const xrayMesh = new THREE.Mesh(meshGeom, xrayMat);
    xrayMesh.visible = false;
    cadGroup.add(xrayMesh);

    edgesGeom = new THREE.EdgesGeometry(meshGeom, 18);
    edgeMat = new THREE.LineBasicMaterial({
      color: 0x0f172a,
      transparent: true,
      opacity: 0.85,
    });
    xrayEdgeMat = new THREE.LineBasicMaterial({
      color: 0xf1f5f9,
      transparent: true,
      opacity: 0.88,
    });
    const edges = new THREE.LineSegments(edgesGeom, edgeMat);
    cadGroup.add(edges);

    const box = new THREE.Box3().setFromObject(cadGroup);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    const maxDim = Math.max(size.x, size.y, size.z, 10);
    const dist = maxDim * 2.2;
    const aspect = width / height;

    const snaps: MultiviewSnapshot[] = [];

    // 1. Top-down Z-heightmap with millimeter coordinate grid (most informative view)
    mesh.visible = false;
    heightMesh.visible = true;
    xrayMesh.visible = false;
    edges.material = edgeMat;
    {
      const pad = 1.28;
      const halfH = Math.max(size.z * pad * 0.5, (size.x * pad * 0.5) / aspect, 5);
      const halfW = halfH * aspect;
      const ortho = new THREE.OrthographicCamera(-halfW, halfW, halfH, -halfH, 0.1, 4000);
      ortho.position.set(center.x, center.y + dist, center.z);
      ortho.up.set(0, 0, -1);
      ortho.lookAt(center);
      ortho.updateProjectionMatrix();
      renderer.render(scene, ortho);
      snaps.push({
        label: 'Vue de dessus orthographique — Carte d’altitude Z + grille en mm (XY)',
        dataUrl: annotateTopHeightmapCanvas(
          renderer.domElement,
          width,
          height,
          center.x,
          -center.z,
          halfW,
          halfH,
          hData.maxZ - hData.minZ,
        ),
      });
    }

    // 2 & 3. Dual opposite 3/4 isometric views so no internal wall hides reliefs behind it
    mesh.visible = true;
    heightMesh.visible = false;
    xrayMesh.visible = false;
    edges.material = edgeMat;

    const perspFront = new THREE.PerspectiveCamera(36, aspect, 0.5, 4000);
    perspFront.position.set(
      center.x + dist * 0.72,
      center.y + dist * 0.62,
      center.z + dist * 0.78,
    );
    perspFront.lookAt(center);
    renderer.render(scene, perspFront);
    snaps.push({
      label: 'Vue isométrique 3/4 avant (+X, +Y, +Z)',
      dataUrl: renderer.domElement.toDataURL('image/png'),
    });

    const perspOpp = new THREE.PerspectiveCamera(36, aspect, 0.5, 4000);
    perspOpp.position.set(
      center.x - dist * 0.72,
      center.y + dist * 0.62,
      center.z - dist * 0.78,
    );
    perspOpp.lookAt(center);
    renderer.render(scene, perspOpp);
    snaps.push({
      label: 'Vue isométrique 3/4 opposée (-X, -Y, +Z)',
      dataUrl: renderer.domElement.toDataURL('image/png'),
    });

    // 4 & 5. X-ray orthographic profile views (XZ & YZ) revealing all internal step/wall heights
    mesh.visible = false;
    xrayMesh.visible = true;
    edges.material = xrayEdgeMat;

    {
      const pad = 1.28;
      const halfH = Math.max(size.y * pad * 0.5, (size.x * pad * 0.5) / aspect, 5);
      const halfW = halfH * aspect;
      const ortho = new THREE.OrthographicCamera(-halfW, halfW, halfH, -halfH, 0.1, 4000);
      ortho.position.set(center.x, center.y, center.z + dist);
      ortho.up.set(0, 1, 0);
      ortho.lookAt(center);
      ortho.updateProjectionMatrix();
      renderer.render(scene, ortho);
      snaps.push({
        label: 'Vue de face orthographique transparente XZ (hauteurs internes en mm)',
        dataUrl: annotateProfileXrayCanvas(
          renderer.domElement,
          width,
          height,
          center.x,
          halfW,
          halfH,
          center.y,
          box.min.y,
          'XZ (X vs Z)',
        ),
      });
    }

    {
      const pad = 1.28;
      const halfH = Math.max(size.y * pad * 0.5, (size.z * pad * 0.5) / aspect, 5);
      const halfW = halfH * aspect;
      const ortho = new THREE.OrthographicCamera(-halfW, halfW, halfH, -halfH, 0.1, 4000);
      ortho.position.set(center.x + dist, center.y, center.z);
      ortho.up.set(0, 1, 0);
      ortho.lookAt(center);
      ortho.updateProjectionMatrix();
      renderer.render(scene, ortho);
      snaps.push({
        label: 'Vue de droite orthographique transparente YZ (hauteurs internes en mm)',
        dataUrl: annotateProfileXrayCanvas(
          renderer.domElement,
          width,
          height,
          -center.z,
          halfW,
          halfH,
          center.y,
          box.min.y,
          'YZ (Y vs Z)',
        ),
      });
    }

    return snaps;
  } catch {
    return [];
  } finally {
    meshGeom?.dispose();
    heightGeom?.dispose();
    edgesGeom?.dispose();
    meshMat?.dispose();
    heightMat?.dispose();
    xrayMat?.dispose();
    edgeMat?.dispose();
    xrayEdgeMat?.dispose();
    if (renderer) {
      const gl = renderer.getContext();
      renderer.dispose();
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    }
  }
}

export function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}

function annotateDiffPreviewCanvas(
  webglCanvas: HTMLCanvasElement,
  width: number,
  height: number,
  halfPanelW: number,
  title: string,
  accentHex: string,
  orthoCenterX: number,
  orthoCenterY: number,
  orthoHalfW: number,
  orthoHalfH: number,
  emptyNotice?: string,
): string {
  const overlay = document.createElement('canvas');
  overlay.width = width;
  overlay.height = height;
  const ctx = overlay.getContext('2d');
  if (!ctx) return webglCanvas.toDataURL('image/png');
  ctx.drawImage(webglCanvas, 0, 0);

  // Draw crisp XY millimeter grid on the left orthographic half (0..halfPanelW)
  const minX = orthoCenterX - orthoHalfW;
  const maxX = orthoCenterX + orthoHalfW;
  const minY = orthoCenterY - orthoHalfH;
  const maxY = orthoCenterY + orthoHalfH;
  const step = pickNiceGridStep(Math.max(orthoHalfW, orthoHalfH) * 1.6);

  const toPxX = (x: number) => ((x - minX) / (maxX - minX)) * halfPanelW;
  const toPxY = (y: number) => ((maxY - y) / (maxY - minY)) * height;

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, halfPanelW, height);
  ctx.clip();

  ctx.font = '10px monospace';
  ctx.textBaseline = 'middle';

  const startX = Math.ceil(minX / step) * step;
  for (let x = startX; x <= maxX; x += step) {
    const px = Math.round(toPxX(x)) + 0.5;
    if (px < 30 || px > halfPanelW - 14) continue;
    ctx.strokeStyle = Math.abs(x) < 0.01 ? 'rgba(255,255,255,0.42)' : 'rgba(255,255,255,0.14)';
    ctx.lineWidth = Math.abs(x) < 0.01 ? 1.2 : 1;
    ctx.beginPath();
    ctx.moveTo(px, 34);
    ctx.lineTo(px, height - 20);
    ctx.stroke();

    ctx.fillStyle = 'rgba(226,232,240,0.85)';
    ctx.textAlign = 'center';
    ctx.fillText(`${Math.round(x)}`, px, height - 10);
  }

  const startY = Math.ceil(minY / step) * step;
  for (let y = startY; y <= maxY; y += step) {
    const py = Math.round(toPxY(y)) + 0.5;
    if (py < 36 || py > height - 22) continue;
    ctx.strokeStyle = Math.abs(y) < 0.01 ? 'rgba(255,255,255,0.42)' : 'rgba(255,255,255,0.14)';
    ctx.lineWidth = Math.abs(y) < 0.01 ? 1.2 : 1;
    ctx.beginPath();
    ctx.moveTo(28, py);
    ctx.lineTo(halfPanelW - 8, py);
    ctx.stroke();

    ctx.fillStyle = 'rgba(226,232,240,0.85)';
    ctx.textAlign = 'left';
    ctx.fillText(`${Math.round(y)}`, 4, py);
  }
  ctx.restore();

  // Divider between top ortho and 3/4 iso panels
  ctx.strokeStyle = 'rgba(148,163,184,0.35)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(halfPanelW + 0.5, 0);
  ctx.lineTo(halfPanelW + 0.5, height);
  ctx.stroke();

  // Title banner top-left
  ctx.fillStyle = 'rgba(13,16,20,0.90)';
  ctx.fillRect(8, 8, Math.min(halfPanelW - 16, 420), 24);
  ctx.fillStyle = accentHex;
  ctx.fillRect(8, 8, 4, 24);
  ctx.font = 'bold 11px monospace';
  ctx.fillStyle = '#f8fafc';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(`${title} · Dessus XY (${step} mm)`, 18, 20);

  // Right panel label
  ctx.fillStyle = 'rgba(13,16,20,0.86)';
  ctx.fillRect(halfPanelW + 8, 8, 120, 22);
  ctx.font = '11px monospace';
  ctx.fillStyle = '#cbd5e1';
  ctx.fillText('Vue 3/4 iso', halfPanelW + 16, 19);

  if (emptyNotice) {
    ctx.fillStyle = 'rgba(15,23,42,0.86)';
    ctx.fillRect(halfPanelW + 8, height - 34, 260, 24);
    ctx.font = '11px monospace';
    ctx.fillStyle = '#94a3b8';
    ctx.fillText(emptyNotice, halfPanelW + 16, height - 22);
  }
  return overlay.toDataURL('image/png');
}

export function renderBooleanDiffPreviews(
  sourceGeometry: THREE.BufferGeometry,
  options: {
    generatedStlBase64?: string;
    missingStlBase64?: string;
    extraStlBase64?: string;
  },
): BooleanDiffSnapshots {
  const width = 960;
  const height = 440;
  const halfPanelW = width / 2;
  const panelAspect = halfPanelW / height;
  let renderer: THREE.WebGLRenderer | null = null;
  const disposables: Array<{ dispose: () => void }> = [];

  const tryParseStl = (b64?: string): THREE.BufferGeometry | null => {
    if (!b64) return null;
    try {
      const geom = stlLoader.parse(base64ToArrayBuffer(b64));
      const pos = geom.getAttribute('position');
      if (!pos || pos.count === 0) {
        geom.dispose();
        return null;
      }
      geom.computeVertexNormals();
      disposables.push(geom);
      return geom;
    } catch {
      return null;
    }
  };

  try {
    renderer = new THREE.WebGLRenderer({
      antialias: true,
      preserveDrawingBuffer: true,
      alpha: false,
    });
    renderer.setSize(width, height, false);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.autoClear = false;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0b0f14);

    const hemi = new THREE.HemisphereLight(0xf8fafc, 0x334155, 1.25);
    scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 1.35);
    key.position.set(160, 240, 140);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0x93c5fd, 0.9);
    fill.position.set(-160, 140, -160);
    scene.add(fill);

    const cadGroup = new THREE.Group();
    cadGroup.rotation.x = -Math.PI / 2;
    scene.add(cadGroup);

    const srcGhostGeom = sourceGeometry.clone();
    disposables.push(srcGhostGeom);
    const genGhostGeom = tryParseStl(options.generatedStlBase64) ?? srcGhostGeom;
    const missingGeom = tryParseStl(options.missingStlBase64);
    const extraGeom = tryParseStl(options.extraStlBase64);

    const ghostMat = new THREE.MeshBasicMaterial({
      color: 0x64748b,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const ghostEdgeMat = new THREE.LineBasicMaterial({
      color: 0x94a3b8,
      transparent: true,
      opacity: 0.32,
    });
    const missingMat = new THREE.MeshStandardMaterial({
      color: 0xf59e0b,
      emissive: 0x78350f,
      emissiveIntensity: 0.35,
      roughness: 0.4,
      metalness: 0.05,
      side: THREE.DoubleSide,
    });
    const missingEdgeMat = new THREE.LineBasicMaterial({
      color: 0xfde68a,
      transparent: true,
      opacity: 0.9,
    });
    const extraMat = new THREE.MeshStandardMaterial({
      color: 0x06b6d4,
      emissive: 0x164e63,
      emissiveIntensity: 0.35,
      roughness: 0.4,
      metalness: 0.05,
      side: THREE.DoubleSide,
    });
    const extraEdgeMat = new THREE.LineBasicMaterial({
      color: 0xa5f3fc,
      transparent: true,
      opacity: 0.9,
    });
    disposables.push(ghostMat, ghostEdgeMat, missingMat, missingEdgeMat, extraMat, extraEdgeMat);

    // Camera framing from source geometry bounds
    const frameMesh = new THREE.Mesh(srcGhostGeom, ghostMat);
    cadGroup.add(frameMesh);
    const box = new THREE.Box3().setFromObject(cadGroup);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);
    cadGroup.remove(frameMesh);

    const maxDim = Math.max(size.x, size.y, size.z, 10);
    const dist = maxDim * 2.15;

    // Left viewport: orthographic top-down (+Z) with mm grid
    const pad = 1.24;
    const orthoHalfH = Math.max(size.z * pad * 0.5, (size.x * pad * 0.5) / panelAspect, 5);
    const orthoHalfW = orthoHalfH * panelAspect;
    const orthoCam = new THREE.OrthographicCamera(
      -orthoHalfW,
      orthoHalfW,
      orthoHalfH,
      -orthoHalfH,
      0.1,
      4000,
    );
    orthoCam.position.set(center.x, center.y + dist, center.z);
    orthoCam.up.set(0, 0, -1);
    orthoCam.lookAt(center);
    orthoCam.updateProjectionMatrix();

    // Right viewport: 3/4 isometric perspective
    const isoCam = new THREE.PerspectiveCamera(36, panelAspect, 0.5, 4000);
    isoCam.position.set(center.x + dist * 0.72, center.y + dist * 0.62, center.z + dist * 0.78);
    isoCam.lookAt(center);

    const renderDiffScene = (
      ghostG: THREE.BufferGeometry,
      diffG: THREE.BufferGeometry | null,
      diffM: THREE.Material,
      diffEM: THREE.LineBasicMaterial,
    ) => {
      cadGroup.clear();
      const gMesh = new THREE.Mesh(ghostG, ghostMat);
      const gEdgesGeom = new THREE.EdgesGeometry(ghostG, 22);
      disposables.push(gEdgesGeom);
      const gEdges = new THREE.LineSegments(gEdgesGeom, ghostEdgeMat);
      cadGroup.add(gMesh, gEdges);

      if (diffG) {
        const dMesh = new THREE.Mesh(diffG, diffM);
        const dEdgesGeom = new THREE.EdgesGeometry(diffG, 20);
        disposables.push(dEdgesGeom);
        const dEdges = new THREE.LineSegments(dEdgesGeom, diffEM);
        cadGroup.add(dMesh, dEdges);
      }

      renderer!.setScissorTest(true);

      renderer!.setViewport(0, 0, halfPanelW, height);
      renderer!.setScissor(0, 0, halfPanelW, height);
      renderer!.clear(true, true, true);
      renderer!.render(scene, orthoCam);

      renderer!.setViewport(halfPanelW, 0, halfPanelW, height);
      renderer!.setScissor(halfPanelW, 0, halfPanelW, height);
      renderer!.clear(true, true, true);
      renderer!.render(scene, isoCam);

      renderer!.setScissorTest(false);
    };

    renderDiffScene(genGhostGeom, missingGeom, missingMat, missingEdgeMat);
    const missingImageDataUrl = annotateDiffPreviewCanvas(
      renderer.domElement,
      width,
      height,
      halfPanelW,
      'Avant - Apres (manquant)',
      '#f59e0b',
      center.x,
      -center.z,
      orthoHalfW,
      orthoHalfH,
      missingGeom ? undefined : 'Aucun volume manquant notable',
    );

    renderDiffScene(srcGhostGeom, extraGeom, extraMat, extraEdgeMat);
    const extraImageDataUrl = annotateDiffPreviewCanvas(
      renderer.domElement,
      width,
      height,
      halfPanelW,
      'Apres - Avant (en trop)',
      '#06b6d4',
      center.x,
      -center.z,
      orthoHalfW,
      orthoHalfH,
      extraGeom ? undefined : 'Aucun debordement notable',
    );

    return { missingImageDataUrl, extraImageDataUrl };
  } catch {
    return { missingImageDataUrl: '', extraImageDataUrl: '' };
  } finally {
    for (const d of disposables) {
      d.dispose();
    }
    if (renderer) {
      const gl = renderer.getContext();
      renderer.dispose();
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    }
  }
}

export function renderGeneratedIsoComparisonSnapshot(
  generatedStlBase64?: string,
  label = 'Modèle généré actuel ("Après") — Vue isométrique 3/4 (+X, +Y, +Z)',
): MultiviewSnapshot | null {
  if (!generatedStlBase64) return null;
  const width = 960;
  const height = 720;
  let renderer: THREE.WebGLRenderer | null = null;
  const disposables: Array<{ dispose: () => void }> = [];

  try {
    const geom = stlLoader.parse(base64ToArrayBuffer(generatedStlBase64));
    const pos = geom.getAttribute('position');
    if (!pos || pos.count === 0) {
      geom.dispose();
      return null;
    }
    geom.computeVertexNormals();
    disposables.push(geom);

    renderer = new THREE.WebGLRenderer({
      antialias: true,
      preserveDrawingBuffer: true,
      alpha: false,
    });
    renderer.setSize(width, height, false);
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0f141c);

    const hemi = new THREE.HemisphereLight(0xf8fafc, 0x334155, 1.2);
    scene.add(hemi);
    const key = new THREE.DirectionalLight(0xfff7ed, 1.4);
    key.position.set(160, 240, 140);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0x93c5fd, 0.95);
    fill.position.set(-160, 140, -160);
    scene.add(fill);

    const cadGroup = new THREE.Group();
    cadGroup.rotation.x = -Math.PI / 2;
    scene.add(cadGroup);

    const meshMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      roughness: 0.5,
      metalness: 0.04,
      side: THREE.DoubleSide,
    });
    const edgeMat = new THREE.LineBasicMaterial({
      color: 0x0f172a,
      transparent: true,
      opacity: 0.85,
    });
    const edgesGeom = new THREE.EdgesGeometry(geom, 18);
    disposables.push(meshMat, edgeMat, edgesGeom);

    const mesh = new THREE.Mesh(geom, meshMat);
    const edges = new THREE.LineSegments(edgesGeom, edgeMat);
    cadGroup.add(mesh, edges);

    const box = new THREE.Box3().setFromObject(cadGroup);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    const maxDim = Math.max(size.x, size.y, size.z, 10);
    const dist = maxDim * 2.2;
    const persp = new THREE.PerspectiveCamera(36, width / height, 0.5, 4000);
    persp.position.set(
      center.x + dist * 0.72,
      center.y + dist * 0.62,
      center.z + dist * 0.78,
    );
    persp.lookAt(center);
    renderer.render(scene, persp);

    return {
      label,
      dataUrl: renderer.domElement.toDataURL('image/png'),
    };
  } catch {
    return null;
  } finally {
    for (const d of disposables) {
      d.dispose();
    }
    if (renderer) {
      const gl = renderer.getContext();
      renderer.dispose();
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    }
  }
}

export function buildBooleanRemixTemplate(
  assetName: string,
  dims: [number, number, number],
): string {
  const [w, d, h] = dims;
  const safeW = Math.max(10, Math.round(w));
  const safeD = Math.max(10, Math.round(d));
  const safeH = Math.max(4, Math.round(h));

  return `include <BOSL2/std.scad>

// Maillage importé : ${assetName} (${w.toFixed(1)} × ${d.toFixed(1)} × ${h.toFixed(1)} mm)
// Modifiez directement ces paramètres pour retailler, rabaisser ou percer la pièce :

rabaisser_sommet_mm = 0.0; // [0:0.2:${safeH}]
rabaisser_fond_mm = 0.0; // [0:0.2:${Math.max(2, Math.round(safeH / 2))}]
ajout_epaisseur_bord_mm = 0.0; // [0:0.2:5.0]
ajouter_perce_m3 = false;
perce_x = 0; // [-${Math.round(safeW / 2)}:1:${Math.round(safeW / 2)}]
perce_y = 0; // [-${Math.round(safeD / 2)}:1:${Math.round(safeD / 2)}]
$fn = 24; // [12:4:64]

difference() {
    union() {
        // Translation verticale si rabaissement du fond
        down(rabaisser_fond_mm)
        import("${assetName}", convexity=6);

        // Renfort périmétrique extérieur optionnel
        if (ajout_epaisseur_bord_mm > 0) {
            rect_tube(
                size=[${w.toFixed(2)} + 2 * ajout_epaisseur_bord_mm, ${d.toFixed(2)} + 2 * ajout_epaisseur_bord_mm],
                wall=ajout_epaisseur_bord_mm + 0.4,
                h=max(0.5, ${h.toFixed(2)} - rabaisser_sommet_mm - rabaisser_fond_mm),
                anchor=BOTTOM
            );
        }
    }

    // Coupe nette sous Z=0 si le fond a été rabaissé
    if (rabaisser_fond_mm > 0) {
        down(rabaisser_fond_mm + 1)
        cuboid([${safeW + 40}, ${safeD + 40}, rabaisser_fond_mm + 1], anchor=BOTTOM);
    }

    // Rabaissement de la hauteur totale depuis le haut
    if (rabaisser_sommet_mm > 0) {
        up(max(0.2, ${h.toFixed(2)} - rabaisser_fond_mm - rabaisser_sommet_mm))
        cuboid([${safeW + 40}, ${safeD + 40}, rabaisser_sommet_mm + 20], anchor=BOTTOM);
    }

    // Exemple de perçage M3 paramétrique
    if (ajouter_perce_m3) {
        translate([perce_x, perce_y, -1])
        cyl(d=3.4, h=${safeH + 20}, anchor=BOTTOM);
    }
}
`;
}

interface Pt2D {
  x: number;
  y: number;
}

interface Seg2D {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  used: boolean;
}

export interface LocalSliceScadResult {
  scadCode: string;
  tierCount: number;
  loopCount: number;
  totalHeightMm: number;
}

function quantKey2D(x: number, y: number): string {
  return `${Math.round(x * 1000)},${Math.round(y * 1000)}`;
}

function signedArea2D(pts: Pt2D[]): number {
  let area2 = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    area2 += a.x * b.y - b.x * a.y;
  }
  return area2 * 0.5;
}

function simplifyClosedLoop2D(rawPts: Pt2D[], colinearTolMm = 0.015): Pt2D[] {
  // Remove consecutive near-duplicates
  const pts: Pt2D[] = [];
  for (const p of rawPts) {
    const prev = pts[pts.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 0.002) {
      pts.push(p);
    }
  }
  if (pts.length > 2 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) <= 0.002) {
    pts.pop();
  }
  if (pts.length < 3) return pts;

  let changed = true;
  let guard = 0;
  while (changed && pts.length > 3 && guard < 12) {
    changed = false;
    guard++;
    for (let i = pts.length - 1; i >= 0 && pts.length > 3; i--) {
      const prev = pts[(i - 1 + pts.length) % pts.length];
      const curr = pts[i];
      const next = pts[(i + 1) % pts.length];
      const vx = next.x - prev.x;
      const vy = next.y - prev.y;
      const segLen = Math.hypot(vx, vy);
      if (segLen < 1e-6) {
        pts.splice(i, 1);
        changed = true;
        continue;
      }
      // Perpendicular distance from curr to prev->next
      const cross = Math.abs(vx * (curr.y - prev.y) - vy * (curr.x - prev.x));
      const perpDist = cross / segLen;
      // Ensure curr lies forward between prev and next (not a sharp spike reversal)
      const dot = (curr.x - prev.x) * (next.x - curr.x) + (curr.y - prev.y) * (next.y - curr.y);
      if (perpDist <= colinearTolMm && dot >= 0) {
        pts.splice(i, 1);
        changed = true;
      }
    }
  }
  return pts;
}

function extractClosedLoopsAtZ(
  arr: Float32Array,
  index: THREE.BufferAttribute | null,
  triCount: number,
  zCut: number,
): Pt2D[][] {
  const segments: Seg2D[] = [];

  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

    const x0 = arr[i0 * 3], y0 = arr[i0 * 3 + 1], z0 = arr[i0 * 3 + 2];
    const x1 = arr[i1 * 3], y1 = arr[i1 * 3 + 1], z1 = arr[i1 * 3 + 2];
    const x2 = arr[i2 * 3], y2 = arr[i2 * 3 + 1], z2 = arr[i2 * 3 + 2];

    const a0 = z0 > zCut;
    const a1 = z1 > zCut;
    const a2 = z2 > zCut;
    if (a0 === a1 && a1 === a2) continue;

    // Cross product (v1 - v0) x (v2 - v0) -> XY outward normal (cx, cy)
    const ux = x1 - x0, uy = y1 - y0, uz = z1 - z0;
    const vx = x2 - x0, vy = y2 - y0, vz = z2 - z0;
    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;

    // Identify unique vertex on one side of zCut
    let ax0: number, ay0: number, az0: number;
    let bx0: number, by0: number, bz0: number;
    let cx0: number, cy0: number, cz0: number;

    if (a0 !== a1 && a0 !== a2) {
      ax0 = x0; ay0 = y0; az0 = z0;
      bx0 = x1; by0 = y1; bz0 = z1;
      cx0 = x2; cy0 = y2; cz0 = z2;
    } else if (a1 !== a0 && a1 !== a2) {
      ax0 = x1; ay0 = y1; az0 = z1;
      bx0 = x0; by0 = y0; bz0 = z0;
      cx0 = x2; cy0 = y2; cz0 = z2;
    } else {
      ax0 = x2; ay0 = y2; az0 = z2;
      bx0 = x0; by0 = y0; bz0 = z0;
      cx0 = x1; cy0 = y1; cz0 = z1;
    }

    const t1 = (zCut - az0) / (bz0 - az0);
    const t2 = (zCut - az0) / (cz0 - az0);
    let px1 = ax0 + t1 * (bx0 - ax0);
    let py1 = ay0 + t1 * (by0 - ay0);
    let px2 = ax0 + t2 * (cx0 - ax0);
    let py2 = ay0 + t2 * (cy0 - ay0);

    const dx = px2 - px1;
    const dy = py2 - py1;
    if (Math.hypot(dx, dy) < 1e-5) continue;

    // Orient segment so outward solid normal (cx, cy) sits on right-hand side (dy, -dx):
    // CCW for outer boundaries, CW for inner holes.
    if (dy * cx - dx * cy < 0) {
      const tx = px1;
      const ty = py1;
      px1 = px2;
      py1 = py2;
      px2 = tx;
      py2 = ty;
    }

    segments.push({ ax: px1, ay: py1, bx: px2, by: py2, used: false });
  }

  if (segments.length < 3) return [];

  const startMap = new Map<string, number[]>();
  for (let i = 0; i < segments.length; i++) {
    const key = quantKey2D(segments[i].ax, segments[i].ay);
    const bucket = startMap.get(key);
    if (bucket) bucket.push(i);
    else startMap.set(key, [i]);
  }

  const findNextSegment = (cx: number, cy: number): number => {
    const qx = Math.round(cx * 1000);
    const qy = Math.round(cy * 1000);

    // 1. Exact & 1-micron neighbor lookup
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = startMap.get(`${qx + dx},${qy + dy}`);
        if (!list) continue;
        for (const idx of list) {
          const s = segments[idx];
          if (s.used) continue;
          const d = Math.hypot(s.ax - cx, s.ay - cy);
          if (d < bestDist) {
            bestDist = d;
            bestIdx = idx;
          }
        }
      }
    }
    if (bestIdx !== -1 && bestDist <= 0.01) {
      return bestIdx;
    }

    // 2. Fallback bridge up to 0.25 mm for slightly non-watertight STL files
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      if (s.used) continue;
      const d = Math.hypot(s.ax - cx, s.ay - cy);
      if (d < 0.25 && d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  const loops: Pt2D[][] = [];

  for (let i = 0; i < segments.length; i++) {
    if (segments[i].used) continue;
    segments[i].used = true;

    const chain: Pt2D[] = [
      { x: segments[i].ax, y: segments[i].ay },
      { x: segments[i].bx, y: segments[i].by },
    ];

    let steps = 0;
    while (steps < segments.length) {
      steps++;
      const tip = chain[chain.length - 1];
      const start = chain[0];
      if (chain.length >= 3 && Math.hypot(tip.x - start.x, tip.y - start.y) <= 0.005) {
        break;
      }

      const nextIdx = findNextSegment(tip.x, tip.y);
      if (nextIdx === -1) break;

      const nextSeg = segments[nextIdx];
      nextSeg.used = true;
      chain.push({ x: nextSeg.bx, y: nextSeg.by });

      if (chain.length >= 3 && Math.hypot(nextSeg.bx - start.x, nextSeg.by - start.y) <= 0.005) {
        break;
      }
    }

    const tip = chain[chain.length - 1];
    const start = chain[0];
    if (chain.length >= 3 && Math.hypot(tip.x - start.x, tip.y - start.y) <= 0.5) {
      const simplified = simplifyClosedLoop2D(chain);
      if (simplified.length >= 3 && Math.abs(signedArea2D(simplified)) >= 0.08) {
        loops.push(simplified);
      }
    }
  }

  return loops;
}

function chooseSafeZCut(arr: Float32Array, index: THREE.BufferAttribute | null, triCount: number, z0: number, z1: number): number {
  const span = z1 - z0;
  const fractions = [0.50137, 0.47813, 0.53197, 0.44219, 0.57891];
  const sampleLimit = Math.min(triCount * 3, 24000);

  let bestZ = z0 + span * fractions[0];
  let bestClearance = -1;

  for (const f of fractions) {
    const candidate = z0 + span * f;
    let minDiff = Infinity;
    for (let k = 0; k < sampleLimit; k++) {
      const vi = index ? index.getX(k) : k;
      const vz = arr[vi * 3 + 2];
      const d = Math.abs(vz - candidate);
      if (d < minDiff) minDiff = d;
      if (minDiff < 1e-5) break;
    }
    if (minDiff > bestClearance) {
      bestClearance = minDiff;
      bestZ = candidate;
    }
    if (minDiff > 1e-3) break;
  }
  return bestZ;
}

function computeTierSignature(loops: Pt2D[][]): { area: number; minX: number; maxX: number; minY: number; maxY: number } {
  let area = 0;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const loop of loops) {
    area += signedArea2D(loop);
    for (const p of loop) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }
  return { area, minX, maxX, minY, maxY };
}

function tiersLookIdentical(a: Pt2D[][], b: Pt2D[][]): boolean {
  if (a.length !== b.length) return false;
  const sa = computeTierSignature(a);
  const sb = computeTierSignature(b);
  return (
    Math.abs(sa.area - sb.area) < 0.35 &&
    Math.abs(sa.minX - sb.minX) < 0.15 &&
    Math.abs(sa.maxX - sb.maxX) < 0.15 &&
    Math.abs(sa.minY - sb.minY) < 0.15 &&
    Math.abs(sa.maxY - sb.maxY) < 0.15
  );
}

interface RawZTier {
  zStart: number;
  zEnd: number;
  loops: Pt2D[][];
}

function extractZSliceTiers(
  geometry: THREE.BufferGeometry,
  options?: {
    maxInterior?: number;
    minAreaRatio?: number;
    minAbsAreaMm2?: number;
  },
): {
  bb: THREE.Box3;
  minZ: number;
  maxZ: number;
  totalHeightMm: number;
  rawTiers: RawZTier[];
} {
  geometry.computeBoundingBox();
  const bb = geometry.boundingBox;
  if (!bb) {
    throw new Error('Géométrie vide : impossible d’extraire des tranches.');
  }

  const posAttr = geometry.getAttribute('position');
  const index = geometry.getIndex();
  const triCount = index ? Math.floor(index.count / 3) : Math.floor((posAttr?.count ?? 0) / 3);
  if (triCount === 0 || !posAttr) {
    throw new Error('Aucun triangle exploitable dans ce maillage.');
  }

  const arr = posAttr.array as Float32Array;
  const minZ = bb.min.z;
  const maxZ = bb.max.z;
  const totalHeightMm = maxZ - minZ;
  if (totalHeightMm < 0.2) {
    throw new Error('Hauteur du maillage trop faible (< 0,2 mm) pour une extrusion Z.');
  }

  const maxInterior = options?.maxInterior ?? 14;
  const minAreaRatio = options?.minAreaRatio ?? 0.002;
  const minAbsAreaMm2 = options?.minAbsAreaMm2 ?? 1.2;

  // 1. Collect horizontal transition planes (|nz| > 0.95) weighted by area
  const zClusters: Array<{ zSum: number; areaSum: number; zAvg: number }> = [];
  let totalHorizArea = 0;
  let totalSlopedArea = 0;
  let totalArea = 0;

  const rawPlanes: Array<{ z: number; area: number }> = [];
  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

    const x0 = arr[i0 * 3], y0 = arr[i0 * 3 + 1], z0 = arr[i0 * 3 + 2];
    const x1 = arr[i1 * 3], y1 = arr[i1 * 3 + 1], z1 = arr[i1 * 3 + 2];
    const x2 = arr[i2 * 3], y2 = arr[i2 * 3 + 1], z2 = arr[i2 * 3 + 2];

    const cx = (y1 - y0) * (z2 - z0) - (z1 - z0) * (y2 - y0);
    const cy = (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0);
    const cz = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    const len = Math.sqrt(cx * cx + cy * cy + cz * cz);
    if (len < 1e-8) continue;

    const area = len * 0.5;
    const absNz = Math.abs(cz / len);
    totalArea += area;

    if (absNz > 0.95) {
      totalHorizArea += area;
      rawPlanes.push({ z: (z0 + z1 + z2) / 3, area });
    } else if (absNz > 0.08) {
      totalSlopedArea += area;
    }
  }

  rawPlanes.sort((a, b) => a.z - b.z);
  for (const p of rawPlanes) {
    const last = zClusters[zClusters.length - 1];
    if (last && Math.abs(p.z - last.zAvg) < 0.35) {
      last.zSum += p.z * p.area;
      last.areaSum += p.area;
      last.zAvg = last.zSum / last.areaSum;
    } else {
      zClusters.push({ zSum: p.z * p.area, areaSum: p.area, zAvg: p.z });
    }
  }

  // Keep significant interior Z transitions away from minZ/maxZ
  const minSignificantArea = Math.max(minAbsAreaMm2, totalHorizArea * minAreaRatio);
  let interior = zClusters
    .filter((c) => c.zAvg > minZ + 0.35 && c.zAvg < maxZ - 0.35 && c.areaSum >= minSignificantArea)
    .sort((a, b) => b.areaSum - a.areaSum)
    .slice(0, maxInterior)
    .map((c) => c.zAvg)
    .sort((a, b) => a - b);

  // If mesh has significant sloped geometry without horizontal ledges, sample Z tiers uniformly
  if (interior.length === 0 && totalSlopedArea > totalArea * 0.25 && totalHeightMm >= 4) {
    const steps = Math.min(8, Math.max(4, Math.round(totalHeightMm / 4)));
    interior = [];
    for (let s = 1; s < steps; s++) {
      interior.push(minZ + (totalHeightMm * s) / steps);
    }
  }

  const zBreakpoints = [minZ, ...interior, maxZ];
  const rawTiers: RawZTier[] = [];
  for (let i = 0; i < zBreakpoints.length - 1; i++) {
    const z0 = zBreakpoints[i];
    const z1 = zBreakpoints[i + 1];
    if (z1 - z0 < 0.15) continue;

    const zCut = chooseSafeZCut(arr, index, triCount, z0, z1);
    const loops = extractClosedLoopsAtZ(arr, index, triCount, zCut);
    if (loops.length === 0) continue;

    const prev = rawTiers[rawTiers.length - 1];
    if (prev && Math.abs(prev.zEnd - z0) < 0.05 && tiersLookIdentical(prev.loops, loops)) {
      prev.zEnd = z1;
    } else {
      rawTiers.push({ zStart: z0, zEnd: z1, loops });
    }
  }

  if (rawTiers.length === 0) {
    throw new Error(
      'Aucune section 2D fermée détectée sur ce maillage (essayez le Remix booléen ou vérifiez l’intégrité du STL).',
    );
  }

  return { bb, minZ, maxZ, totalHeightMm, rawTiers };
}

export function sliceGeometryToOpenScad(
  geometry: THREE.BufferGeometry,
  sourceName: string,
): LocalSliceScadResult {
  const { bb, minZ, totalHeightMm, rawTiers } = extractZSliceTiers(geometry);

  const spanX = bb.max.x - bb.min.x;
  const spanY = bb.max.y - bb.min.y;
  const totalLoops = rawTiers.reduce((acc, t) => acc + t.loops.length, 0);

  const fmt = (n: number) => {
    const r = Math.abs(n) < 0.0005 ? 0 : Number(n.toFixed(3));
    return String(r);
  };

  const paramLines = rawTiers.map((t, idx) => {
    const h = Number((t.zEnd - t.zStart).toFixed(2));
    const maxH = Math.max(20, Math.ceil(h * 3));
    const zRel0 = (t.zStart - minZ).toFixed(1);
    const zRel1 = (t.zEnd - minZ).toFixed(1);
    return `hauteur_etage_${idx + 1} = ${h}; // [0:0.2:${maxH}] (tranche Z ${zRel0} -> ${zRel1} mm)`;
  });

  const tierModules = rawTiers
    .map((t, idx) => {
      const pointsList: string[] = [];
      const pathsList: string[] = [];
      let ptOffset = 0;

      for (const loop of t.loops) {
        const pathIndices: number[] = [];
        for (const p of loop) {
          pointsList.push(`[${fmt(p.x)},${fmt(p.y)}]`);
          pathIndices.push(ptOffset++);
        }
        pathsList.push(`[${pathIndices.join(',')}]`);
      }

      return `module etage_${idx + 1}_2d() {\n    polygon(\n        points=[${pointsList.join(',')}],\n        paths=[${pathsList.join(',')}]\n    );\n}`;
    })
    .join('\n\n');

  const stackCalls = rawTiers
    .map((_, idx) => {
      const zExpr =
        idx === 0
          ? '0'
          : rawTiers
              .slice(0, idx)
              .map((__, k) => `hauteur_etage_${k + 1}`)
              .join(' + ');
      const zTranslateExpr = idx === 0 ? '0' : `max(0, ${zExpr} - 0.04)`;
      const hOverlapExpr =
        idx === 0 ? `hauteur_etage_1` : `hauteur_etage_${idx + 1} + (${zExpr} > 0.05 ? 0.04 : 0)`;
      return `        if (hauteur_etage_${idx + 1} > 0.05) {
            translate([0, 0, ${zTranslateExpr}])
            linear_extrude(height = ${hOverlapExpr})
            profil_param_2d() etage_${idx + 1}_2d();
        }`;
    })
    .join('\n');

  const ceilingDefault = Number((Math.ceil(totalHeightMm * 10) / 10).toFixed(1));
  const totalHExpr = rawTiers.map((_, idx) => `hauteur_etage_${idx + 1}`).join(' + ');
  const safeFloorTrim = Math.max(4, Math.round(totalHeightMm / 2));

  const scadCode = `// Conversion locale par tranches Z (sans IA) depuis : ${sourceName}
// Dimensions : ${spanX.toFixed(1)} × ${spanY.toFixed(1)} × ${totalHeightMm.toFixed(1)} mm (${rawTiers.length} étages, ${totalLoops} contours)

// Épaisseur des murs & découpes globales
epaisseur_murs_delta = 0.0; // [-2.0:0.1:4.0]
echelle_xy = 1.00; // [0.50:0.01:2.00]
hauteur_plafond_mm = ${ceilingDefault}; // [1:0.5:${Math.max(20, Math.ceil(totalHeightMm * 2))}]
rabaisser_fond_mm = 0.0; // [0:0.2:${safeFloorTrim}]

// Hauteurs par étage (tranches Z)
${paramLines.join('\n')}

module profil_param_2d() {
    if (abs(epaisseur_murs_delta) > 0.01) {
        offset(delta = epaisseur_murs_delta)
        scale([echelle_xy, echelle_xy, 1])
        children();
    } else if (abs(echelle_xy - 1.0) > 0.001) {
        scale([echelle_xy, echelle_xy, 1])
        children();
    } else {
        children();
    }
}

${tierModules}

module piece_reconstruite() {
    union() {
${stackCalls}
    }
}

difference() {
    intersection() {
        translate([0, 0, -rabaisser_fond_mm])
        piece_reconstruite();

        if (hauteur_plafond_mm < (${totalHExpr}) - rabaisser_fond_mm) {
            translate([0, 0, hauteur_plafond_mm / 2])
            cube([${Math.ceil(spanX * 2 + 80)}, ${Math.ceil(spanY * 2 + 80)}, hauteur_plafond_mm], center = true);
        }
    }

    if (rabaisser_fond_mm > 0.01) {
        translate([0, 0, -(rabaisser_fond_mm + 20) / 2])
        cube([${Math.ceil(spanX * 2 + 80)}, ${Math.ceil(spanY * 2 + 80)}, rabaisser_fond_mm + 20], center = true);
    }
}
`;

  return {
    scadCode,
    tierCount: rawTiers.length,
    loopCount: totalLoops,
    totalHeightMm,
  };
}

