import type { ModelSummary, StoredAssetSummary } from '../types/cad';

const DB_NAME = 'forgescad-projects';
const DB_VERSION = 2;
const STORE_PROJECTS = 'projects';
const STORE_META = 'meta';
const STORE_ASSETS = 'assets';
const META_ACTIVE_KEY = 'activeProject';

const LEGACY_STORAGE_KEY = 'forgescad.models.v1';
const LEGACY_ACTIVE_KEY = 'forgescad.active_model.v1';
const SAFE_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.scad$/;
const SAFE_ASSET_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.stl$/;

export interface StoredAsset {
  name: string;
  stlBuffer: ArrayBuffer;
  triangleCount: number;
  dimensions: [number, number, number];
  createdAt: number;
}

export interface StoredProject {
  name: string;
  code: string;
  updatedAt: number;
  aiSummary?: string | null;
  aiPrintNotes?: string | null;
}

const LEGACY_BROKEN_ENCLOSURE_MARKER = 'cuboid([outer_w, outer_d, outer_h],';

const STARTER_PROJECTS: Record<string, string> = {
  'parametric_enclosure.scad': `include <BOSL2/std.scad>

// Dimensions intérieures du boîtier (mm)
inner_w = 72; // [30:2:160]
inner_d = 48; // [30:2:140]
inner_h = 22; // [12:1:80]
wall = 2.4; // [1.6:0.4:5]
corner_r = 4; // [1:0.5:12]

// Entretoises de fixation M3
standoff_dx = 58; // [20:1:140]
standoff_dy = 34; // [20:1:120]
standoff_h = 5; // [2:0.5:15]
insert_hole_d = 4.0; // [2.8:0.1:5.0]

// Aérations latérales et capot
add_vents = true;
show_lid = true;
lid_clearance = 0.25; // [0.15:0.05:0.5]
$fn = 24; // [12:4:64]

outer_w = inner_w + 2 * wall;
outer_d = inner_d + 2 * wall;
outer_h = inner_h + wall;

module rounded_prism(w, d, h, r) {
    linear_extrude(height=h)
    rect([w, d], rounding=r);
}

module enclosure_base() {
    difference() {
        rounded_prism(outer_w, outer_d, outer_h, corner_r);

        // Cavité intérieure
        up(wall)
        rounded_prism(inner_w, inner_d, inner_h + 1, max(0.5, corner_r - wall));

        // Feuillure d'emboîtement du capot
        up(outer_h - 2.2)
        rounded_prism(inner_w + wall, inner_d + wall, 3.0, max(0.5, corner_r - wall / 2));

        // Fentes d'aération latérales
        if (add_vents) {
            up(wall + inner_h * 0.5)
            xcopies(spacing=6, n=7)
            xrot(90)
            linear_extrude(height=outer_d + 4, center=true)
            rect([2.4, inner_h * 0.48], rounding=0.9);
        }
    }

    // Entretoises M3 intégrées au fond
    up(wall - 0.2)
    grid_copies(spacing=[standoff_dx, standoff_dy], n=[2, 2]) {
        difference() {
            cyl(d=8.2, h=standoff_h + 0.2, chamfer2=0.4, anchor=BOTTOM);
            up(0.8)
            cyl(d=insert_hole_d, h=standoff_h + 1, anchor=BOTTOM);
        }
    }
}

module enclosure_lid() {
    lip_w = inner_w + wall - 2 * lid_clearance;
    lip_d = inner_d + wall - 2 * lid_clearance;

    rounded_prism(outer_w, outer_d, wall, corner_r);

    up(wall - 0.2)
    rounded_prism(lip_w, lip_d, 2.2, max(0.5, corner_r - wall / 2));
}

enclosure_base();

if (show_lid) {
    right(outer_w + 10)
    enclosure_lid();
}
`,
  'm3_mounting_bracket.scad': `include <BOSL2/std.scad>

// Dimensions de l'équerre (mm)
width = 44; // [20:2:120]
base_len = 42; // [20:2:120]
arm_height = 46; // [20:2:120]
thickness = 4.5; // [2.5:0.5:10]
fillet_r = 4; // [1:0.5:12]

// Trous de fixation M3 / M4
hole_d = 3.4; // [2.4:0.2:6.6]
countersink_d = 6.6; // [4.0:0.2:12.0]
hole_spacing = 24; // [10:2:90]
gusset_thick = 4.0; // [2:0.5:8]
$fn = 24; // [12:4:64]

module countersunk_bore(depth) {
    union() {
        down(0.5) cyl(d=hole_d, h=depth + 1, anchor=BOTTOM);
        up(depth - 1.8) cyl(d1=hole_d, d2=countersink_d, h=2.0, anchor=BOTTOM);
    }
}

diff() {
    union() {
        cuboid([width, base_len, thickness],
               rounding=fillet_r,
               edges="Z",
               anchor=BOTTOM+FRONT);

        cuboid([width, thickness, arm_height],
               rounding=fillet_r,
               edges="Y",
               except_edges=BOTTOM,
               anchor=BOTTOM+FRONT);

        xflip_copy(offset=width/2 - gusset_thick/2 - 2)
        up(thickness - 0.1)
        fwd(-thickness + 0.1)
        wedge([gusset_thick, base_len - thickness - 3, arm_height - thickness - 4],
              anchor=BOTTOM+FRONT);
    }

    tag("remove")
    back(base_len * 0.62)
    xcopies(spacing=min(hole_spacing, width - 12), n=2)
    countersunk_bore(thickness);

    tag("remove")
    up(arm_height * 0.64)
    xcopies(spacing=min(hole_spacing, width - 12), n=2)
    xrot(-90)
    countersunk_bore(thickness);
}
`,
  'spur_gear_bosl2.scad': `include <BOSL2/std.scad>
include <BOSL2/gears.scad>

// Paramètres d'engrenage (module métrique)
mod = 1.5; // [0.8:0.1:4.0]
teeth = 24; // [10:1:64]
thickness = 8; // [3:0.5:25]
pressure_angle = 20; // [14.5:0.5:25]
backlash = 0.15; // [0.0:0.05:0.4]

// Moyeu & alésage arbre moteur
bore_d = 5.2; // [3.0:0.1:16.0]
hub_d = 18; // [10:1:40]
hub_h = 6; // [0:1:20]
lightening_holes = true;
$fn = 28; // [16:4:64]

pitch_r = pitch_radius(mod=mod, teeth=teeth);

diff() {
    union() {
        spur_gear(
            mod=mod,
            teeth=teeth,
            thickness=thickness,
            pressure_angle=pressure_angle,
            backlash=backlash,
            shaft_diam=bore_d,
            anchor=BOTTOM
        );

        if (hub_h > 0) {
            up(thickness - 0.1)
            cyl(d=hub_d, h=hub_h + 0.1, chamfer2=0.8, anchor=BOTTOM);
        }
    }

    tag("remove") {
        down(0.5)
        cyl(d=bore_d, h=thickness + hub_h + 1, anchor=BOTTOM);

        down(0.01)
        cyl(d1=bore_d + 1.0, d2=bore_d, h=0.6, anchor=BOTTOM);

        if (hub_h >= 5) {
            up(thickness + hub_h / 2)
            yrot(90)
            cyl(d=2.6, h=hub_d / 2 + 2, anchor=BOTTOM);
        }

        if (lightening_holes && pitch_r > hub_d/2 + 8) {
            hole_ring_r = (pitch_r - 3 * mod + hub_d / 2) / 2;
            hole_r = max(2.2, (pitch_r - 3 * mod - hub_d / 2) * 0.28);
            zrot_copies(n=5, r=hole_ring_r)
            down(0.5)
            cyl(r=hole_r, h=thickness + 1, anchor=BOTTOM);
        }
    }
}
`,
};

// In-memory mirror/fallback if IndexedDB is blocked in a restricted context
const memoryProjects = new Map<string, StoredProject>();
const memoryAssets = new Map<string, StoredAsset>();
let memoryActiveName = 'parametric_enclosure.scad';
let dbPromise: Promise<IDBDatabase | null> | null = null;

function buildSeedProjects(): StoredProject[] {
  const now = Date.now();
  return Object.entries(STARTER_PROJECTS).map(([name, code]) => ({
    name,
    code,
    updatedAt: now,
    aiSummary: null,
    aiPrintNotes: null,
  }));
}

function readLegacyLocalStorage(): { projects: StoredProject[]; activeName: string | null } | null {
  try {
    const raw = window.localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<
      string,
      { name?: string; code?: string; updatedAt?: number }
    >;
    if (!parsed || typeof parsed !== 'object') return null;
    const list: StoredProject[] = [];
    for (const [key, item] of Object.entries(parsed)) {
      if (item && typeof item.code === 'string') {
        list.push({
          name: typeof item.name === 'string' ? item.name : key,
          code: item.code,
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
          aiSummary: null,
          aiPrintNotes: null,
        });
      }
    }
    if (list.length === 0) return null;
    const activeName = window.localStorage.getItem(LEGACY_ACTIVE_KEY);
    return { projects: list, activeName };
  } catch {
    return null;
  }
}

function openDatabase(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    dbPromise = Promise.resolve(null);
    return dbPromise;
  }

  dbPromise = new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
          db.createObjectStore(STORE_PROJECTS, { keyPath: 'name' });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_ASSETS)) {
          db.createObjectStore(STORE_ASSETS, { keyPath: 'name' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });

  return dbPromise;
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Erreur IndexedDB'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Transaction IndexedDB échouée'));
    tx.onabort = () => reject(tx.error ?? new Error('Transaction IndexedDB annulée'));
  });
}

function toSummaries(projects: StoredProject[]): ModelSummary[] {
  return projects
    .map((p) => ({
      name: p.name,
      size: p.code.length,
      updatedAt: p.updatedAt,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function normalizeModelName(rawName: string): string | null {
  const cleaned = rawName
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^a-zA-Z0-9_.-]/g, '');
  const withExt = cleaned.endsWith('.scad') ? cleaned : `${cleaned}.scad`;
  if (!SAFE_FILENAME_RE.test(withExt)) return null;
  return withExt;
}

export async function initProjectStore(): Promise<{
  models: ModelSummary[];
  activeProject: StoredProject;
  backend: 'indexeddb' | 'memory';
}> {
  const db = await openDatabase();
  if (!db) {
    if (memoryProjects.size === 0) {
      const legacy = readLegacyLocalStorage();
      const initial = legacy?.projects ?? buildSeedProjects();
      for (const p of initial) memoryProjects.set(p.name, p);
      if (legacy?.activeName && memoryProjects.has(legacy.activeName)) {
        memoryActiveName = legacy.activeName;
      } else if (!memoryProjects.has(memoryActiveName)) {
        memoryActiveName = initial[0].name;
      }
    }
    const all = Array.from(memoryProjects.values());
    const active = memoryProjects.get(memoryActiveName) ?? all[0];
    return { models: toSummaries(all), activeProject: active, backend: 'memory' };
  }

  const readTx = db.transaction([STORE_PROJECTS, STORE_META], 'readonly');
  const existing = await requestToPromise(
    readTx.objectStore(STORE_PROJECTS).getAll() as IDBRequest<StoredProject[]>,
  );
  const metaRecord = await requestToPromise(
    readTx.objectStore(STORE_META).get(META_ACTIVE_KEY) as IDBRequest<
      { key: string; value: string } | undefined
    >,
  );

  let projects = existing ?? [];
  let activeName = metaRecord?.value ?? null;

  if (projects.length === 0) {
    const legacy = readLegacyLocalStorage();
    projects = legacy?.projects ?? buildSeedProjects();
    if (!activeName && legacy?.activeName) {
      activeName = legacy.activeName;
    }

    const seedTx = db.transaction([STORE_PROJECTS, STORE_META], 'readwrite');
    const pStore = seedTx.objectStore(STORE_PROJECTS);
    for (const proj of projects) {
      pStore.put(proj);
    }
    const chosen =
      (activeName && projects.find((p) => p.name === activeName)?.name) ||
      (projects.find((p) => p.name === 'parametric_enclosure.scad')?.name ?? projects[0].name);
    seedTx.objectStore(STORE_META).put({ key: META_ACTIVE_KEY, value: chosen });
    await txDone(seedTx);
    activeName = chosen;
  }

  memoryProjects.clear();
  for (const p of projects) {
    if (
      p.name === 'parametric_enclosure.scad' &&
      p.code.includes(LEGACY_BROKEN_ENCLOSURE_MARKER) &&
      p.code.includes('enclosure_base();')
    ) {
      const upgraded: StoredProject = {
        ...p,
        code: STARTER_PROJECTS['parametric_enclosure.scad'],
        updatedAt: Date.now(),
      };
      const upgradeTx = db.transaction(STORE_PROJECTS, 'readwrite');
      upgradeTx.objectStore(STORE_PROJECTS).put(upgraded);
      await txDone(upgradeTx);
      memoryProjects.set(upgraded.name, upgraded);
    } else {
      memoryProjects.set(p.name, p);
    }
  }

  const allUpgraded = Array.from(memoryProjects.values());
  const resolvedActive =
    (activeName && memoryProjects.get(activeName)) ||
    memoryProjects.get('parametric_enclosure.scad') ||
    allUpgraded[0];
  memoryActiveName = resolvedActive.name;

  return {
    models: toSummaries(allUpgraded),
    activeProject: resolvedActive,
    backend: 'indexeddb',
  };
}

export async function listProjects(): Promise<ModelSummary[]> {
  const db = await openDatabase();
  if (!db) {
    return toSummaries(Array.from(memoryProjects.values()));
  }
  const tx = db.transaction(STORE_PROJECTS, 'readonly');
  const all = await requestToPromise(
    tx.objectStore(STORE_PROJECTS).getAll() as IDBRequest<StoredProject[]>,
  );
  return toSummaries(all ?? []);
}

export async function getProject(name: string): Promise<StoredProject | null> {
  const db = await openDatabase();
  if (!db) {
    return memoryProjects.get(name) ?? null;
  }
  const tx = db.transaction(STORE_PROJECTS, 'readonly');
  const found = await requestToPromise(
    tx.objectStore(STORE_PROJECTS).get(name) as IDBRequest<StoredProject | undefined>,
  );
  return found ?? null;
}

export async function setActiveProjectName(name: string): Promise<void> {
  memoryActiveName = name;
  const db = await openDatabase();
  if (!db) return;
  const tx = db.transaction(STORE_META, 'readwrite');
  tx.objectStore(STORE_META).put({ key: META_ACTIVE_KEY, value: name });
  await txDone(tx);
}

export async function saveProject(
  name: string,
  code: string,
  aiMeta?: { summary?: string | null; printNotes?: string | null },
): Promise<StoredProject> {
  const existing = memoryProjects.get(name) ?? (await getProject(name));
  const updated: StoredProject = {
    name,
    code,
    updatedAt: Date.now(),
    aiSummary: aiMeta !== undefined ? aiMeta.summary ?? null : existing?.aiSummary ?? null,
    aiPrintNotes: aiMeta !== undefined ? aiMeta.printNotes ?? null : existing?.aiPrintNotes ?? null,
  };
  memoryProjects.set(name, updated);
  memoryActiveName = name;

  const db = await openDatabase();
  if (db) {
    const tx = db.transaction([STORE_PROJECTS, STORE_META], 'readwrite');
    tx.objectStore(STORE_PROJECTS).put(updated);
    tx.objectStore(STORE_META).put({ key: META_ACTIVE_KEY, value: name });
    await txDone(tx);
  }
  return updated;
}

export async function createProject(rawName: string, initialCode?: string): Promise<StoredProject> {
  const normalized = normalizeModelName(rawName);
  if (!normalized) {
    throw new Error('Nom invalide. Utilisez uniquement lettres, chiffres, _ ou -.');
  }

  const existing = await getProject(normalized);
  if (existing) {
    throw new Error('Un projet portant ce nom existe déjà.');
  }

  const code =
    initialCode && initialCode.trim().length > 0
      ? initialCode
      : `include <BOSL2/std.scad>

// Paramètres principaux
largeur = 40; // [10:1:150]
profondeur = 30; // [10:1:150]
hauteur = 15; // [4:1:100]
rayon = 3; // [0:0.5:10]
$fn = 24; // [12:4:64]

cuboid([largeur, profondeur, hauteur], rounding=rayon, edges="Z", anchor=BOTTOM);
`;

  const created: StoredProject = {
    name: normalized,
    code,
    updatedAt: Date.now(),
    aiSummary: null,
    aiPrintNotes: null,
  };

  memoryProjects.set(normalized, created);
  memoryActiveName = normalized;

  const db = await openDatabase();
  if (db) {
    const tx = db.transaction([STORE_PROJECTS, STORE_META], 'readwrite');
    tx.objectStore(STORE_PROJECTS).put(created);
    tx.objectStore(STORE_META).put({ key: META_ACTIVE_KEY, value: normalized });
    await txDone(tx);
  }
  return created;
}

export async function renameProject(
  oldName: string,
  rawNewName: string,
): Promise<{ project: StoredProject; models: ModelSummary[] }> {
  const normalized = normalizeModelName(rawNewName);
  if (!normalized) {
    throw new Error('Nom invalide. Utilisez uniquement lettres, chiffres, _ ou -.');
  }

  const existing = memoryProjects.get(oldName) ?? (await getProject(oldName));
  if (!existing) {
    throw new Error('Projet introuvable.');
  }

  if (normalized === oldName) {
    return { project: existing, models: await listProjects() };
  }

  const collision = await getProject(normalized);
  if (collision) {
    throw new Error('Un projet portant ce nom existe déjà.');
  }

  const renamed: StoredProject = {
    ...existing,
    name: normalized,
    updatedAt: Date.now(),
  };

  memoryProjects.delete(oldName);
  memoryProjects.set(normalized, renamed);
  if (memoryActiveName === oldName) {
    memoryActiveName = normalized;
  }

  const db = await openDatabase();
  if (db) {
    const tx = db.transaction([STORE_PROJECTS, STORE_META], 'readwrite');
    const pStore = tx.objectStore(STORE_PROJECTS);
    pStore.delete(oldName);
    pStore.put(renamed);
    tx.objectStore(STORE_META).put({ key: META_ACTIVE_KEY, value: normalized });
    await txDone(tx);
  }

  const models = await listProjects();
  return { project: renamed, models };
}

export async function deleteProject(name: string): Promise<ModelSummary[]> {
  const current = await listProjects();
  if (current.length <= 1) {
    throw new Error('Conservez au moins un projet dans votre espace.');
  }
  memoryProjects.delete(name);

  const db = await openDatabase();
  if (db) {
    const tx = db.transaction(STORE_PROJECTS, 'readwrite');
    tx.objectStore(STORE_PROJECTS).delete(name);
    await txDone(tx);
  }
  return listProjects();
}

export function normalizeAssetName(rawName: string): string {
  const stem = rawName
    .trim()
    .replace(/\.(stl|3mf|scad)$/i, '')
    .replace(/\s+/g, '_')
    .replace(/[^a-zA-Z0-9_-]/g, '');
  const safeStem = (stem || `mesh_${Date.now()}`).replace(/^[^a-zA-Z0-9]+/, '') || `m_${Date.now()}`;
  const candidate = `${safeStem.slice(0, 60)}.stl`;
  return SAFE_ASSET_RE.test(candidate) ? candidate : `mesh_${Date.now()}.stl`;
}

function toAssetSummary(a: StoredAsset): StoredAssetSummary {
  return {
    name: a.name,
    triangleCount: a.triangleCount,
    dimensions: a.dimensions,
    sizeBytes: a.stlBuffer.byteLength,
    createdAt: a.createdAt,
  };
}

export async function saveMeshAsset(asset: StoredAsset): Promise<StoredAssetSummary> {
  memoryAssets.set(asset.name, asset);
  const db = await openDatabase();
  if (db) {
    const tx = db.transaction(STORE_ASSETS, 'readwrite');
    tx.objectStore(STORE_ASSETS).put(asset);
    await txDone(tx);
  }
  return toAssetSummary(asset);
}

export async function getMeshAsset(name: string): Promise<StoredAsset | null> {
  const db = await openDatabase();
  if (!db) {
    return memoryAssets.get(name) ?? null;
  }
  const tx = db.transaction(STORE_ASSETS, 'readonly');
  const found = await requestToPromise(
    tx.objectStore(STORE_ASSETS).get(name) as IDBRequest<StoredAsset | undefined>,
  );
  if (found) {
    memoryAssets.set(found.name, found);
  }
  return found ?? null;
}

export async function listMeshAssets(): Promise<StoredAssetSummary[]> {
  const db = await openDatabase();
  if (!db) {
    return Array.from(memoryAssets.values())
      .map(toAssetSummary)
      .sort((a, b) => b.createdAt - a.createdAt);
  }
  const tx = db.transaction(STORE_ASSETS, 'readonly');
  const all = await requestToPromise(
    tx.objectStore(STORE_ASSETS).getAll() as IDBRequest<StoredAsset[]>,
  );
  memoryAssets.clear();
  for (const a of all ?? []) {
    memoryAssets.set(a.name, a);
  }
  return (all ?? []).map(toAssetSummary).sort((a, b) => b.createdAt - a.createdAt);
}

export async function getAllMeshAssets(): Promise<StoredAsset[]> {
  const db = await openDatabase();
  if (!db) {
    return Array.from(memoryAssets.values());
  }
  const tx = db.transaction(STORE_ASSETS, 'readonly');
  const all = await requestToPromise(
    tx.objectStore(STORE_ASSETS).getAll() as IDBRequest<StoredAsset[]>,
  );
  return all ?? [];
}

export async function deleteMeshAsset(name: string): Promise<StoredAssetSummary[]> {
  memoryAssets.delete(name);
  const db = await openDatabase();
  if (db) {
    const tx = db.transaction(STORE_ASSETS, 'readwrite');
    tx.objectStore(STORE_ASSETS).delete(name);
    await txDone(tx);
  }
  return listMeshAssets();
}
