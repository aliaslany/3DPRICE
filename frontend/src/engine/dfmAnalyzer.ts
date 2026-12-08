import * as THREE from "three";
import { PRINTER_PROFILES, PrinterId } from "../data/catalog";
import { GeometryAnalysis, SimulationEstimate } from "./meshAnalyzer";

export type DfmIssue = {
  code: "thin_walls" | "exceeds_bed" | "overhangs" | "non_manifold" | "tiny_scale";
  severity: "info" | "warn" | "critical";
  detailFa: string;
  detailEn: string;
};

export type DfmAnalysis = {
  score: number;
  minEstimatedWallMm: number;
  minRecommendedWallMm: number;
  thinWallPct: number;
  issues: DfmIssue[];
  thinTriIndices: Set<number>;
};

const MIN_WALL_BY_PRINTER: Record<PrinterId, number> = {
  generic_fdm_220: 0.85, // 2 perimeters @ 0.4mm nozzle
  large_fdm_350: 1.25, // 2 perimeters @ 0.6mm nozzle
  sla_resin: 1.0, // resin uncured peel safety
};

/**
 * Spatial-hashed paired opposing-face detector to identify thin walls (< 0.85..1.25 mm)
 * in O(N) time and compute an overall printability score.
 */
export function analyzeGeometryDfm(
  root: THREE.Object3D | null,
  analysis: GeometryAnalysis | null,
  estimate: SimulationEstimate | null,
  printerId: PrinterId,
  supportAngle: number
): DfmAnalysis {
  const minRecommendedWallMm = MIN_WALL_BY_PRINTER[printerId];
  const thinTriIndices = new Set<number>();

  if (!root || !analysis || analysis.triangles === 0) {
    return {
      score: 100,
      minEstimatedWallMm: minRecommendedWallMm * 2,
      minRecommendedWallMm,
      thinWallPct: 0,
      issues: [],
      thinTriIndices,
    };
  }

  root.updateMatrixWorld(true);

  type SampleTri = {
    globalTriIdx: number;
    cx: number;
    cy: number;
    cz: number;
    nx: number;
    ny: number;
    nz: number;
    area: number;
  };

  const tris: SampleTri[] = [];
  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const cross = new THREE.Vector3();

  let runningIdx = 0;
  let totalArea = 0;

  root.traverse((node) => {
    if (!(node instanceof THREE.Mesh) || node.userData?.isHelper) return;
    const geom = node.geometry as THREE.BufferGeometry | undefined;
    if (!geom) return;
    const pos = geom.getAttribute("position");
    if (!pos) return;
    const index = geom.getIndex();
    const mat = node.matrixWorld;
    const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
    const stride = triCount > 18000 ? Math.ceil(triCount / 18000) : 1;

    for (let t = 0; t < triCount; t++) {
      const idx = runningIdx++;
      if (t % stride !== 0) continue;

      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

      v0.fromBufferAttribute(pos, i0).applyMatrix4(mat);
      v1.fromBufferAttribute(pos, i1).applyMatrix4(mat);
      v2.fromBufferAttribute(pos, i2).applyMatrix4(mat);

      e1.subVectors(v1, v0);
      e2.subVectors(v2, v0);
      cross.crossVectors(e1, e2);
      const area2 = cross.length();
      if (area2 < 1e-6) continue;

      const inv = 1 / area2;
      const area = area2 * 0.5;
      totalArea += area;

      tris.push({
        globalTriIdx: idx,
        cx: (v0.x + v1.x + v2.x) / 3,
        cy: (v0.y + v1.y + v2.y) / 3,
        cz: (v0.z + v1.z + v2.z) / 3,
        nx: cross.x * inv,
        ny: cross.y * inv,
        nz: cross.z * inv,
        area,
      });
    }
  });

  // Bucket triangles into spatial cells of size max(2.0, minRecommended * 1.6)
  const cellSize = Math.max(2.0, minRecommendedWallMm * 1.6);
  const buckets = new Map<string, SampleTri[]>();
  const keyOf = (ix: number, iy: number, iz: number) => `${ix},${iy},${iz}`;

  for (const t of tris) {
    const ix = Math.floor(t.cx / cellSize);
    const iy = Math.floor(t.cy / cellSize);
    const iz = Math.floor(t.cz / cellSize);
    const key = keyOf(ix, iy, iz);
    const list = buckets.get(key);
    if (list) list.push(t);
    else buckets.set(key, [t]);
  }

  let minWall = Math.min(analysis.dims.x, analysis.dims.y, analysis.dims.z);
  let thinArea = 0;

  for (const t of tris) {
    const ix = Math.floor(t.cx / cellSize);
    const iy = Math.floor(t.cy / cellSize);
    const iz = Math.floor(t.cz / cellSize);

    let isThin = false;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const list = buckets.get(keyOf(ix + dx, iy + dy, iz + dz));
          if (!list) continue;
          for (let j = 0; j < list.length && j < 24; j++) {
            const o = list[j];
            if (o.globalTriIdx === t.globalTriIdx) continue;
            const dotN = t.nx * o.nx + t.ny * o.ny + t.nz * o.nz;
            if (dotN > -0.78) continue;

            const vx = o.cx - t.cx;
            const vy = o.cy - t.cy;
            const vz = o.cz - t.cz;
            const distSq = vx * vx + vy * vy + vz * vz;
            if (distSq > cellSize * cellSize * 2.2) continue;

            // Signed distance along inward normal (-t.n)
            const thickness = -(vx * t.nx + vy * t.ny + vz * t.nz);
            if (thickness > 0.08 && thickness < minRecommendedWallMm) {
              isThin = true;
              if (thickness < minWall) minWall = thickness;
            }
          }
        }
      }
    }

    if (isThin) {
      thinTriIndices.add(t.globalTriIdx);
      thinArea += t.area;
    }
  }

  const thinWallPct = totalArea > 0 ? Number(((thinArea / totalArea) * 100).toFixed(1)) : 0;
  const bed = PRINTER_PROFILES[printerId].buildVolumeMm;
  const issues: DfmIssue[] = [];
  let score = 100;

  if (estimate?.flags.exceedsBed) {
    score -= 35;
    issues.push({
      code: "exceeds_bed",
      severity: "critical",
      detailFa: `قطعه از ابعاد مجاز پرینتر (${bed.x}×${bed.y}×${bed.z} mm) بزرگ‌تر است.`,
      detailEn: `Exceeds printer build chamber (${bed.x}×${bed.y}×${bed.z} mm).`,
    });
  }

  if (estimate?.flags.tinyScale) {
    score -= 30;
    issues.push({
      code: "tiny_scale",
      severity: "critical",
      detailFa: "ابعاد بسیار کوچک (< 4mm)؛ احتمال خروجی با واحد سانتی‌متر یا اینچ.",
      detailEn: "Part under 4 mm; CAD unit rescue (cm/in/m → mm) recommended.",
    });
  }

  if (thinWallPct > 3.5 && minWall < minRecommendedWallMm) {
    score -= Math.min(28, Math.round(8 + thinWallPct * 0.7));
    issues.push({
      code: "thin_walls",
      severity: minWall < minRecommendedWallMm * 0.6 ? "critical" : "warn",
      detailFa: `حدود ${thinWallPct.toFixed(0)}٪ سطوح دیواره‌ای نازک‌تر از ${minRecommendedWallMm.toFixed(2)}mm دارند (حداقل ~${minWall.toFixed(2)}mm).`,
      detailEn: `${thinWallPct.toFixed(0)}% surface has thin ribs (~${minWall.toFixed(2)}mm < ${minRecommendedWallMm.toFixed(2)}mm rec).`,
    });
  }

  if (!analysis.isWatertight) {
    score -= 15;
    issues.push({
      code: "non_manifold",
      severity: "warn",
      detailFa: "مش باز / Non-manifold شناسایی شد؛ برش خودکار حجم را از پوسته محاسبه می‌کند.",
      detailEn: "Open or non-manifold edges detected; volume approximated from shell.",
    });
  }

  if (estimate && estimate.overhangAreaCm2 > 2.5) {
    const pct = Math.min(15, Math.round(estimate.overhangAreaCm2 * 0.6));
    score -= pct;
    issues.push({
      code: "overhangs",
      severity: estimate.flags.unsupportedOverhang ? "warn" : "info",
      detailFa: `${estimate.overhangAreaCm2.toFixed(1)} cm² اورهنگ تندتر از ${supportAngle}° (${estimate.supportPillars.length} پایه ساپورت).`,
      detailEn: `${estimate.overhangAreaCm2.toFixed(1)} cm² overhangs steeper than ${supportAngle}° (${estimate.supportPillars.length} pillars).`,
    });
  }

  return {
    score: Math.max(15, Math.min(100, score)),
    minEstimatedWallMm: Number(minWall.toFixed(2)),
    minRecommendedWallMm,
    thinWallPct,
    issues,
    thinTriIndices,
  };
}

/** Merge geometry thin-wall DFM metrics with estimate printability flags without re-scanning triangles. */
export function enrichDfmWithEstimate(
  base: DfmAnalysis | null,
  estimate: SimulationEstimate | null,
  printerId: PrinterId,
  supportAngle: number
): DfmAnalysis | null {
  if (!base || !estimate) return base;
  const bed = PRINTER_PROFILES[printerId].buildVolumeMm;
  const issues: DfmIssue[] = base.issues.filter(
    (i) => i.code !== "exceeds_bed" && i.code !== "tiny_scale" && i.code !== "overhangs"
  );
  let scoreDelta = 0;

  if (estimate.flags.exceedsBed) {
    scoreDelta -= 35;
    issues.unshift({
      code: "exceeds_bed",
      severity: "critical",
      detailFa: `قطعه از ابعاد مجاز پرینتر (${bed.x}×${bed.y}×${bed.z} mm) بزرگ‌تر است.`,
      detailEn: `Exceeds printer build chamber (${bed.x}×${bed.y}×${bed.z} mm).`,
    });
  }
  if (estimate.flags.tinyScale) {
    scoreDelta -= 30;
    issues.unshift({
      code: "tiny_scale",
      severity: "critical",
      detailFa: "ابعاد بسیار کوچک (< 4mm)؛ احتمال خروجی با واحد سانتی‌متر یا اینچ.",
      detailEn: "Part under 4 mm; CAD unit rescue (cm/in/m → mm) recommended.",
    });
  }
  if (estimate.overhangAreaCm2 > 2.5) {
    scoreDelta -= Math.min(15, Math.round(estimate.overhangAreaCm2 * 0.6));
    issues.push({
      code: "overhangs",
      severity: estimate.flags.unsupportedOverhang ? "warn" : "info",
      detailFa: `${estimate.overhangAreaCm2.toFixed(1)} cm² اورهنگ تندتر از ${supportAngle}° (${estimate.supportPillars.length} پایه ساپورت).`,
      detailEn: `${estimate.overhangAreaCm2.toFixed(1)} cm² overhangs steeper than ${supportAngle}° (${estimate.supportPillars.length} pillars).`,
    });
  }

  return {
    ...base,
    score: Math.max(15, Math.min(100, base.score + scoreDelta)),
    issues,
  };
}
