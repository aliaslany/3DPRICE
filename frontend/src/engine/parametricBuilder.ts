import * as THREE from "three";
import { STLExporter } from "three/examples/jsm/exporters/STLExporter.js";

export type ParametricKind = "bracket" | "enclosure" | "cylinder" | "torus";

export type ParametricParams = {
  kind: ParametricKind;
  width: number; // X or diameter (mm)
  depth: number; // Z or arm length (mm)
  height: number; // Y height (mm)
  wall: number; // wall / thickness (mm)
};

export const DEFAULT_PARAMETRIC: ParametricParams = {
  kind: "bracket",
  width: 70,
  depth: 54,
  height: 56,
  wall: 7,
};

function ensurePositiveVolumeAndSeat(geom: THREE.BufferGeometry): THREE.BufferGeometry {
  const nonIndexed = geom.index ? geom.toNonIndexed() : geom;
  nonIndexed.deleteAttribute("uv");

  const pos = nonIndexed.getAttribute("position");
  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const cross = new THREE.Vector3();

  let signedVol = 0;
  for (let i = 0; i < pos.count; i += 3) {
    v0.fromBufferAttribute(pos, i);
    v1.fromBufferAttribute(pos, i + 1);
    v2.fromBufferAttribute(pos, i + 2);
    cross.crossVectors(v1, v2);
    signedVol += v0.dot(cross) / 6;
  }

  if (signedVol < 0) {
    const arr = pos.array as Float32Array;
    for (let i = 0; i < arr.length; i += 9) {
      for (let k = 0; k < 3; k++) {
        const tmp = arr[i + 3 + k];
        arr[i + 3 + k] = arr[i + 6 + k];
        arr[i + 6 + k] = tmp;
      }
    }
    pos.needsUpdate = true;
  }

  nonIndexed.computeBoundingBox();
  const box = nonIndexed.boundingBox!;
  const cx = (box.min.x + box.max.x) / 2;
  const cz = (box.min.z + box.max.z) / 2;
  nonIndexed.translate(-cx, -box.min.y, -cz);
  nonIndexed.computeVertexNormals();
  return nonIndexed;
}

function roundedRectPoints(w: number, d: number, r: number, count: number): THREE.Vector2[] {
  const s = new THREE.Shape();
  const x = -w / 2;
  const y = -d / 2;
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y);
  s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + d - r);
  s.quadraticCurveTo(x + w, y + d, x + w - r, y + d);
  s.lineTo(x + r, y + d);
  s.quadraticCurveTo(x, y + d, x, y + d - r);
  s.lineTo(x, y + r);
  s.quadraticCurveTo(x, y, x + r, y);
  return s.getSpacedPoints(count).slice(0, count);
}

export function buildParametricGeometry(params: ParametricParams): THREE.BufferGeometry {
  const w = Math.max(12, Math.min(200, params.width));
  const d = Math.max(12, Math.min(200, params.depth));
  const h = Math.max(10, Math.min(220, params.height));
  const wall = Math.max(2, Math.min(20, params.wall));

  if (params.kind === "bracket") {
    const t = Math.min(wall, d * 0.35, h * 0.35);
    const arm = Math.max(t + 6, d * 0.85);
    const s = new THREE.Shape();
    s.moveTo(0, 0);
    s.lineTo(d, 0);
    s.lineTo(d, t);
    s.lineTo(t * 1.35, t);
    s.lineTo(t, t * 2);
    s.lineTo(t, h - t);
    s.lineTo(arm, h - t);
    s.lineTo(arm, h);
    s.lineTo(0, h);
    s.closePath();

    const geom = new THREE.ExtrudeGeometry(s, {
      depth: w,
      bevelEnabled: true,
      bevelThickness: 0.5,
      bevelSize: 0.4,
      bevelSegments: 1,
      curveSegments: 4,
    });
    return ensurePositiveVolumeAndSeat(geom);
  }

  if (params.kind === "enclosure") {
    const t = Math.min(wall, w * 0.3, d * 0.3, h * 0.45);
    const rOut = Math.max(1.5, Math.min(10, Math.min(w, d) * 0.1));
    const rIn = Math.max(0.8, rOut - t * 0.6);
    const segs = 36;
    const out2d = roundedRectPoints(w, d, rOut, segs);
    const in2d = roundedRectPoints(w - t * 2, d - t * 2, rIn, segs);

    const positions: number[] = [];
    const tri = (a: number[], b: number[], c: number[]) =>
      positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    const p3 = (pt: THREE.Vector2, y: number) => [pt.x, y, pt.y];

    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs;
      const o0b = p3(out2d[i], 0);
      const o1b = p3(out2d[j], 0);
      const o0t = p3(out2d[i], h);
      const o1t = p3(out2d[j], h);
      tri(o0b, o0t, o1t);
      tri(o0b, o1t, o1b);

      const i0b = p3(in2d[i], t);
      const i1b = p3(in2d[j], t);
      const i0t = p3(in2d[i], h);
      const i1t = p3(in2d[j], h);
      tri(i0b, i1b, i1t);
      tri(i0b, i1t, i0t);

      tri(o0t, i0t, i1t);
      tri(o0t, i1t, o1t);
      tri([0, 0, 0], o0b, o1b);
      tri([0, t, 0], i1b, i0b);
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    return ensurePositiveVolumeAndSeat(geom);
  }

  if (params.kind === "cylinder") {
    const outerR = Math.max(8, w / 2);
    const flangeR = Math.min(100, outerR + Math.max(4, (d - w * 0.4) * 0.25));
    const rWall = Math.min(wall, outerR * 0.55);
    const innerR = Math.max(2.5, outerR - rWall);
    const flangeH = Math.min(h * 0.35, Math.max(3, wall * 1.1));

    const pts = [
      new THREE.Vector2(innerR, 0),
      new THREE.Vector2(flangeR, 0),
      new THREE.Vector2(flangeR, flangeH),
      new THREE.Vector2(outerR, flangeH),
      new THREE.Vector2(outerR, h),
      new THREE.Vector2(innerR, h),
      new THREE.Vector2(innerR, 0),
    ];
    const geom = new THREE.LatheGeometry(pts, 48);
    return ensurePositiveVolumeAndSeat(geom);
  }

  // torus ring
  const outerR = Math.max(12, w / 2);
  const tubeR = Math.max(2, Math.min(outerR * 0.42, wall * 1.2));
  const majorR = Math.max(tubeR + 2, outerR - tubeR);
  const geom = new THREE.TorusGeometry(majorR, tubeR, 24, 56);
  geom.rotateX(Math.PI / 2);
  return ensurePositiveVolumeAndSeat(geom);
}

export function geometryToStlFile(geom: THREE.BufferGeometry, filename: string): File {
  const exporter = new STLExporter();
  const mesh = new THREE.Mesh(geom, new THREE.MeshStandardMaterial());
  const dataView = exporter.parse(mesh, { binary: true }) as DataView;
  const copy = new Uint8Array(dataView.byteLength);
  copy.set(new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength));
  return new File([copy.buffer], filename, { type: "model/stl" });
}
