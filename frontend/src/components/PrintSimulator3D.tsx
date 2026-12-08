import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { ThreeMFLoader } from "three/examples/jsm/loaders/3MFLoader.js";
import { BUILD_VOLUME_MM, MATERIALS, MaterialId } from "../data/catalog";
import {
  computeOrientationCandidates,
  extractGeometryAnalysis,
  GeometryAnalysis,
  OrientationCandidate,
  RotationSteps,
  SupportPillar,
} from "../engine/meshAnalyzer";

export type { RotationSteps };

type Props = {
  file: File | null;
  parametricGeometry: THREE.BufferGeometry | null;
  scalePct: number;
  unitMultiplier: number;
  rotation: RotationSteps;
  materialId: MaterialId;
  filamentHex: string;
  wireframe: boolean;
  showOverhangs: boolean;
  supportAngle: number;
  supportsEnabled: boolean;
  supportPillars: SupportPillar[];
  clipEnabled: boolean;
  clipHeightMm: number;
  autoRotate: boolean;
  cameraResetNonce: number;
  onAnalysis: (analysis: GeometryAnalysis) => void;
  onOrientationCandidates?: (candidates: OrientationCandidate[]) => void;
  onLoadError?: (msg: string | null) => void;
};

function makeMaterial(
  materialId: MaterialId,
  hex: string,
  wireframe: boolean,
  vertexColors: boolean,
  clipPlane: THREE.Plane | null
): THREE.MeshStandardMaterial {
  const spec = MATERIALS[materialId];
  return new THREE.MeshStandardMaterial({
    color: vertexColors ? 0xffffff : hex,
    roughness: spec.roughness,
    metalness: spec.metalness,
    wireframe,
    vertexColors,
    side: clipPlane ? THREE.DoubleSide : THREE.FrontSide,
    clippingPlanes: clipPlane ? [clipPlane] : [],
  });
}

function disposeObject(obj: THREE.Object3D | null) {
  if (!obj) return;
  obj.traverse((n) => {
    if (n instanceof THREE.Mesh) {
      n.geometry?.dispose?.();
      if (Array.isArray(n.material)) {
        n.material.forEach((m) => m.dispose?.());
      } else {
        n.material?.dispose?.();
      }
    }
  });
}

function applyOverhangVertexColors(
  root: THREE.Object3D,
  filamentHex: string,
  supportAngle: number
) {
  root.updateMatrixWorld(true);
  const baseColor = new THREE.Color(filamentHex);
  const overhangColor = new THREE.Color("#ff6b57");
  const sinThreshold = Math.sin((supportAngle * Math.PI) / 180);

  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const cross = new THREE.Vector3();

  root.traverse((node) => {
    if (!(node instanceof THREE.Mesh) || node.userData?.isHelper) return;
    const geom = node.geometry as THREE.BufferGeometry;
    const pos = geom.getAttribute("position");
    if (!pos) return;

    const colors = new Float32Array(pos.count * 3);
    const mat = node.matrixWorld;

    for (let i = 0; i < pos.count; i += 3) {
      v0.fromBufferAttribute(pos, i).applyMatrix4(mat);
      v1.fromBufferAttribute(pos, i + 1).applyMatrix4(mat);
      v2.fromBufferAttribute(pos, i + 2).applyMatrix4(mat);

      e1.subVectors(v1, v0);
      e2.subVectors(v2, v0);
      cross.crossVectors(e1, e2);
      const area2 = cross.length();
      const ny = area2 > 1e-6 ? cross.y / area2 : 0;
      const cy = (v0.y + v1.y + v2.y) / 3;

      const isOverhang = cy > 0.5 && ny < -sinThreshold;
      const col = isOverhang ? overhangColor : baseColor;

      for (let k = 0; k < 3; k++) {
        const idx = (i + k) * 3;
        colors[idx] = col.r;
        colors[idx + 1] = col.g;
        colors[idx + 2] = col.b;
      }
    }
    geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  });
}

export type PrintSimulatorHandle = {
  captureSnapshot: () => string | null;
};

const PrintSimulator3D = forwardRef<PrintSimulatorHandle, Props>(function PrintSimulator3D(
  {
    file,
    parametricGeometry,
    scalePct,
    unitMultiplier,
    rotation,
    materialId,
    filamentHex,
    wireframe,
    showOverhangs,
    supportAngle,
    supportsEnabled,
    supportPillars,
    clipEnabled,
    clipHeightMm,
    autoRotate,
    cameraResetNonce,
    onAnalysis,
    onOrientationCandidates,
    onLoadError,
  },
  ref
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const pivotRef = useRef<THREE.Group | null>(null);
  const loadedModelRef = useRef<THREE.Object3D | null>(null);
  const supportMeshRef = useRef<THREE.InstancedMesh | null>(null);
  const slicePlaneHelperRef = useRef<THREE.Group | null>(null);
  const clipPlaneRef = useRef<THREE.Plane>(new THREE.Plane(new THREE.Vector3(0, -1, 0), 250));
  const wasParametricRef = useRef<boolean>(false);

  const autoRotateRef = useRef(autoRotate);
  autoRotateRef.current = autoRotate;

  const onAnalysisRef = useRef(onAnalysis);
  onAnalysisRef.current = onAnalysis;

  const onLoadErrorRef = useRef(onLoadError);
  onLoadErrorRef.current = onLoadError;

  const onCandidatesRef = useRef(onOrientationCandidates);
  onCandidatesRef.current = onOrientationCandidates;

  const renderOptsRef = useRef({
    materialId,
    filamentHex,
    wireframe,
    showOverhangs,
    supportAngle,
    clipEnabled,
    scalePct,
    unitMultiplier,
    rotation,
  });
  renderOptsRef.current = {
    materialId,
    filamentHex,
    wireframe,
    showOverhangs,
    supportAngle,
    clipEnabled,
    scalePct,
    unitMultiplier,
    rotation,
  };

  const fitCameraToPivot = () => {
    const cam = cameraRef.current;
    const ctrls = controlsRef.current;
    const pivot = pivotRef.current;
    if (!cam || !ctrls || !pivot) return;
    const box = new THREE.Box3().setFromObject(pivot);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 30);
    const dist =
      (maxDim / (2 * Math.tan(THREE.MathUtils.degToRad(cam.fov / 2)))) * 1.65;
    cam.position.set(center.x + dist * 0.95, center.y + dist * 0.65, center.z + dist * 1.05);
    cam.near = Math.max(maxDim / 1000, 0.05);
    cam.far = Math.max(maxDim * 30, 3000);
    cam.updateProjectionMatrix();
    ctrls.target.copy(center);
    ctrls.update();
  };

  // Initialize Three.js scene, printer bed, build volume cage & animation loop once
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#07080d");
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(
      40,
      Math.max(1, host.clientWidth) / Math.max(1, host.clientHeight),
      0.1,
      5000
    );
    camera.position.set(145, 115, 165);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(host.clientWidth, host.clientHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.localClippingEnabled = true;
    rendererRef.current = renderer;
    host.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.autoRotateSpeed = 1.1;
    controlsRef.current = controls;

    // Studio lighting
    scene.add(new THREE.HemisphereLight(0xe9e6ff, 0x161722, 2.0));
    const key = new THREE.DirectionalLight(0xffffff, 2.4);
    key.position.set(140, 260, 180);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0xb2a8ff, 0.9);
    fill.position.set(-160, 100, -140);
    scene.add(fill);
    const rim = new THREE.PointLight(0x9b8cff, 24, 900);
    rim.position.set(-160, 140, -140);
    scene.add(rim);

    // Build plate 220x220mm grid
    const bedGrid = new THREE.GridHelper(
      BUILD_VOLUME_MM.x,
      22,
      0x413c59,
      0x1d1e28
    );
    bedGrid.position.y = -0.05;
    scene.add(bedGrid);

    // Subtle solid bed plate beneath grid
    const bedPlaneGeom = new THREE.PlaneGeometry(BUILD_VOLUME_MM.x, BUILD_VOLUME_MM.y);
    bedPlaneGeom.rotateX(-Math.PI / 2);
    const bedPlane = new THREE.Mesh(
      bedPlaneGeom,
      new THREE.MeshBasicMaterial({
        color: 0x0b0c12,
        transparent: true,
        opacity: 0.9,
      })
    );
    bedPlane.position.y = -0.12;
    bedPlane.userData.isHelper = true;
    scene.add(bedPlane);

    // 220 x 220 x 250 mm build volume wireframe box
    const boxGeom = new THREE.BoxGeometry(
      BUILD_VOLUME_MM.x,
      BUILD_VOLUME_MM.z,
      BUILD_VOLUME_MM.y
    );
    const edges = new THREE.EdgesGeometry(boxGeom);
    boxGeom.dispose();
    const chamberLines = new THREE.LineSegments(
      edges,
      new THREE.LineBasicMaterial({
        color: 0x2c2a3b,
        transparent: true,
        opacity: 0.7,
      })
    );
    chamberLines.position.y = BUILD_VOLUME_MM.z / 2;
    scene.add(chamberLines);

    // Pivot group that holds the centered, scaled, rotated model seated at y = 0
    const pivot = new THREE.Group();
    scene.add(pivot);
    pivotRef.current = pivot;

    // Active slice cutaway visual ring
    const sliceGroup = new THREE.Group();
    sliceGroup.visible = false;
    const planeGeom = new THREE.PlaneGeometry(BUILD_VOLUME_MM.x, BUILD_VOLUME_MM.y);
    planeGeom.rotateX(-Math.PI / 2);
    const planeMat = new THREE.MeshBasicMaterial({
      color: 0xaaa0ff,
      transparent: true,
      opacity: 0.11,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const sliceMesh = new THREE.Mesh(planeGeom, planeMat);
    sliceMesh.userData.isHelper = true;
    sliceGroup.add(sliceMesh);

    const ringGeom = new THREE.EdgesGeometry(new THREE.BoxGeometry(BUILD_VOLUME_MM.x, 0.2, BUILD_VOLUME_MM.y));
    const ringLine = new THREE.LineSegments(
      ringGeom,
      new THREE.LineBasicMaterial({ color: 0xb7aeff, transparent: true, opacity: 0.65 })
    );
    sliceGroup.add(ringLine);
    scene.add(sliceGroup);
    slicePlaneHelperRef.current = sliceGroup;

    const resize = () => {
      if (!host.clientWidth || !host.clientHeight) return;
      camera.aspect = host.clientWidth / host.clientHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(host.clientWidth, host.clientHeight);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(host);

    let frame = 0;
    const animate = () => {
      controls.autoRotate = autoRotateRef.current;
      controls.update();
      renderer.render(scene, camera);
      frame = requestAnimationFrame(animate);
    };
    animate();

    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
      controls.dispose();
      if (supportMeshRef.current) {
        supportMeshRef.current.geometry.dispose();
        (supportMeshRef.current.material as THREE.Material).dispose();
      }
      disposeObject(pivot);
      bedGrid.geometry.dispose();
      (bedGrid.material as THREE.Material).dispose();
      bedPlaneGeom.dispose();
      (bedPlane.material as THREE.Material).dispose();
      edges.dispose();
      (chamberLines.material as THREE.Material).dispose();
      planeGeom.dispose();
      planeMat.dispose();
      ringGeom.dispose();
      (ringLine.material as THREE.Material).dispose();
      renderer.dispose();
      if (renderer.domElement.parentElement === host) {
        host.removeChild(renderer.domElement);
      }
    };
  }, []);

  // Load model when file or parametricGeometry changes
  useEffect(() => {
    const pivot = pivotRef.current;
    if (!pivot) return;
    let cancelled = false;

    const clearModel = () => {
      if (loadedModelRef.current) {
        pivot.remove(loadedModelRef.current);
        disposeObject(loadedModelRef.current);
        loadedModelRef.current = null;
      }
    };

    const normalizeMeshTree = (obj: THREE.Object3D) => {
      obj.traverse((n) => {
        if (n instanceof THREE.Mesh && n.geometry) {
          const g = n.geometry.index ? n.geometry.toNonIndexed() : n.geometry;
          g.computeVertexNormals();
          n.geometry = g;
        }
      });
    };

    const installObject = (obj: THREE.Object3D, shouldFit: boolean) => {
      if (cancelled) {
        disposeObject(obj);
        return;
      }
      clearModel();
      normalizeMeshTree(obj);
      loadedModelRef.current = obj;
      pivot.add(obj);
      onLoadErrorRef.current?.(null);

      // Apply current transforms and seat onto build plate immediately
      applyTransformsAndAnalyze(obj, true);
      if (shouldFit) {
        fitCameraToPivot();
      }
    };

    if (parametricGeometry) {
      const shouldFit = !wasParametricRef.current || !loadedModelRef.current;
      wasParametricRef.current = true;
      const opts = renderOptsRef.current;
      const clone = parametricGeometry.clone();
      const mesh = new THREE.Mesh(
        clone,
        makeMaterial(
          opts.materialId,
          opts.filamentHex,
          opts.wireframe,
          opts.showOverhangs,
          opts.clipEnabled ? clipPlaneRef.current : null
        )
      );
      installObject(mesh, shouldFit);
      return () => {
        cancelled = true;
      };
    }

    wasParametricRef.current = false;
    if (!file) {
      clearModel();
      return;
    }

    const url = URL.createObjectURL(file);
    const loadFile = async () => {
      try {
        const lower = file.name.toLowerCase();
        const opts = renderOptsRef.current;
        let obj: THREE.Object3D;
        if (lower.endsWith(".stl")) {
          const g = await new STLLoader().loadAsync(url);
          g.computeVertexNormals();
          obj = new THREE.Mesh(
            g,
            makeMaterial(
              opts.materialId,
              opts.filamentHex,
              opts.wireframe,
              opts.showOverhangs,
              opts.clipEnabled ? clipPlaneRef.current : null
            )
          );
        } else if (lower.endsWith(".obj")) {
          obj = await new OBJLoader().loadAsync(url);
        } else {
          obj = await new ThreeMFLoader().loadAsync(url);
        }
        installObject(obj, true);
      } catch (err) {
        console.error(err);
        if (!cancelled) {
          onLoadErrorRef.current?.(`Could not parse 3D model "${file.name}".`);
        }
      } finally {
        URL.revokeObjectURL(url);
      }
    };

    loadFile();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, parametricGeometry]);

  const applyTransformsAndAnalyze = (
    obj: THREE.Object3D,
    recomputeCandidates: boolean
  ) => {
    const opts = renderOptsRef.current;
    const s = Math.max(0.05, (opts.scalePct / 100) * opts.unitMultiplier);
    obj.position.set(0, 0, 0);
    obj.rotation.set(
      THREE.MathUtils.degToRad(opts.rotation.x * 90),
      THREE.MathUtils.degToRad(opts.rotation.y * 90),
      THREE.MathUtils.degToRad(opts.rotation.z * 90)
    );
    obj.scale.set(s, s, s);
    obj.updateMatrixWorld(true);

    const box = new THREE.Box3().setFromObject(obj);
    if (!box.isEmpty()) {
      const center = box.getCenter(new THREE.Vector3());
      obj.position.set(-center.x, -box.min.y, -center.z);
    }
    obj.updateMatrixWorld(true);

    if (opts.showOverhangs) {
      applyOverhangVertexColors(obj, opts.filamentHex, opts.supportAngle);
    }

    const analysis = extractGeometryAnalysis(obj);
    onAnalysisRef.current(analysis);
    if (recomputeCandidates && onCandidatesRef.current) {
      onCandidatesRef.current(computeOrientationCandidates(obj, s));
    }
  };

  // Update scale / unitMultiplier -> re-analyze & recompute orientation candidates
  useEffect(() => {
    const obj = loadedModelRef.current;
    if (!obj) return;
    applyTransformsAndAnalyze(obj, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scalePct, unitMultiplier]);

  // Fit camera when unitMultiplier changes (e.g. meters -> mm)
  const prevUnitRef = useRef(unitMultiplier);
  useEffect(() => {
    if (prevUnitRef.current !== unitMultiplier) {
      prevUnitRef.current = unitMultiplier;
      fitCameraToPivot();
    }
  }, [unitMultiplier]);

  // Update rotation smoothly without recomputing candidates
  useEffect(() => {
    const obj = loadedModelRef.current;
    if (!obj) return;
    applyTransformsAndAnalyze(obj, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rotation.x, rotation.y, rotation.z]);

  // Fast 60fps clip-plane position update without reallocating materials
  useEffect(() => {
    clipPlaneRef.current.constant = clipHeightMm;
    if (slicePlaneHelperRef.current) {
      slicePlaneHelperRef.current.visible = clipEnabled;
      slicePlaneHelperRef.current.position.y = clipHeightMm;
    }
  }, [clipEnabled, clipHeightMm]);

  // Update shader materials & overhang vertex colors
  useEffect(() => {
    const obj = loadedModelRef.current;
    if (!obj) return;

    if (showOverhangs) {
      applyOverhangVertexColors(obj, filamentHex, supportAngle);
    }

    const mat = makeMaterial(
      materialId,
      filamentHex,
      wireframe,
      showOverhangs,
      clipEnabled ? clipPlaneRef.current : null
    );

    obj.traverse((n) => {
      if (n instanceof THREE.Mesh && !n.userData?.isHelper) {
        if (Array.isArray(n.material)) {
          n.material.forEach((m) => m.dispose?.());
        } else {
          n.material?.dispose?.();
        }
        n.material = mat.clone();
      }
    });
    mat.dispose();
  }, [materialId, filamentHex, wireframe, showOverhangs, supportAngle, clipEnabled]);

  // Render simulated support pillars under overhangs
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;

    if (supportMeshRef.current) {
      scene.remove(supportMeshRef.current);
      supportMeshRef.current.geometry.dispose();
      (supportMeshRef.current.material as THREE.Material).dispose();
      supportMeshRef.current = null;
    }

    if (!supportsEnabled || supportPillars.length === 0) return;

    const unitBox = new THREE.BoxGeometry(1.4, 1, 1.4);
    const supportMat = new THREE.MeshStandardMaterial({
      color: 0x6ce5c1,
      transparent: true,
      opacity: 0.48,
      roughness: 0.5,
      metalness: 0.05,
      side: clipEnabled ? THREE.DoubleSide : THREE.FrontSide,
      clippingPlanes: clipEnabled ? [clipPlaneRef.current] : [],
    });

    const inst = new THREE.InstancedMesh(unitBox, supportMat, supportPillars.length);
    inst.userData.isHelper = true;
    const dummy = new THREE.Object3D();

    for (let i = 0; i < supportPillars.length; i++) {
      const p = supportPillars[i];
      dummy.position.set(p.x, p.yBottom + p.height / 2, p.z);
      dummy.scale.set(1, p.height, 1);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    scene.add(inst);
    supportMeshRef.current = inst;
  }, [supportsEnabled, supportPillars, clipEnabled]);

  // Trigger camera reset when requested
  useEffect(() => {
    if (cameraResetNonce > 0) {
      fitCameraToPivot();
    }
  }, [cameraResetNonce]);

  useImperativeHandle(ref, () => ({
    captureSnapshot: () => {
      const renderer = rendererRef.current;
      const scene = sceneRef.current;
      const camera = cameraRef.current;
      if (!renderer || !scene || !camera) return null;
      try {
        renderer.render(scene, camera);
        return renderer.domElement.toDataURL("image/png");
      } catch {
        return null;
      }
    },
  }));

  return <div ref={hostRef} className="viewer-canvas" />;
});

export default PrintSimulator3D;
