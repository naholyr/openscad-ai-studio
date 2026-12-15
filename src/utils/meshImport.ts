import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import JSZip from 'jszip';
import type { ReverseFeatureLevel, ReverseGeometryReport } from '../types/cad';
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

  return {
    sourceName,
    triangleCount: metrics.triangleCount,
    dimensions: metrics.dimensions.map((v) => Number(v.toFixed(2))) as [number, number, number],
    boundsMin: metrics.boundsMin.map((v) => Number(v.toFixed(2))) as [number, number, number],
    boundsMax: metrics.boundsMax.map((v) => Number(v.toFixed(2))) as [number, number, number],
    volumeCm3: Number(metrics.volumeCm3.toFixed(2)),
    surfaceAreaCm2: Number(metrics.surfaceAreaCm2.toFixed(1)),
    isWatertight: metrics.isWatertight,
    zLevels: clusterAxisFeatures(zBins, 14),
    xPlanes: clusterAxisFeatures(xBins, 14),
    yPlanes: clusterAxisFeatures(yBins, 14),
  };
}

export function renderMultiviewSnapshots(geometry: THREE.BufferGeometry): MultiviewSnapshot[] {
  const width = 560;
  const height = 420;
  let renderer: THREE.WebGLRenderer | null = null;
  let meshGeom: THREE.BufferGeometry | null = null;
  let edgesGeom: THREE.EdgesGeometry | null = null;
  let meshMat: THREE.MeshStandardMaterial | null = null;
  let edgeMat: THREE.LineBasicMaterial | null = null;

  try {
    renderer = new THREE.WebGLRenderer({
      antialias: true,
      preserveDrawingBuffer: true,
      alpha: false,
    });
    renderer.setSize(width, height, false);
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x12161d);

    const hemi = new THREE.HemisphereLight(0xf8fafc, 0x334155, 1.15);
    scene.add(hemi);
    const key = new THREE.DirectionalLight(0xfff7ed, 1.45);
    key.position.set(160, 240, 140);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0x93c5fd, 0.75);
    fill.position.set(-140, 100, -140);
    scene.add(fill);

    const cadGroup = new THREE.Group();
    cadGroup.rotation.x = -Math.PI / 2;
    scene.add(cadGroup);

    meshGeom = geometry.clone();
    meshMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      roughness: 0.52,
      metalness: 0.04,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(meshGeom, meshMat);
    cadGroup.add(mesh);

    edgesGeom = new THREE.EdgesGeometry(meshGeom, 20);
    edgeMat = new THREE.LineBasicMaterial({
      color: 0x0f172a,
      transparent: true,
      opacity: 0.8,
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

    // 1. Isometric 3/4 view (Perspective)
    const perspCam = new THREE.PerspectiveCamera(36, aspect, 0.5, 4000);
    perspCam.position.set(
      center.x + dist * 0.72,
      center.y + dist * 0.62,
      center.z + dist * 0.78,
    );
    perspCam.lookAt(center);
    renderer.render(scene, perspCam);
    snaps.push({
      label: 'Vue isométrique 3/4 (perspective)',
      dataUrl: renderer.domElement.toDataURL('image/png'),
    });

    const renderOrtho = (
      label: string,
      viewW: number,
      viewH: number,
      pos: [number, number, number],
      up: [number, number, number],
    ) => {
      const pad = 1.25;
      const halfH = Math.max(viewH * pad * 0.5, (viewW * pad * 0.5) / aspect, 5);
      const halfW = halfH * aspect;
      const ortho = new THREE.OrthographicCamera(-halfW, halfW, halfH, -halfH, 0.1, 4000);
      ortho.position.set(pos[0], pos[1], pos[2]);
      ortho.up.set(up[0], up[1], up[2]);
      ortho.lookAt(center);
      ortho.updateProjectionMatrix();
      renderer!.render(scene, ortho);
      snaps.push({
        label,
        dataUrl: renderer!.domElement.toDataURL('image/png'),
      });
    };

    // 2. Top view (OpenSCAD XY plane: +X right, +Y up)
    renderOrtho(
      'Vue de dessus orthographique (plan XY : largeur X, profondeur Y)',
      size.x,
      size.z,
      [center.x, center.y + dist, center.z],
      [0, 0, -1],
    );

    // 3. Front view (OpenSCAD XZ plane from -Y)
    renderOrtho(
      'Vue de face orthographique (plan XZ : largeur X, hauteur Z)',
      size.x,
      size.y,
      [center.x, center.y, center.z + dist],
      [0, 1, 0],
    );

    // 4. Right view (OpenSCAD YZ plane from +X)
    renderOrtho(
      'Vue de droite orthographique (plan YZ : profondeur Y, hauteur Z)',
      size.z,
      size.y,
      [center.x + dist, center.y, center.z],
      [0, 1, 0],
    );

    return snaps;
  } catch {
    return [];
  } finally {
    meshGeom?.dispose();
    edgesGeom?.dispose();
    meshMat?.dispose();
    edgeMat?.dispose();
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
