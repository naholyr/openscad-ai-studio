import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  AlertTriangle,
  Box,
  ChevronDown,
  ChevronUp,
  Grid3X3,
  Layers,
  Maximize2,
  Scissors,
} from 'lucide-react';
import { buildOverhangColoredGeometry } from '../utils/meshAnalysis';
import type {
  CameraPreset,
  MaterialPreset,
  MeshMetrics,
  PrinterProfile,
  SectionAxis,
} from '../types/cad';

interface CadViewportProps {
  geometry: THREE.BufferGeometry | null;
  metrics: MeshMetrics | null;
  printer: PrinterProfile;
  modelName: string;
  compiling: boolean;
  compileError: string | null;
  onFixWithAi?: () => void;
  fixingWithAi?: boolean;
}

// Pre-allocated math helpers (zero GC in render/animation loops)
const _camGoalPos = new THREE.Vector3();
const _camGoalTarget = new THREE.Vector3();
const _sizeVec = new THREE.Vector3();
const _centerVec = new THREE.Vector3();
const _clipNormal = new THREE.Vector3();

function detectSoftwareGl(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) || '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

function createBuildPlateTexture(bedX: number, bedY: number, maxAnisotropy: number): THREE.CanvasTexture {
  const size = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;

  // Dark textured PEI bed surface
  ctx.fillStyle = '#151A22';
  ctx.fillRect(0, 0, size, size);

  const pxPerMmX = size / bedX;
  const pxPerMmY = size / bedY;

  // Minor 10mm grid
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.10)';
  ctx.lineWidth = 1;
  for (let x = -bedX / 2; x <= bedX / 2; x += 10) {
    const px = (x + bedX / 2) * pxPerMmX;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, size);
    ctx.stroke();
  }
  for (let y = -bedY / 2; y <= bedY / 2; y += 10) {
    const py = (y + bedY / 2) * pxPerMmY;
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(size, py);
    ctx.stroke();
  }

  // Major 50mm grid
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.24)';
  ctx.lineWidth = 1.5;
  for (let x = -Math.floor(bedX / 100) * 50; x <= bedX / 2; x += 50) {
    const px = (x + bedX / 2) * pxPerMmX;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, size);
    ctx.stroke();
  }
  for (let y = -Math.floor(bedY / 100) * 50; y <= bedY / 2; y += 50) {
    const py = (y + bedY / 2) * pxPerMmY;
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(size, py);
    ctx.stroke();
  }

  // Origin crosshairs (X = red/amber, Y = emerald)
  const cx = size / 2;
  const cy = size / 2;
  ctx.strokeStyle = 'rgba(245, 158, 11, 0.65)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + 45 * pxPerMmX, cy);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(34, 197, 94, 0.65)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx, cy - 45 * pxPerMmY);
  ctx.stroke();

  // Outer perimeter frame
  ctx.strokeStyle = 'rgba(245, 158, 11, 0.40)';
  ctx.lineWidth = 4;
  ctx.strokeRect(2, 2, size - 4, size - 4);

  // Corner millimeter label
  ctx.fillStyle = 'rgba(226, 232, 240, 0.55)';
  ctx.font = '600 22px "JetBrains Mono", monospace';
  ctx.fillText(`${bedX} × ${bedY} mm`, 22, size - 22);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = Math.min(8, maxAnisotropy || 1);
  tex.needsUpdate = true;
  return tex;
}

function buildMaterialForPreset(
  preset: MaterialPreset,
  clipPlane: THREE.Plane | null,
): THREE.Material {
  const clippingPlanes = clipPlane ? [clipPlane] : [];
  const side = clipPlane ? THREE.DoubleSide : THREE.FrontSide;

  switch (preset) {
    case 'pla_amber':
      return new THREE.MeshStandardMaterial({
        color: 0xf59e0b,
        roughness: 0.42,
        metalness: 0.06,
        side,
        clippingPlanes,
      });
    case 'pla_slate':
      return new THREE.MeshStandardMaterial({
        color: 0x94a3b8,
        roughness: 0.48,
        metalness: 0.08,
        side,
        clippingPlanes,
      });
    case 'petg_cyan':
      return new THREE.MeshPhysicalMaterial({
        color: 0x0ea5e9,
        roughness: 0.22,
        metalness: 0.05,
        clearcoat: 0.6,
        clearcoatRoughness: 0.18,
        side,
        clippingPlanes,
      });
    case 'machined_alu':
      return new THREE.MeshPhysicalMaterial({
        color: 0xcbd5e1,
        roughness: 0.24,
        metalness: 0.88,
        anisotropy: 0.7,
        side,
        clippingPlanes,
      });
    case 'overhangs':
      return new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.48,
        metalness: 0.04,
        side,
        clippingPlanes,
      });
    case 'normals':
      return new THREE.MeshNormalMaterial({
        side,
        clippingPlanes,
      });
    case 'wireframe':
      return new THREE.MeshStandardMaterial({
        color: 0x38bdf8,
        roughness: 0.5,
        metalness: 0.1,
        wireframe: true,
        side: THREE.DoubleSide,
        clippingPlanes,
      });
    case 'xray':
      return new THREE.MeshStandardMaterial({
        color: 0x38bdf8,
        roughness: 0.3,
        metalness: 0.1,
        transparent: true,
        opacity: 0.42,
        depthWrite: false,
        side: THREE.DoubleSide,
        clippingPlanes,
      });
  }
}

const MATERIAL_OPTIONS: Array<{ id: MaterialPreset; label: string; swatch: string }> = [
  { id: 'pla_amber', label: 'PLA Ambre', swatch: '#F59E0B' },
  { id: 'pla_slate', label: 'PLA Gris', swatch: '#94A3B8' },
  { id: 'petg_cyan', label: 'PETG Cyan', swatch: '#0EA5E9' },
  { id: 'machined_alu', label: 'Alu usiné', swatch: '#CBD5E1' },
  {
    id: 'overhangs',
    label: 'Surplombs >45°',
    swatch: 'linear-gradient(135deg,#ef4444 0%,#f59e0b 52%,#64748b 100%)',
  },
  { id: 'normals', label: 'Normales', swatch: 'linear-gradient(135deg,#f43f5e,#22c55e,#3b82f6)' },
  { id: 'wireframe', label: 'Filaire', swatch: '#38BDF8' },
  { id: 'xray', label: 'Rayons X', swatch: '#0284C7' },
];

export function CadViewport({
  geometry,
  metrics,
  printer,
  modelName,
  compiling,
  compileError,
  onFixWithAi,
  fixingWithAi = false,
}: CadViewportProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);

  const [materialPreset, setMaterialPreset] = useState<MaterialPreset>('pla_amber');
  const lastStandardPresetRef = useRef<MaterialPreset>('pla_amber');
  const [showBed, setShowBed] = useState(true);
  const [showBounds, setShowBounds] = useState(false);
  const [sectionEnabled, setSectionEnabled] = useState(false);
  const [sectionAxis, setSectionAxis] = useState<SectionAxis>('z');
  const [sectionRatio, setSectionRatio] = useState(0.5);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [contextLost, setContextLost] = useState(false);

  const selectMaterialPreset = (next: MaterialPreset) => {
    if (next !== 'overhangs') {
      lastStandardPresetRef.current = next;
    }
    setMaterialPreset(next);
  };

  const toggleOverhangsMode = () => {
    if (materialPreset === 'overhangs') {
      setMaterialPreset(lastStandardPresetRef.current);
    } else {
      lastStandardPresetRef.current = materialPreset;
      setMaterialPreset('overhangs');
    }
  };

  // Refs bridging React state into the stable WebGL scene without tearing down canvas
  const sceneRefs = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    controls: OrbitControls;
    cadGroup: THREE.Group;
    modelMesh: THREE.Mesh | null;
    boundsHelper: THREE.Box3Helper | null;
    bedGroup: THREE.Group;
    sectionPlane: THREE.Plane;
    sectionGuide: THREE.Mesh;
    transitionActive: boolean;
    requestRender: () => void;
    fitCamera: (preset: CameraPreset, instant?: boolean) => void;
    updateMaterialsAndSection: () => void;
  } | null>(null);

  const latestPropsRef = useRef({
    geometry,
    metrics,
    materialPreset,
    showBed,
    showBounds,
    sectionEnabled,
    sectionAxis,
    sectionRatio,
    printer,
  });

  latestPropsRef.current = {
    geometry,
    metrics,
    materialPreset,
    showBed,
    showBounds,
    sectionEnabled,
    sectionAxis,
    sectionRatio,
    printer,
  };

  // Initialize Three.js once in isolated mountRef container
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const isSoftwareGl = detectSoftwareGl();
    const width = Math.max(container.clientWidth, 1);
    const height = Math.max(container.clientHeight, 1);

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.localClippingEnabled = true;

    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const handleContextLost = (e: Event) => {
      e.preventDefault();
      setContextLost(true);
    };
    const handleContextRestored = () => {
      setContextLost(false);
    };
    renderer.domElement.addEventListener('webglcontextlost', handleContextLost);
    renderer.domElement.addEventListener('webglcontextrestored', handleContextRestored);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0d1014);
    scene.fog = new THREE.FogExp2(0x0d1014, 0.00085);

    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const envTex = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    pmremGenerator.dispose();

    const camera = new THREE.PerspectiveCamera(40, width / height, 0.5, 4000);
    camera.position.set(140, 110, 150);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.08;
    controls.minDistance = 8;
    controls.maxDistance = 1200;
    controls.maxPolarAngle = Math.PI * 0.92;
    controls.target.set(0, 12, 0);

    // 3-point warm/cool studio lighting
    const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 0.65);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xfff7ed, 1.8);
    keyLight.position.set(160, 240, 140);
    keyLight.castShadow = !isSoftwareGl;
    keyLight.shadow.mapSize.set(2048, 2048);
    keyLight.shadow.camera.near = 20;
    keyLight.shadow.camera.far = 700;
    const d = 160;
    keyLight.shadow.camera.left = -d;
    keyLight.shadow.camera.right = d;
    keyLight.shadow.camera.top = d;
    keyLight.shadow.camera.bottom = -d;
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.normalBias = 0.02;
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x93c5fd, 0.75);
    rimLight.position.set(-140, 90, -160);
    scene.add(rimLight);

    // CAD root rotated -90° on X so OpenSCAD Z-up maps cleanly to Three.js Y-up
    const cadGroup = new THREE.Group();
    cadGroup.rotation.x = -Math.PI / 2;
    scene.add(cadGroup);

    const bedGroup = new THREE.Group();
    scene.add(bedGroup);

    const sectionPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 10);
    const guideGeom = new THREE.PlaneGeometry(1, 1);
    const guideMat = new THREE.MeshBasicMaterial({
      color: 0x0ea5e9,
      transparent: true,
      opacity: 0.14,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const sectionGuide = new THREE.Mesh(guideGeom, guideMat);
    sectionGuide.visible = false;
    sectionGuide.renderOrder = 5;
    scene.add(sectionGuide);

    let frameId = 0;
    let renderBusy = false;
    let renderDirty = false;
    let lastTickTime = performance.now();

    function afterDraw(cb: () => void) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      if (!gl || typeof gl.fenceSync !== 'function') {
        frameId = window.setTimeout(cb, 80);
        return;
      }
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 80);
        }
      };
      frameId = window.setTimeout(poll, 5);
    }

    function requestRender() {
      if (renderBusy) {
        renderDirty = true;
        return;
      }
      renderBusy = true;
      frameId = requestAnimationFrame(() => {
        renderDirty = false;
        const now = performance.now();
        const delta = Math.min((now - lastTickTime) / 1000, 0.05);
        lastTickTime = now;

        const refs = sceneRefs.current;
        let keepAnimating = false;

        if (refs && refs.transitionActive) {
          if (isSoftwareGl) {
            camera.position.copy(_camGoalPos);
            controls.target.copy(_camGoalTarget);
            refs.transitionActive = false;
          } else {
            camera.position.x = THREE.MathUtils.damp(camera.position.x, _camGoalPos.x, 9, delta);
            camera.position.y = THREE.MathUtils.damp(camera.position.y, _camGoalPos.y, 9, delta);
            camera.position.z = THREE.MathUtils.damp(camera.position.z, _camGoalPos.z, 9, delta);

            controls.target.x = THREE.MathUtils.damp(controls.target.x, _camGoalTarget.x, 9, delta);
            controls.target.y = THREE.MathUtils.damp(controls.target.y, _camGoalTarget.y, 9, delta);
            controls.target.z = THREE.MathUtils.damp(controls.target.z, _camGoalTarget.z, 9, delta);

            const posDist = camera.position.distanceTo(_camGoalPos);
            const tgtDist = controls.target.distanceTo(_camGoalTarget);
            if (posDist < 0.08 && tgtDist < 0.08) {
              camera.position.copy(_camGoalPos);
              controls.target.copy(_camGoalTarget);
              refs.transitionActive = false;
            } else {
              keepAnimating = true;
            }
          }
        }

        const didChange = controls.update();
        renderer.render(scene, camera);

        const done = () => {
          renderBusy = false;
          if (renderDirty || keepAnimating || (controls.enableDamping && didChange)) {
            requestRender();
          }
        };
        if (isSoftwareGl) {
          afterDraw(done);
        } else {
          done();
        }
      });
    }

    const fitCamera = (preset: CameraPreset, instant = false) => {
      const refs = sceneRefs.current;
      if (!refs) return;

      if (refs.modelMesh) {
        const box = new THREE.Box3().setFromObject(refs.modelMesh);
        box.getSize(_sizeVec);
        box.getCenter(_centerVec);
      } else {
        _sizeVec.set(80, 40, 80);
        _centerVec.set(0, 15, 0);
      }

      const maxDim = Math.max(_sizeVec.x, _sizeVec.y, _sizeVec.z, 25);
      const dist = maxDim * 1.95;

      _camGoalTarget.copy(_centerVec);

      switch (preset) {
        case 'front':
          _camGoalPos.set(_centerVec.x, _centerVec.y + maxDim * 0.1, _centerVec.z + dist);
          break;
        case 'top':
          _camGoalPos.set(_centerVec.x, _centerVec.y + dist * 1.15, _centerVec.z + 0.01);
          break;
        case 'right':
          _camGoalPos.set(_centerVec.x + dist, _centerVec.y + maxDim * 0.1, _centerVec.z);
          break;
        case 'iso':
        case 'fit':
        default:
          _camGoalPos.set(
            _centerVec.x + dist * 0.72,
            _centerVec.y + dist * 0.56,
            _centerVec.z + dist * 0.78,
          );
          break;
      }

      if (instant || isSoftwareGl) {
        camera.position.copy(_camGoalPos);
        controls.target.copy(_camGoalTarget);
        refs.transitionActive = false;
        controls.update();
      } else {
        refs.transitionActive = true;
      }
      requestRender();
    };

    const updateMaterialsAndSection = () => {
      const refs = sceneRefs.current;
      if (!refs) return;
      const { materialPreset: preset, sectionEnabled: secOn, sectionAxis: axis, sectionRatio: ratio, showBounds: boundsOn } =
        latestPropsRef.current;

      if (refs.modelMesh) {
        const boxWorld = new THREE.Box3().setFromObject(refs.modelMesh);
        const minW = boxWorld.min;
        const maxW = boxWorld.max;
        const sizeW = new THREE.Vector3().subVectors(maxW, minW);
        const centerW = new THREE.Vector3().addVectors(minW, maxW).multiplyScalar(0.5);

        if (secOn) {
          let planePos = 0;
          if (axis === 'x') {
            planePos = THREE.MathUtils.lerp(minW.x, maxW.x, ratio);
            _clipNormal.set(-1, 0, 0);
            refs.sectionGuide.rotation.set(0, Math.PI / 2, 0);
            refs.sectionGuide.position.set(planePos, centerW.y, centerW.z);
            refs.sectionGuide.scale.set(Math.max(sizeW.z * 1.25, 20), Math.max(sizeW.y * 1.25, 20), 1);
          } else if (axis === 'y') {
            // OpenSCAD Y maps to Three.js -Z
            planePos = THREE.MathUtils.lerp(minW.z, maxW.z, 1 - ratio);
            _clipNormal.set(0, 0, 1);
            refs.sectionGuide.rotation.set(0, 0, 0);
            refs.sectionGuide.position.set(centerW.x, centerW.y, planePos);
            refs.sectionGuide.scale.set(Math.max(sizeW.x * 1.25, 20), Math.max(sizeW.y * 1.25, 20), 1);
          } else {
            // OpenSCAD Z maps to Three.js +Y
            planePos = THREE.MathUtils.lerp(minW.y, maxW.y, ratio);
            _clipNormal.set(0, -1, 0);
            refs.sectionGuide.rotation.set(Math.PI / 2, 0, 0);
            refs.sectionGuide.position.set(centerW.x, planePos, centerW.z);
            refs.sectionGuide.scale.set(Math.max(sizeW.x * 1.25, 20), Math.max(sizeW.z * 1.25, 20), 1);
          }
          refs.sectionPlane.setFromNormalAndCoplanarPoint(
            _clipNormal,
            refs.sectionGuide.position,
          );
          refs.sectionGuide.visible = true;
        } else {
          refs.sectionGuide.visible = false;
        }

        const oldMat = refs.modelMesh.material;
        refs.modelMesh.material = buildMaterialForPreset(
          preset,
          secOn ? refs.sectionPlane : null,
        );
        if (Array.isArray(oldMat)) oldMat.forEach((m) => m.dispose());
        else oldMat.dispose();

        if (refs.boundsHelper) {
          refs.boundsHelper.visible = boundsOn;
          refs.boundsHelper.box.copy(boxWorld);
        }
      } else {
        refs.sectionGuide.visible = false;
      }

      requestRender();
    };

    controls.addEventListener('change', () => {
      requestRender();
    });
    controls.addEventListener('start', () => {
      if (sceneRefs.current) {
        sceneRefs.current.transitionActive = false;
      }
    });

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }

    sceneRefs.current = {
      renderer,
      scene,
      camera,
      controls,
      cadGroup,
      modelMesh: null,
      boundsHelper: null,
      bedGroup,
      sectionPlane,
      sectionGuide,
      transitionActive: false,
      requestRender,
      fitCamera,
      updateMaterialsAndSection,
    };

    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const w = Math.max(entry.contentRect.width, 1);
      const h = Math.max(entry.contentRect.height, 1);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      requestRender();
    });
    resizeObserver.observe(container);

    requestRender();

    return () => {
      resizeObserver.disconnect();
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      renderer.domElement.removeEventListener('webglcontextlost', handleContextLost);
      renderer.domElement.removeEventListener('webglcontextrestored', handleContextRestored);
      controls.dispose();
      envTex.dispose();
      guideGeom.dispose();
      guideMat.dispose();
      renderer.dispose();
      sceneRefs.current = null;
    };
  }, []);

  // Update printer bed geometry when printer profile or showBed changes
  useEffect(() => {
    const refs = sceneRefs.current;
    if (!refs) return;

    while (refs.bedGroup.children.length > 0) {
      const child = refs.bedGroup.children.pop()!;
      child.traverse((obj) => {
        if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments) {
          obj.geometry.dispose();
          const m = obj.material;
          if (Array.isArray(m)) m.forEach((x) => x.dispose());
          else {
            if ('map' in m && m.map instanceof THREE.Texture) {
              m.map.dispose();
            }
            m.dispose();
          }
        }
      });
    }

    refs.bedGroup.visible = showBed;
    if (!showBed) {
      refs.requestRender();
      return;
    }

    const maxAniso = refs.renderer.capabilities.getMaxAnisotropy();
    const bedTex = createBuildPlateTexture(printer.bedX, printer.bedY, maxAniso);
    const bedGeo = new THREE.PlaneGeometry(printer.bedX, printer.bedY);
    const bedMat = new THREE.MeshStandardMaterial({
      map: bedTex,
      roughness: 0.78,
      metalness: 0.15,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    const bedMesh = new THREE.Mesh(bedGeo, bedMat);
    bedMesh.rotation.x = -Math.PI / 2;
    bedMesh.position.y = -0.04;
    bedMesh.receiveShadow = true;
    refs.bedGroup.add(bedMesh);

    // Subtle build-volume wireframe cage
    const cageGeo = new THREE.EdgesGeometry(
      new THREE.BoxGeometry(printer.bedX, printer.maxZ, printer.bedY),
    );
    const cageMat = new THREE.LineBasicMaterial({
      color: 0x334155,
      transparent: true,
      opacity: 0.32,
    });
    const cage = new THREE.LineSegments(cageGeo, cageMat);
    cage.position.y = printer.maxZ / 2;
    refs.bedGroup.add(cage);

    refs.requestRender();
  }, [printer, showBed]);

  // Update compiled STL geometry
  const hasFittedOnceRef = useRef(false);
  useEffect(() => {
    const refs = sceneRefs.current;
    if (!refs) return;

    if (refs.modelMesh) {
      refs.cadGroup.remove(refs.modelMesh);
      refs.modelMesh.geometry.dispose();
      if (Array.isArray(refs.modelMesh.material)) {
        refs.modelMesh.material.forEach((m) => m.dispose());
      } else {
        refs.modelMesh.material.dispose();
      }
      refs.modelMesh = null;
    }
    if (refs.boundsHelper) {
      refs.scene.remove(refs.boundsHelper);
      refs.boundsHelper.geometry.dispose();
      (refs.boundsHelper.material as THREE.Material).dispose();
      refs.boundsHelper = null;
    }

    if (geometry) {
      const mat = buildMaterialForPreset(
        materialPreset,
        sectionEnabled ? refs.sectionPlane : null,
      );
      const meshGeom = buildOverhangColoredGeometry(geometry);
      const mesh = new THREE.Mesh(meshGeom, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      refs.cadGroup.add(mesh);
      refs.modelMesh = mesh;

      const boxWorld = new THREE.Box3().setFromObject(mesh);
      const helper = new THREE.Box3Helper(boxWorld, new THREE.Color(0xf59e0b));
      helper.visible = showBounds;
      refs.scene.add(helper);
      refs.boundsHelper = helper;

      if (!hasFittedOnceRef.current) {
        hasFittedOnceRef.current = true;
        refs.fitCamera('iso', true);
      }
    }

    refs.updateMaterialsAndSection();
  }, [geometry]);

  // Update shading / section / bounding box toggles cleanly without rebuilding geometry
  useEffect(() => {
    const refs = sceneRefs.current;
    if (!refs) return;
    refs.updateMaterialsAndSection();
  }, [materialPreset, showBounds, sectionEnabled, sectionAxis, sectionRatio]);

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#0D1014]">
      {/* Isolated WebGL mount container */}
      <div ref={mountRef} className="h-full w-full" />

      {contextLost && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#0D1014]/90 p-6">
          <div className="max-w-sm border border-slate-700 bg-[#141920] p-5 text-center rounded-lg">
            <p className="text-sm font-medium text-slate-200">
              Contexte WebGL suspendu par le navigateur.
            </p>
            <p className="mt-1 text-xs text-slate-400">
              Rechargez l’aperçu si l’affichage 3D ne reprend pas automatiquement.
            </p>
          </div>
        </div>
      )}

      {/* Top-Left quiet unboxed telemetry spec readout (no pill boxes) */}
      <div className="pointer-events-none absolute top-3.5 left-4 z-10 flex flex-wrap items-center gap-2.5 text-xs text-slate-300">
        <span className="font-semibold text-slate-100">{modelName}</span>
        {metrics && metrics.triangleCount > 0 && (
          <>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <span className="font-mono tabular-nums text-slate-300">
              {metrics.dimensions[0].toFixed(1)} × {metrics.dimensions[1].toFixed(1)} × {metrics.dimensions[2].toFixed(1)} mm
            </span>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <span className="font-mono tabular-nums text-slate-400">
              {metrics.triangleCount.toLocaleString('fr-FR')} triangles
            </span>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <span className={metrics.isWatertight ? 'text-emerald-400' : 'text-amber-400'}>
              {metrics.isWatertight ? 'Maillage fermé' : `${metrics.openEdges} arêtes ouvertes`}
            </span>
          </>
        )}
        {compiling && (
          <>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <span className="text-amber-400">Compilation OpenSCAD en cours…</span>
          </>
        )}
      </div>

      {/* Overhang color legend when overhang inspection mode is active */}
      {materialPreset === 'overhangs' && geometry && (
        <div className="pointer-events-none absolute top-12 md:top-3.5 right-4 z-10 w-56 rounded-md border border-slate-700/80 bg-[#141920]/95 px-3 py-2 text-[11px] text-slate-200">
          <div className="font-semibold text-slate-100">Surplombs d’impression</div>
          <div className="mt-1.5 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-slate-300">
                <span className="h-2.5 w-2.5 rounded-xs bg-rose-500 shrink-0" />
                <span>&gt; 60° (supports)</span>
              </span>
              <span className="font-mono tabular-nums text-rose-300">
                {metrics ? `${metrics.overhangArea60Cm2.toFixed(2)} cm²` : '—'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-slate-300">
                <span className="h-2.5 w-2.5 rounded-xs bg-amber-500 shrink-0" />
                <span>45° – 60° (limite)</span>
              </span>
              <span className="font-mono tabular-nums text-amber-300">
                {metrics ? `${metrics.overhangArea45Cm2.toFixed(2)} cm²` : '—'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-slate-400">
                <span className="h-2.5 w-2.5 rounded-xs bg-slate-500 shrink-0" />
                <span>≤ 45° / plateau</span>
              </span>
              <span className="font-mono text-slate-400">OK</span>
            </div>
          </div>
          {metrics && metrics.overhangArea45Cm2 + metrics.overhangArea60Cm2 === 0 && (
            <div className="mt-1.5 border-t border-slate-800 pt-1 text-emerald-400">
              Imprimable sans support
            </div>
          )}
        </div>
      )}

      {/* Initial / Empty Compile Indicator */}
      {!geometry && compiling && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
          <div className="rounded-md border border-slate-700/80 bg-[#141920]/95 px-4 py-2.5 text-xs text-slate-200">
            Compilation OpenSCAD + BOSL2 en cours…
          </div>
        </div>
      )}

      {/* Compilation error banner */}
      {compileError && (
        <div className="absolute top-11 left-4 right-4 z-10 max-w-xl rounded-md border border-rose-500/40 bg-[#1B1215]/95 px-3.5 py-2.5 text-xs text-rose-200">
          <div className="flex items-center justify-between gap-3">
            <p className="font-medium text-rose-300">Erreur de compilation OpenSCAD</p>
            {onFixWithAi && (
              <button
                type="button"
                disabled={fixingWithAi}
                onClick={onFixWithAi}
                className="rounded border border-rose-400/50 bg-rose-500/20 px-2.5 py-1 text-[11px] font-medium text-rose-100 transition-colors hover:bg-rose-500/35 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                {fixingWithAi ? 'Correction IA…' : 'Corriger avec l’IA'}
              </button>
            )}
          </div>
          <pre className="mt-1.5 max-h-28 overflow-y-auto whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-rose-200/90 break-words">
            {compileError}
          </pre>
        </div>
      )}

      {/* Unified Collapsible Bottom Control Dock (zero side-panel occlusion, no backdrop-filter over WebGL) */}
      <div className="pointer-events-none absolute bottom-3 left-1/2 z-10 w-[min(940px,calc(100%-1.5rem))] -translate-x-1/2">
        <div className="flex justify-center">
          <button
            type="button"
            onClick={() => setDockCollapsed((v) => !v)}
            className="pointer-events-auto flex items-center gap-1.5 rounded-t-md border border-b-0 border-slate-700/80 bg-[#141920]/95 px-3 py-1 text-[11px] font-medium text-slate-300 transition-colors hover:text-white whitespace-nowrap shrink-0"
          >
            {dockCollapsed ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            <span>{dockCollapsed ? 'Afficher contrôles 3D' : 'Masquer contrôles'}</span>
          </button>
        </div>

        {!dockCollapsed && (
          <div className="pointer-events-auto flex flex-col gap-2 rounded-lg border border-slate-700/80 bg-[#141920]/95 p-2 md:p-2.5 shadow-2xl">
            {/* Row 1: Camera Views, Viewport Helpers, Material Finish */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1 rounded-md bg-[#0D1014] p-1 border border-slate-800">
                {(['iso', 'front', 'top', 'right'] as CameraPreset[]).map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => sceneRefs.current?.fitCamera(preset)}
                    className="rounded px-2.5 py-1 text-xs font-medium text-slate-300 transition-colors hover:bg-slate-800 hover:text-white whitespace-nowrap shrink-0"
                  >
                    {preset === 'iso'
                      ? 'Iso'
                      : preset === 'front'
                        ? 'Face'
                        : preset === 'top'
                          ? 'Dessus'
                          : 'Droite'}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => sceneRefs.current?.fitCamera('fit')}
                  title="Centrer sur la pièce"
                  className="flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium text-amber-400 transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0"
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                  <span>Centrer</span>
                </button>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowBed((v) => !v)}
                  className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    showBed
                      ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                      : 'border-slate-800 bg-[#0D1014] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Grid3X3 className="h-3.5 w-3.5" />
                  <span>Plateau</span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowBounds((v) => !v)}
                  className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    showBounds
                      ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                      : 'border-slate-800 bg-[#0D1014] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Box className="h-3.5 w-3.5" />
                  <span>Cotes</span>
                </button>

                <button
                  type="button"
                  onClick={() => setSectionEnabled((v) => !v)}
                  className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    sectionEnabled
                      ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                      : 'border-slate-800 bg-[#0D1014] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Scissors className="h-3.5 w-3.5" />
                  <span>Coupe</span>
                </button>

                <button
                  type="button"
                  onClick={toggleOverhangsMode}
                  title="Détecter les angles de surplomb > 45°"
                  className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    materialPreset === 'overhangs'
                      ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                      : 'border-slate-800 bg-[#0D1014] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <AlertTriangle className="h-3.5 w-3.5" />
                  <span>Surplombs</span>
                </button>
              </div>
            </div>

            {/* Row 2: Material presets + optional Section Plane controls */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/90 pt-2">
              <div className="flex flex-wrap items-center gap-1">
                <Layers className="mr-1 h-3.5 w-3.5 text-slate-500 shrink-0" />
                {MATERIAL_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => selectMaterialPreset(opt.id)}
                    className={`flex items-center gap-1.5 rounded px-2 py-1 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                      materialPreset === opt.id
                        ? 'bg-slate-800 text-white'
                        : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
                    }`}
                  >
                    <span
                      className="h-2.5 w-2.5 rounded-full border border-white/20 shrink-0"
                      style={{ background: opt.swatch }}
                    />
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>

              {sectionEnabled && (
                <div className="flex items-center gap-2.5 rounded-md bg-[#0D1014] px-2.5 py-1 border border-slate-800">
                  <div className="flex items-center gap-1">
                    {(['x', 'y', 'z'] as SectionAxis[]).map((axis) => (
                      <button
                        key={axis}
                        type="button"
                        onClick={() => setSectionAxis(axis)}
                        className={`rounded px-1.5 py-0.5 font-mono text-[11px] uppercase transition-colors ${
                          sectionAxis === axis
                            ? 'bg-sky-500 text-slate-950 font-semibold'
                            : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        {axis}
                      </button>
                    ))}
                  </div>
                  <input
                    type="range"
                    min={0.02}
                    max={0.98}
                    step={0.01}
                    value={sectionRatio}
                    onChange={(e) => setSectionRatio(Number(e.target.value))}
                    aria-label="Position du plan de coupe"
                    className="h-1.5 w-28 accent-sky-400 cursor-pointer"
                  />
                  <span className="w-9 text-right font-mono text-[11px] tabular-nums text-sky-300">
                    {Math.round(sectionRatio * 100)}%
                  </span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
