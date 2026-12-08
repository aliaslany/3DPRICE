import * as THREE from "three";
import { SupportPillar } from "./meshAnalyzer";

export type BackendToolpathLayer = {
  layer: number;
  z_mm: number;
  segments: [number, number, number, number, string][];
};

export type ToolpathSliceData = {
  zMm: number;
  wallPts: Float32Array;
  infillPts: Float32Array;
  supportPts: Float32Array;
  source: "gcode" | "mesh-section";
};

function pushSeg(out: number[], x1: number, y: number, z1: number, x2: number, z2: number) {
  out.push(x1, y, z1, x2, y, z2);
}

/**
 * Generates real cross-section perimeter shells + scanline infill hatching at height y = zMm,
 * or consumes sampled CuraEngine G-code polylines when available from /api/slice/jobs.
 */
export function buildLayerToolpaths(
  root: THREE.Object3D | null,
  zMm: number,
  infillPct: number,
  wallCount: number,
  supportPillars: SupportPillar[],
  backendLayers?: BackendToolpathLayer[] | null
): ToolpathSliceData {
  const yDraw = Math.max(0.15, zMm);

  if (backendLayers && backendLayers.length > 0 && root) {
    let best = backendLayers[0];
    let bestDiff = Math.abs(best.z_mm - zMm);
    for (const l of backendLayers) {
      const d = Math.abs(l.z_mm - zMm);
      if (d < bestDiff) {
        best = l;
        bestDiff = d;
      }
    }

    // Center Cura G-code coordinates onto build plate origin
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const seg of best.segments) {
      minX = Math.min(minX, seg[0], seg[2]);
      maxX = Math.max(maxX, seg[0], seg[2]);
      minY = Math.min(minY, seg[1], seg[3]);
      maxY = Math.max(maxY, seg[1], seg[3]);
    }
    const cx = Number.isFinite(minX) ? (minX + maxX) / 2 : 0;
    const cy = Number.isFinite(minY) ? (minY + maxY) / 2 : 0;

    const wallOut: number[] = [];
    const infillOut: number[] = [];
    const supOut: number[] = [];
    for (const [x1, y1, x2, y2, kind] of best.segments) {
      const target =
        kind === "support" ? supOut : kind === "infill" ? infillOut : wallOut;
      pushSeg(target, x1 - cx, yDraw, -(y1 - cy), x2 - cx, -(y2 - cy));
    }

    return {
      zMm: best.z_mm,
      wallPts: new Float32Array(wallOut),
      infillPts: new Float32Array(infillOut),
      supportPts: new Float32Array(supOut),
      source: "gcode",
    };
  }

  const wallOut: number[] = [];
  const infillOut: number[] = [];
  const supOut: number[] = [];

  if (root) {
    root.updateMatrixWorld(true);
    const v0 = new THREE.Vector3();
    const v1 = new THREE.Vector3();
    const v2 = new THREE.Vector3();

    const segments: Array<[number, number, number, number]> = [];
    let cXSum = 0;
    let cZSum = 0;

    const addIntersect = (
      ax: number,
      ay: number,
      az: number,
      bx: number,
      by: number,
      bz: number,
      pts: Array<[number, number]>
    ) => {
      const da = ay - zMm;
      const db = by - zMm;
      if ((da >= 0 && db < 0) || (da < 0 && db >= 0)) {
        const t = (zMm - ay) / (by - ay);
        pts.push([ax + (bx - ax) * t, az + (bz - az) * t]);
      }
    };

    root.traverse((node) => {
      if (!(node instanceof THREE.Mesh) || node.userData?.isHelper) return;
      const geom = node.geometry as THREE.BufferGeometry | undefined;
      if (!geom) return;
      const pos = geom.getAttribute("position");
      if (!pos) return;
      const index = geom.getIndex();
      const mat = node.matrixWorld;
      const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);

      for (let t = 0; t < triCount; t++) {
        const i0 = index ? index.getX(t * 3) : t * 3;
        const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

        v0.fromBufferAttribute(pos, i0).applyMatrix4(mat);
        v1.fromBufferAttribute(pos, i1).applyMatrix4(mat);
        v2.fromBufferAttribute(pos, i2).applyMatrix4(mat);

        const maxY = Math.max(v0.y, v1.y, v2.y);
        const minY = Math.min(v0.y, v1.y, v2.y);
        if (zMm < minY || zMm > maxY) continue;

        const pts: Array<[number, number]> = [];
        addIntersect(v0.x, v0.y, v0.z, v1.x, v1.y, v1.z, pts);
        addIntersect(v1.x, v1.y, v1.z, v2.x, v2.y, v2.z, pts);
        addIntersect(v2.x, v2.y, v2.z, v0.x, v0.y, v0.z, pts);

        if (pts.length >= 2) {
          const [x1, z1] = pts[0];
          const [x2, z2] = pts[1];
          const dx = x2 - x1;
          const dz = z2 - z1;
          if (dx * dx + dz * dz > 1e-4) {
            segments.push([x1, z1, x2, z2]);
            cXSum += x1 + x2;
            cZSum += z1 + z2;
          }
        }
      }
    });

    const segN = segments.length;
    if (segN > 0) {
      const cx = cXSum / (segN * 2);
      const cz = cZSum / (segN * 2);

      // Outer perimeter loop
      for (const [x1, z1, x2, z2] of segments) {
        pushSeg(wallOut, x1, yDraw, z1, x2, z2);
      }

      // Inner perimeter rings inset slightly toward local centroid
      const shells = Math.min(3, Math.max(1, wallCount - 1));
      for (let s = 1; s < shells; s++) {
        const shrink = Math.max(0.75, 1 - s * 0.04);
        for (const [x1, z1, x2, z2] of segments) {
          pushSeg(
            wallOut,
            cx + (x1 - cx) * shrink,
            yDraw,
            cz + (z1 - cz) * shrink,
            cx + (x2 - cx) * shrink,
            cz + (z2 - cz) * shrink
          );
        }
      }

      // Interior infill hatching scanlines inside XZ contour spans
      if (infillPct > 0) {
        let minZ = Infinity, maxZ = -Infinity;
        for (const [, z1, , z2] of segments) {
          minZ = Math.min(minZ, z1, z2);
          maxZ = Math.max(maxZ, z1, z2);
        }
        const spanZ = Math.max(1, maxZ - minZ);
        const step = Math.max(1.8, Math.min(14, spanZ / Math.max(4, Math.round((infillPct / 100) * 28))));

        for (let scanZ = minZ + step * 0.5; scanZ < maxZ; scanZ += step) {
          const xs: number[] = [];
          for (const [x1, z1, x2, z2] of segments) {
            if ((z1 <= scanZ && z2 > scanZ) || (z2 <= scanZ && z1 > scanZ)) {
              const t = (scanZ - z1) / (z2 - z1);
              xs.push(x1 + t * (x2 - x1));
            }
          }
          xs.sort((a, b) => a - b);
          for (let i = 0; i + 1 < xs.length; i += 2) {
            if (xs[i + 1] - xs[i] > 0.6) {
              pushSeg(infillOut, xs[i] + 0.3, yDraw, scanZ, xs[i + 1] - 0.3, scanZ);
            }
          }
        }
      }
    }
  }

  for (const p of supportPillars) {
    if (zMm >= p.yBottom && zMm <= p.yBottom + p.height) {
      pushSeg(supOut, p.x - 0.8, yDraw, p.z - 0.8, p.x + 0.8, p.z + 0.8);
      pushSeg(supOut, p.x + 0.8, yDraw, p.z - 0.8, p.x - 0.8, p.z + 0.8);
    }
  }

  return {
    zMm,
    wallPts: new Float32Array(wallOut),
    infillPts: new Float32Array(infillOut),
    supportPts: new Float32Array(supOut),
    source: "mesh-section",
  };
}
