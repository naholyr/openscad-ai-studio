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

export interface ReverseBox2D {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  w: number;
  d: number;
  cx: number;
  cy: number;
}

export interface ReverseCavitySummary {
  bounds: ReverseBox2D;
  areaMm2: number;
  isRectangular: boolean;
  hasCurves: boolean;
  /** Simplified 2D contour points [x, y] when non-rectangular */
  contour?: Array<[number, number]>;
}

export interface ReverseTierSummary {
  index: number;
  zStart: number;
  zEnd: number;
  height: number;
  outerBounds: ReverseBox2D;
  solidBoxes: ReverseBox2D[];
  cavities: ReverseCavitySummary[];
  /** Non-rectangular outer contours if outer shape isn't a plain box */
  outerContours?: Array<Array<[number, number]>>;
}

export interface ReverseVoxelSignature {
  dims: [number, number, number];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  filledCount: number;
  bitsBase64: string;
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
  tiers: ReverseTierSummary[];
  voxelSignature?: ReverseVoxelSignature;
}

export type ConversionStepOwner = 'local' | 'ai';

export type ConversionStepStatus = 'pending' | 'running' | 'done' | 'error';

export interface AiTokenUsage {
  promptTokens: number;
  thoughtsTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ConversionProgressStep {
  id: string;
  label: string;
  owner: ConversionStepOwner;
  status: ConversionStepStatus;
  detail?: string;
  elapsedMs?: number;
  model?: string;
  usage?: AiTokenUsage;
}

export interface ReverseProgressState {
  steps: ConversionProgressStep[];
  aiCallsCount: number;
  totalUsage: AiTokenUsage;
  estimatedInputTokens?: number;
  startedAt: number;
}

export interface DiffZoneSummary {
  id: number;
  label: string;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  dimensions: [number, number, number];
  center: [number, number, number];
  volumeCm3: number;
  voxelCount: number;
}

export interface BooleanDiffControlReport {
  method: 'openscad_cgal' | 'voxel_fallback';
  hasDeviations: boolean;
  missingVolumeCm3: number;
  missingPct: number;
  extraVolumeCm3: number;
  extraPct: number;
  missingZones: DiffZoneSummary[];
  extraZones: DiffZoneSummary[];
  missingStlBase64?: string;
  extraStlBase64?: string;
  generatedStlBase64?: string;
  generatedBoundsMin?: [number, number, number];
  generatedBoundsMax?: [number, number, number];
  generatedDimensions?: [number, number, number];
  generatedVolumeCm3?: number;
  regressedFromCm3?: number;
}

export interface BooleanDiffSnapshots {
  missingImageDataUrl: string;
  extraImageDataUrl: string;
}

export interface PendingDiffReview {
  projectName: string;
  scadCode: string;
  summary: string;
  printNotes: string;
  sourceStlBase64: string;
  sourceReport: ReverseGeometryReport;
  sourceSnapshots: Array<{ label: string; dataUrl: string }>;
  diffControl: BooleanDiffControlReport;
  previews: BooleanDiffSnapshots;
  passNumber: number;
}
