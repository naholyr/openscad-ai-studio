export type WorkspaceTab = 'editor' | 'params' | 'ai' | 'dfm';

export type MaterialPreset =
  | 'pla_amber'
  | 'pla_slate'
  | 'petg_cyan'
  | 'machined_alu'
  | 'overhangs'
  | 'normals'
  | 'wireframe'
  | 'xray';

export type CameraPreset = 'iso' | 'front' | 'top' | 'right' | 'fit';

export type SectionAxis = 'x' | 'y' | 'z';

export interface ModelSummary {
  name: string;
  size: number;
  updatedAt: number;
}

export interface ScadParam {
  name: string;
  value: number | boolean | string;
  type: 'number' | 'boolean' | 'string' | 'select';
  min?: number;
  max?: number;
  step?: number;
  options?: Array<string | number>;
  group: string;
  line: number;
}

export interface MeshMetrics {
  triangleCount: number;
  vertexCount: number;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  dimensions: [number, number, number];
  volumeCm3: number;
  surfaceAreaCm2: number;
  isWatertight: boolean;
  openEdges: number;
  minZ: number;
  zGrounded: boolean;
  overhangArea45Cm2: number;
  overhangArea60Cm2: number;
  overhangRatioPct: number;
}

export interface PrinterProfile {
  id: string;
  name: string;
  bedX: number;
  bedY: number;
  maxZ: number;
}

export interface CompileAsset {
  name: string;
  buffer: ArrayBuffer;
}

export interface CompileResult {
  id: number;
  ok: boolean;
  stlText?: string;
  logs: string[];
  elapsedMs: number;
  error?: string;
}

export interface StoredAssetSummary {
  name: string;
  triangleCount: number;
  dimensions: [number, number, number];
  sizeBytes: number;
  createdAt: number;
}

export interface ReverseFeatureLevel {
  coord: number;
  areaMm2: number;
  direction: '+' | '-';
}

export interface ReverseGeometryReport {
  sourceName: string;
  triangleCount: number;
  dimensions: [number, number, number];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  volumeCm3: number;
  surfaceAreaCm2: number;
  isWatertight: boolean;
  zLevels: ReverseFeatureLevel[];
  xPlanes: ReverseFeatureLevel[];
  yPlanes: ReverseFeatureLevel[];
}
