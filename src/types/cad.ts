export type WorkspaceTab = 'editor' | 'params' | 'ai' | 'dfm';

export type MaterialPreset =
  | 'pla_amber'
  | 'pla_slate'
  | 'petg_cyan'
  | 'machined_alu'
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
}

export interface PrinterProfile {
  id: string;
  name: string;
  bedX: number;
  bedY: number;
  maxZ: number;
}

export interface CompileResult {
  id: number;
  ok: boolean;
  stlText?: string;
  logs: string[];
  elapsedMs: number;
  error?: string;
}
