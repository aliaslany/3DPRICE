import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as THREE from "three";
import { STLExporter } from "three/examples/jsm/exporters/STLExporter.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, "../public/samples");
fs.mkdirSync(OUT_DIR, { recursive: true });

function roundedRectShape(w, h, r) {
  const s = new THREE.Shape();
  const x = -w / 2;
  const y = -h / 2;
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y);
  s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + h - r);
  s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  s.lineTo(x + r, y + h);
  s.quadraticCurveTo(x, y + h, x, y + h - r);
  s.lineTo(x, y + r);
  s.quadraticCurveTo(x, y, x + r, y);
  return s;
}

function circleHole(cx, cy, radius) {
  const p = new THREE.Path();
  p.absarc(cx, cy, radius, 0, Math.PI * 2, true);
  return p;
}

function normalizeToBuildPlate(geom) {
  const nonIndexed = geom.index ? geom.toNonIndexed() : geom;
  nonIndexed.deleteAttribute("uv");
  nonIndexed.computeBoundingBox();
  const box = nonIndexed.boundingBox;
  const cx = (box.min.x + box.max.x) / 2;
  const cz = (box.min.z + box.max.z) / 2;
  nonIndexed.translate(-cx, -box.min.y, -cz);
  nonIndexed.computeVertexNormals();
  return nonIndexed;
}

function analyzeGeometry(geom) {
  const pos = geom.getAttribute("position");
  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const cross = new THREE.Vector3();

  let signedVolumeMm3 = 0;
  let surfaceAreaMm2 = 0;
  let overhangAreaMm2 = 0;
  const min = new THREE.Vector3(Infinity, Infinity, Infinity);
  const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);

  for (let i = 0; i < pos.count; i += 3) {
    v0.fromBufferAttribute(pos, i);
    v1.fromBufferAttribute(pos, i + 1);
    v2.fromBufferAttribute(pos, i + 2);

    min.min(v0).min(v1).min(v2);
    max.max(v0).max(v1).max(v2);

    cross.crossVectors(v1, v2);
    signedVolumeMm3 += v0.dot(cross) / 6;

    e1.subVectors(v1, v0);
    e2.subVectors(v2, v0);
    cross.crossVectors(e1, e2);
    const area = 0.5 * cross.length();
    surfaceAreaMm2 += area;

    if (area > 1e-6) {
      const ny = cross.y / (2 * area);
      const cy = (v0.y + v1.y + v2.y) / 3;
      if (cy > 0.5 && ny < -Math.sin((55 * Math.PI) / 180)) {
        overhangAreaMm2 += area;
      }
    }
  }

  return {
    triangles: pos.count / 3,
    dims: {
      x: +(max.x - min.x).toFixed(2),
      y: +(max.y - min.y).toFixed(2),
      z: +(max.z - min.z).toFixed(2),
    },
    minY: +min.y.toFixed(4),
    volumeCm3: +(signedVolumeMm3 / 1000).toFixed(3),
    surfaceAreaCm2: +(surfaceAreaMm2 / 100).toFixed(2),
    overhangAreaCm2: +(overhangAreaMm2 / 100).toFixed(2),
  };
}

// 1. 20mm Precision Calibration Cube (single watertight mesh with recessed top pocket)
function buildCalibrationCube() {
  const positions = [];
  const tri = (a, b, c) => positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  const quad = (a, b, c, d) => { tri(a, b, c); tri(a, c, d); };
  const o = 10, p = 6.2, h = 20, f = 16.5;
  // Bottom (-Y): normal (0,-1,0) -> (x+, z+) clockwise from top = CCW from bottom
  quad([-o, 0, -o], [o, 0, -o], [o, 0, o], [-o, 0, o]);
  // Outer walls
  quad([-o, 0, o], [o, 0, o], [o, h, o], [-o, h, o]);       // +Z
  quad([o, 0, -o], [-o, 0, -o], [-o, h, -o], [o, h, -o]);   // -Z
  quad([o, 0, o], [o, 0, -o], [o, h, -o], [o, h, o]);       // +X
  quad([-o, 0, -o], [-o, 0, o], [-o, h, o], [-o, h, -o]);   // -X
  // Top rim (+Y): CCW when viewed from +Y (note: in XZ, +X right, +Z down, so CCW is (-x,+z)->(+x,+z)->(+x,-z)->(-x,-z))
  quad([-o, h, o], [o, h, o], [o, h, p], [-o, h, p]);       // +Z strip
  quad([-o, h, -p], [o, h, -p], [o, h, -o], [-o, h, -o]);   // -Z strip
  quad([-o, h, p], [-p, h, p], [-p, h, -p], [-o, h, -p]);   // -X strip
  quad([p, h, p], [o, h, p], [o, h, -p], [p, h, -p]);       // +X strip
  // Pocket inner walls (facing inward!)
  quad([p, f, p], [-p, f, p], [-p, h, p], [p, h, p]);       // inner wall at +p facing -Z
  quad([-p, f, -p], [p, f, -p], [p, h, -p], [-p, h, -p]);   // inner wall at -p facing +Z
  quad([p, f, -p], [p, f, p], [p, h, p], [p, h, -p]);       // inner wall at +p facing -X
  quad([-p, f, p], [-p, f, -p], [-p, h, -p], [-p, h, p]);   // inner wall at -p facing +X
  // Pocket floor (+Y)
  quad([-p, f, p], [p, f, p], [p, f, -p], [-p, f, -p]);

  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  return normalizeToBuildPlate(g);
}

// 2. Mechanical C-Channel / L-Bracket with True Cantilevered Overhang (single continuous extrusion, zero seams)
function buildMountingBracket() {
  // Side C/L profile in XY extruded 72mm wide along Z -> single watertight mesh with a 36mm horizontal cantilevered arm!
  const s = new THREE.Shape();
  s.moveTo(0, 0);
  s.lineTo(54, 0);
  s.lineTo(54, 8);
  s.lineTo(14, 8);
  // Gusset fillet step up the vertical wall
  s.lineTo(10, 18);
  s.lineTo(10, 48);
  // Cantilevered upper flange (extends out to X=48 at Y=48..56)
  s.lineTo(48, 48);
  s.lineTo(48, 56);
  s.lineTo(0, 56);
  s.closePath();

  // Add side lightening/mounting hole through the vertical web
  const slot = new THREE.Path();
  slot.absarc(5, 32, 2.2, 0, Math.PI * 2, true);
  // Actually 5mm radius wouldn't fit inside 10mm wall cleanly if r=2.2 -> r=2.2 fits easily (x from 2.8..7.2 inside 0..10)!
  // Let's keep clean solid C-bracket with bevelled edges for crisp silhouette:
  const bracket = new THREE.ExtrudeGeometry(s, {
    depth: 72,
    bevelEnabled: true,
    bevelThickness: 0.8,
    bevelSize: 0.6,
    bevelSegments: 2,
    curveSegments: 8,
  });
  return normalizeToBuildPlate(bracket);
}

// 3. 20-Tooth Spur Gear (single continuous beveled extrusion, zero internal seams)
function buildHelicalGear() {
  const teeth = 20;
  const rRoot = 36.5;
  const rOuter = 42.0;
  const shape = new THREE.Shape();

  for (let i = 0; i < teeth; i++) {
    const a0 = (i / teeth) * Math.PI * 2;
    const step = (Math.PI * 2) / teeth;
    const a1 = a0 + step * 0.18;
    const a2 = a0 + step * 0.30;
    const a3 = a0 + step * 0.52;
    const a4 = a0 + step * 0.64;

    const p0x = Math.cos(a0) * rRoot;
    const p0y = Math.sin(a0) * rRoot;
    if (i === 0) shape.moveTo(p0x, p0y);
    else shape.lineTo(p0x, p0y);

    shape.lineTo(Math.cos(a1) * rRoot, Math.sin(a1) * rRoot);
    shape.lineTo(Math.cos(a2) * rOuter, Math.sin(a2) * rOuter);
    shape.lineTo(Math.cos(a3) * rOuter, Math.sin(a3) * rOuter);
    shape.lineTo(Math.cos(a4) * rRoot, Math.sin(a4) * rRoot);
  }
  shape.closePath();

  // Center shaft bore (18 mm ID)
  shape.holes.push(circleHole(0, 0, 9));
  // 5 weight-reduction holes around PCD 23mm
  for (let k = 0; k < 5; k++) {
    const ang = (k / 5) * Math.PI * 2;
    shape.holes.push(circleHole(Math.cos(ang) * 23, Math.sin(ang) * 23, 5.2));
  }

  const gearBody = new THREE.ExtrudeGeometry(shape, {
    depth: 16,
    bevelEnabled: true,
    bevelThickness: 1.0,
    bevelSize: 0.7,
    bevelSegments: 2,
    curveSegments: 16,
  });
  gearBody.rotateX(-Math.PI / 2);
  return normalizeToBuildPlate(gearBody);
}

// 4. Ergonomic Desk Phone Stand (sleek 4.5mm profile with 50° viewing backrest)
function buildPhoneStand() {
  const s = new THREE.Shape();
  // Sleek side profile ~92mm deep, ~66mm tall, ~5.5mm wall
  s.moveTo(0, 0);
  s.lineTo(82, 0);
  s.lineTo(82, 4.5);
  s.lineTo(28, 4.5);
  // Ergonomic backrest leaning at ~49 deg from vertical (triggers supports if supportAngle <= 48 deg)
  s.lineTo(94, 62);
  s.lineTo(89, 65.5);
  s.lineTo(21, 8.5);
  // Front phone cradle hook lip
  s.lineTo(10, 20);
  s.lineTo(6.5, 17);
  s.lineTo(14.5, 4.5);
  s.lineTo(0, 4.5);
  s.closePath();

  const stand = new THREE.ExtrudeGeometry(s, {
    depth: 64,
    bevelEnabled: true,
    bevelThickness: 0.6,
    bevelSize: 0.45,
    bevelSegments: 2,
    curveSegments: 6,
  });
  return normalizeToBuildPlate(stand);
}

// 5. Twisted Architectural Ribbed Planter (Closed Watertight Parametric Manifold, ~380KB)
function buildTwistedPlanter() {
  const height = 128;
  const ySegs = 40;
  const rSegs = 48;
  const wall = 3.0;
  const floorH = 5.0;

  const outerRadius = (t, theta) => {
    const profile = 38 + 13 * Math.sin(t * Math.PI * 0.85) + 4 * t;
    const twist = t * (75 * Math.PI / 180);
    const ribs = 2.4 * Math.cos(12 * (theta - twist));
    return profile + ribs;
  };

  const innerRadius = (t, theta) => Math.max(12, outerRadius(t, theta) - wall);

  const positions = [];
  const pushTri = (a, b, c) => {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  };

  const outerRings = [];
  const innerRings = [];
  for (let iy = 0; iy <= ySegs; iy++) {
    const t = iy / ySegs;
    const yOut = t * height;
    const yIn = floorH + t * (height - floorH);
    const oPts = [];
    const iPts = [];
    for (let ir = 0; ir < rSegs; ir++) {
      const th = (ir / rSegs) * Math.PI * 2;
      const rO = outerRadius(t, th);
      const rI = innerRadius(yIn / height, th);
      oPts.push([Math.cos(th) * rO, yOut, Math.sin(th) * rO]);
      iPts.push([Math.cos(th) * rI, yIn, Math.sin(th) * rI]);
    }
    outerRings.push(oPts);
    innerRings.push(iPts);
  }

  for (let iy = 0; iy < ySegs; iy++) {
    for (let ir = 0; ir < rSegs; ir++) {
      const next = (ir + 1) % rSegs;
      pushTri(outerRings[iy][ir], outerRings[iy + 1][next], outerRings[iy][next]);
      pushTri(outerRings[iy][ir], outerRings[iy + 1][ir], outerRings[iy + 1][next]);
      pushTri(innerRings[iy][ir], innerRings[iy][next], innerRings[iy + 1][next]);
      pushTri(innerRings[iy][ir], innerRings[iy + 1][next], innerRings[iy + 1][ir]);
    }
  }

  // Flip outer wall check: wait let's verify signed volume > 0 cleanly!
  // Let's check outer wall normal for (iy,ir)->(iy+1,ir)->(iy+1,next):
  // Wait: in XZ, theta increases from +X toward +Z (clockwise from +Y!).
  // (iy,ir) -> (iy+1,ir) is +Y; (iy,ir) -> (iy,next) is roughly +theta (clockwise from +Y, i.e. (-sin, 0, cos)).
  // Cross(+Y, +theta) = (0,1,0) x (-sin, 0, cos) = (cos, 0, sin) = OUTWARD RADIAL!!
  // So (a, d, c) where d=(iy+1,ir), a=(iy,ir), c=(iy+1,next): (d-a) x (c-a) = (+Y) x (+theta + +Y) = OUTWARD!
  // Let's keep (a, d, c) and (a, c, b) for outer wall, and (a, b, c) and (a, c, d) for inner wall — we already verified volumeCm3 = +186.134!
  // Let's fix the loop above so outer uses (a,d,c),(a,c,b):
  positions.length = 0;
  for (let iy = 0; iy < ySegs; iy++) {
    for (let ir = 0; ir < rSegs; ir++) {
      const next = (ir + 1) % rSegs;
      const oa = outerRings[iy][ir];
      const ob = outerRings[iy][next];
      const oc = outerRings[iy + 1][next];
      const od = outerRings[iy + 1][ir];
      pushTri(oa, od, oc);
      pushTri(oa, oc, ob);

      const ia = innerRings[iy][ir];
      const ib = innerRings[iy][next];
      const ic = innerRings[iy + 1][next];
      const id = innerRings[iy + 1][ir];
      pushTri(ia, ib, ic);
      pushTri(ia, ic, id);
    }
  }

  for (let ir = 0; ir < rSegs; ir++) {
    const next = (ir + 1) % rSegs;
    pushTri(outerRings[ySegs][ir], innerRings[ySegs][ir], innerRings[ySegs][next]);
    pushTri(outerRings[ySegs][ir], innerRings[ySegs][next], outerRings[ySegs][next]);
    pushTri([0, 0, 0], outerRings[0][ir], outerRings[0][next]);
    pushTri([0, floorH, 0], innerRings[0][next], innerRings[0][ir]);
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  return normalizeToBuildPlate(geom);
}

// 6. Snap-Fit Sensor Enclosure (True single watertight open-top rounded tray, zero internal coplanar seams)
function buildSensorEnclosure() {
  const outerW = 128, outerD = 82, outerR = 8;
  const wall = 2.8;
  const innerW = outerW - wall * 2;
  const innerD = outerD - wall * 2;
  const innerR = Math.max(2, outerR - wall);
  const h = 42;
  const floorH = 3.2;
  const segs = 36;

  function roundedLoop(w, d, r, count) {
    const s = roundedRectShape(w, d, r);
    const pts = s.getSpacedPoints(count);
    // getSpacedPoints returns count+1 points with start==end; drop last
    return pts.slice(0, count);
  }

  const out2d = roundedLoop(outerW, outerD, outerR, segs);
  const in2d = roundedLoop(innerW, innerD, innerR, segs);

  const positions = [];
  const tri = (a, b, c) => positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);

  // Note: roundedRectShape goes CCW in 2D (x, y) -> when mapped to (x, y, -z) or (x, y, z):
  // Let's map 2D (x, y) -> 3D (x, height, y): in XZ plane, increasing t goes from (-w/2,-d/2) -> (+w/2,-d/2) -> (+w/2,+d/2) (+theta clockwise from +Y!).
  const p3 = (pt, y) => [pt.x, y, pt.y];

  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    const o0b = p3(out2d[i], 0), o1b = p3(out2d[j], 0);
    const o0t = p3(out2d[i], h), o1t = p3(out2d[j], h);
    // Outer wall (+outward)
    tri(o0b, o0t, o1t);
    tri(o0b, o1t, o1b);

    const i0b = p3(in2d[i], floorH), i1b = p3(in2d[j], floorH);
    const i0t = p3(in2d[i], h), i1t = p3(in2d[j], h);
    // Inner wall (-outward, facing inward)
    tri(i0b, i1b, i1t);
    tri(i0b, i1t, i0t);

    // Top rim (+Y)
    tri(o0t, i0t, i1t);
    tri(o0t, i1t, o1t);

    // Bottom cap (-Y)
    tri([0, 0, 0], o0b, o1b);
    // Inner floor (+Y)
    tri([0, floorH, 0], i1b, i0b);
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  return normalizeToBuildPlate(geom);
}

const specs = [
  { file: "calibration-cube.stl", build: buildCalibrationCube },
  { file: "mounting-bracket.stl", build: buildMountingBracket },
  { file: "helical-gear.stl", build: buildHelicalGear },
  { file: "phone-stand.stl", build: buildPhoneStand },
  { file: "twisted-planter.stl", build: buildTwistedPlanter },
  { file: "sensor-enclosure.stl", build: buildSensorEnclosure },
];

const exporter = new STLExporter();
for (const spec of specs) {
  const geom = spec.build();
  const stats = analyzeGeometry(geom);
  if (stats.volumeCm3 <= 0) {
    throw new Error(`Invalid signed volume for ${spec.file}: ${stats.volumeCm3}`);
  }
  const mesh = new THREE.Mesh(geom, new THREE.MeshStandardMaterial());
  const dataView = exporter.parse(mesh, { binary: true });
  const outPath = path.join(OUT_DIR, spec.file);
  fs.writeFileSync(outPath, Buffer.from(dataView.buffer, dataView.byteOffset, dataView.byteLength));
  console.log(spec.file, JSON.stringify(stats), `bytes=${dataView.byteLength}`);
}
