import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import JSZip from 'jszip';
import type { MeshMetrics } from '../types/cad';

const stlLoader = new STLLoader();

export function parseStlToZUpGeometry(stlText: string): THREE.BufferGeometry {
  const geom = stlLoader.parse(stlText);
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  if (!geom.attributes.normal) {
    geom.computeVertexNormals();
  }
  return geom;
}

const OVERHANG_45_SIN = Math.SQRT1_2; // sin(45 deg)
const OVERHANG_60_SIN = Math.sqrt(3) / 2; // sin(60 deg)

const COLOR_UPWARD = new THREE.Color(0x94a3b8);
const COLOR_SAFE = new THREE.Color(0x64748b);
const COLOR_BED_BASE = new THREE.Color(0x475569);
const COLOR_OVERHANG_WARN = new THREE.Color(0xf59e0b);
const COLOR_OVERHANG_CRIT = new THREE.Color(0xef4444);

export function analyzeZUpGeometry(geometry: THREE.BufferGeometry): MeshMetrics {
  const posAttr = geometry.getAttribute('position');
  if (!posAttr || posAttr.count === 0) {
    return {
      triangleCount: 0,
      vertexCount: 0,
      boundsMin: [0, 0, 0],
      boundsMax: [0, 0, 0],
      dimensions: [0, 0, 0],
      volumeCm3: 0,
      surfaceAreaCm2: 0,
      isWatertight: false,
      openEdges: 0,
      minZ: 0,
      zGrounded: false,
      overhangArea45Cm2: 0,
      overhangArea60Cm2: 0,
      overhangRatioPct: 0,
    };
  }

  geometry.computeBoundingBox();
  const bb = geometry.boundingBox!;
  const boundsMin: [number, number, number] = [bb.min.x, bb.min.y, bb.min.z];
  const boundsMax: [number, number, number] = [bb.max.x, bb.max.y, bb.max.z];
  const dimensions: [number, number, number] = [
    bb.max.x - bb.min.x,
    bb.max.y - bb.min.y,
    bb.max.z - bb.min.z,
  ];

  const arr = posAttr.array as Float32Array;
  const index = geometry.getIndex();
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(posAttr.count / 3);

  let signedVolume6 = 0;
  let totalArea2 = 0;
  let overhang45Area2 = 0;
  let overhang60Area2 = 0;

  // Quantized edge counting for watertightness check
  const edgeCounts = new Map<string, number>();
  const q = (v: number) => Math.round(v * 1000); // 1 micron quantization

  const pKey = (i: number) => `${q(arr[i * 3])},${q(arr[i * 3 + 1])},${q(arr[i * 3 + 2])}`;
  const addEdge = (a: string, b: string) => {
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
  };

  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

    const x0 = arr[i0 * 3], y0 = arr[i0 * 3 + 1], z0 = arr[i0 * 3 + 2];
    const x1 = arr[i1 * 3], y1 = arr[i1 * 3 + 1], z1 = arr[i1 * 3 + 2];
    const x2 = arr[i2 * 3], y2 = arr[i2 * 3 + 1], z2 = arr[i2 * 3 + 2];

    // Cross product (p1 - p0) x (p2 - p0) for area & outward face normal
    const ax = x1 - x0, ay = y1 - y0, az = z1 - z0;
    const bx = x2 - x0, by = y2 - y0, bz = z2 - z0;
    const cx = ay * bz - az * by;
    const cy = az * bx - ax * bz;
    const cz = ax * by - ay * bx;
    const crossLen = Math.sqrt(cx * cx + cy * cy + cz * cz);
    totalArea2 += crossLen;

    // Overhang classification in Z-up print space (exclude faces resting flat on build plate Z=0)
    if (crossLen > 1e-12) {
      const nz = cz / crossLen;
      const onBuildPlate = Math.max(z0, z1, z2) <= 0.05 && Math.min(z0, z1, z2) >= -0.05;
      if (!onBuildPlate && nz < -OVERHANG_45_SIN) {
        if (nz < -OVERHANG_60_SIN) {
          overhang60Area2 += crossLen;
        } else {
          overhang45Area2 += crossLen;
        }
      }
    }

    // Signed tetrahedron volume * 6 = p0 . (p1 x p2)
    const p1xp2x = y1 * z2 - z1 * y2;
    const p1xp2y = z1 * x2 - x1 * z2;
    const p1xp2z = x1 * y2 - y1 * x2;
    signedVolume6 += x0 * p1xp2x + y0 * p1xp2y + z0 * p1xp2z;

    const k0 = pKey(i0);
    const k1 = pKey(i1);
    const k2 = pKey(i2);
    if (k0 !== k1) addEdge(k0, k1);
    if (k1 !== k2) addEdge(k1, k2);
    if (k2 !== k0) addEdge(k2, k0);
  }

  let openEdges = 0;
  for (const count of edgeCounts.values()) {
    if (count % 2 !== 0) {
      openEdges++;
    }
  }

  const volumeMm3 = Math.abs(signedVolume6) / 6;
  const surfaceMm2 = totalArea2 / 2;
  const overhang45Mm2 = overhang45Area2 / 2;
  const overhang60Mm2 = overhang60Area2 / 2;
  const totalOverhangMm2 = overhang45Mm2 + overhang60Mm2;

  return {
    triangleCount: triCount,
    vertexCount: posAttr.count,
    boundsMin,
    boundsMax,
    dimensions,
    volumeCm3: volumeMm3 / 1000,
    surfaceAreaCm2: surfaceMm2 / 100,
    isWatertight: triCount > 0 && openEdges === 0,
    openEdges,
    minZ: bb.min.z,
    zGrounded: Math.abs(bb.min.z) <= 0.05,
    overhangArea45Cm2: overhang45Mm2 / 100,
    overhangArea60Cm2: overhang60Mm2 / 100,
    overhangRatioPct: surfaceMm2 > 0 ? (totalOverhangMm2 / surfaceMm2) * 100 : 0,
  };
}

/**
 * Populates a per-triangle `color` attribute on a non-indexed Z-up BufferGeometry
 * highlighting print overhangs (>45° amber, >60° red) while excluding faces resting at Z=0.
 */
export function buildOverhangColoredGeometry(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const geom = source.index ? source.toNonIndexed() : source.clone();
  const posAttr = geom.getAttribute('position');
  if (!posAttr || posAttr.count === 0) return geom;

  const arr = posAttr.array as Float32Array;
  const colors = new Float32Array(posAttr.count * 3);
  const triCount = Math.floor(posAttr.count / 3);

  for (let t = 0; t < triCount; t++) {
    const base = t * 9;
    const x0 = arr[base], y0 = arr[base + 1], z0 = arr[base + 2];
    const x1 = arr[base + 3], y1 = arr[base + 4], z1 = arr[base + 5];
    const x2 = arr[base + 6], y2 = arr[base + 7], z2 = arr[base + 8];

    const ax = x1 - x0, ay = y1 - y0, az = z1 - z0;
    const bx = x2 - x0, by = y2 - y0, bz = z2 - z0;
    const cx = ay * bz - az * by;
    const cy = az * bx - ax * bz;
    const cz = ax * by - ay * bx;
    const crossLen = Math.sqrt(cx * cx + cy * cy + cz * cz);

    let col = COLOR_SAFE;
    if (crossLen > 1e-12) {
      const nz = cz / crossLen;
      const onBuildPlate = Math.max(z0, z1, z2) <= 0.05 && Math.min(z0, z1, z2) >= -0.05;
      if (onBuildPlate && nz < -0.001) {
        col = COLOR_BED_BASE;
      } else if (!onBuildPlate && nz < -OVERHANG_60_SIN) {
        col = COLOR_OVERHANG_CRIT;
      } else if (!onBuildPlate && nz < -OVERHANG_45_SIN) {
        col = COLOR_OVERHANG_WARN;
      } else if (nz > 0.25) {
        col = COLOR_UPWARD;
      }
    }

    for (let v = 0; v < 3; v++) {
      const cOff = base + v * 3;
      colors[cOff] = col.r;
      colors[cOff + 1] = col.g;
      colors[cOff + 2] = col.b;
    }
  }

  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geom;
}

export function exportBinaryStl(geometry: THREE.BufferGeometry): Blob {
  const posAttr = geometry.getAttribute('position');
  const index = geometry.getIndex();
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(posAttr.count / 3);
  const buffer = new ArrayBuffer(84 + triCount * 50);
  const view = new DataView(buffer);

  const header = 'ForgeSCAD Binary STL (units: mm, Z-up)';
  for (let i = 0; i < 80; i++) {
    view.setUint8(i, i < header.length ? header.charCodeAt(i) : 0);
  }
  view.setUint32(80, triCount, true);

  const arr = posAttr.array as Float32Array;
  let offset = 84;

  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

    const x0 = arr[i0 * 3], y0 = arr[i0 * 3 + 1], z0 = arr[i0 * 3 + 2];
    const x1 = arr[i1 * 3], y1 = arr[i1 * 3 + 1], z1 = arr[i1 * 3 + 2];
    const x2 = arr[i2 * 3], y2 = arr[i2 * 3 + 1], z2 = arr[i2 * 3 + 2];

    const ax = x1 - x0, ay = y1 - y0, az = z1 - z0;
    const bx = x2 - x0, by = y2 - y0, bz = z2 - z0;
    let nx = ay * bz - az * by;
    let ny = az * bx - ax * bz;
    let nz = ax * by - ay * bx;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;

    view.setFloat32(offset, nx, true);
    view.setFloat32(offset + 4, ny, true);
    view.setFloat32(offset + 8, nz, true);

    view.setFloat32(offset + 12, x0, true);
    view.setFloat32(offset + 16, y0, true);
    view.setFloat32(offset + 20, z0, true);

    view.setFloat32(offset + 24, x1, true);
    view.setFloat32(offset + 28, y1, true);
    view.setFloat32(offset + 32, z1, true);

    view.setFloat32(offset + 36, x2, true);
    view.setFloat32(offset + 40, y2, true);
    view.setFloat32(offset + 44, z2, true);

    view.setUint16(offset + 48, 0, true);
    offset += 50;
  }

  return new Blob([buffer], { type: 'model/stl' });
}

export async function export3mf(geometry: THREE.BufferGeometry, modelTitle: string): Promise<Blob> {
  const posAttr = geometry.getAttribute('position');
  const index = geometry.getIndex();
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(posAttr.count / 3);
  const arr = posAttr.array as Float32Array;

  const vertexMap = new Map<string, number>();
  const vertices: Array<[number, number, number]> = [];
  const triangles: Array<[number, number, number]> = [];

  const getVertIdx = (rawIdx: number): number => {
    const x = Number(arr[rawIdx * 3].toFixed(4));
    const y = Number(arr[rawIdx * 3 + 1].toFixed(4));
    const z = Number(arr[rawIdx * 3 + 2].toFixed(4));
    const key = `${x},${y},${z}`;
    const existing = vertexMap.get(key);
    if (existing !== undefined) return existing;
    const nextIdx = vertices.length;
    vertexMap.set(key, nextIdx);
    vertices.push([x, y, z]);
    return nextIdx;
  };

  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const v1 = getVertIdx(i0);
    const v2 = getVertIdx(i1);
    const v3 = getVertIdx(i2);
    if (v1 !== v2 && v2 !== v3 && v3 !== v1) {
      triangles.push([v1, v2, v3]);
    }
  }

  const safeTitle = modelTitle.replace(/[<>&"']/g, '');
  const vertexXml = vertices
    .map(([x, y, z]) => `          <vertex x="${x}" y="${y}" z="${z}" />`)
    .join('\n');
  const triXml = triangles
    .map(([v1, v2, v3]) => `          <triangle v1="${v1}" v2="${v2}" v3="${v3}" />`)
    .join('\n');

  const modelXml = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <metadata name="Title">${safeTitle}</metadata>
  <metadata name="Application">ForgeSCAD</metadata>
  <resources>
    <object id="1" type="model" name="${safeTitle}">
      <mesh>
        <vertices>
${vertexXml}
        </vertices>
        <triangles>
${triXml}
        </triangles>
      </mesh>
    </object>
  </resources>
  <build>
    <item objectid="1" />
  </build>
</model>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" />
</Types>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2015/02/3dmodel" />
</Relationships>`;

  const zip = new JSZip();
  zip.file('[Content_Types].xml', contentTypesXml);
  zip.folder('_rels')?.file('.rels', relsXml);
  zip.folder('3D')?.file('3dmodel.model', modelXml);

  return zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}
