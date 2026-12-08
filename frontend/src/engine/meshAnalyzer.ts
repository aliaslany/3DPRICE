import * as THREE from "three";
import {
  MATERIALS,
  MaterialId,
  PRINTER_PROFILES,
  PrinterId,
  ProcessType,
} from "../data/catalog";

export type SupportPillar = {
  x: number;
  z: number;
  yBottom: number;
  yTop: number;
  height: number;
};

type ColumnHit = {
  y: number;
  ny: number;
};

type GridColumn = {
  x: number;
  z: number;
  cellArea: number;
  hits: ColumnHit[];
};

export type OverhangBin = {
  // binned by downward ny threshold for instant support-angle recalculation
  areaMm2: number;
  absNy: number; // sin(angle_from_vertical) = -ny > 0
};

export type GeometryAnalysis = {
  dims: { x: number; y: number; z: number };
  triangles: number;
  volumeCm3: number;
  isWatertight: boolean;
  surfaceAreaCm2: number;
  sideAreaMm2: number;
  flatAreaMm2: number;
  columns: GridColumn[];
  downwardFaces: OverhangBin[];
};

export type PrintConfig = {
  material: MaterialId;
  printerId?: PrinterId;
  layerHeight: number;
  infill: number;
  walls: number;
  supports: boolean;
  supportAngle: number;
};

export type CostConfig = {
  filamentPerKg: number;
  machinePerHour: number;
  printerMachineMultiplier?: number;
  labor: number;
  delivery: number;
  deliveryEnabled: boolean;
  markup: number;
  quantity: number;
  minOrderFee?: number;
  failureRiskPct?: number;
  taxRatePct?: number;
};

export type QuoteBreakdown = {
  unitMaterialCost: number;
  unitMachineCost: number;
  materialCost: number;
  machineCost: number;
  batchDiscountPct: number;
  batchDiscount: number;
  failureRiskPct: number;
  riskAllowance: number;
  laborCost: number;
  deliveryCost: number;
  baseCost: number;
  markupAmount: number;
  minOrderFee: number;
  minOrderApplied: boolean;
  taxRatePct: number;
  taxAmount: number;
  total: number;
  unitPrice: number;
};

export type RotationSteps = {
  x: number;
  y: number;
  z: number;
};

export type OrientationCandidate = {
  rotation: RotationSteps;
  analysis: GeometryAnalysis;
};

export type PrintabilityFlags = {
  exceedsBed: boolean;
  tinyScale: boolean;
  nonManifold: boolean;
  unsupportedOverhang: boolean;
};

export type SimulationEstimate = {
  dims: { x: number; y: number; z: number };
  triangles: number;
  volumeCm3: number;
  isWatertight: boolean;
  surfaceAreaCm2: number;
  overhangAreaCm2: number;
  modelWeightG: number;
  supportWeightG: number;
  weightG: number;
  layers: number;
  printTimeSec: number;
  filamentMeters: number;
  printerId: PrinterId;
  process: ProcessType;
  supportPillars: SupportPillar[];
  warnings: string[];
  flags: PrintabilityFlags;
  quote: QuoteBreakdown;
  source: "browser-simulator" | "cura-api";
};

const GRID_RES = 36;
const LINE_WIDTH_MM = 0.4;
const FILAMENT_DIAMETER_MM = 1.75;

export function extractGeometryAnalysis(root: THREE.Object3D): GeometryAnalysis {
  root.updateMatrixWorld(true);

  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const cross = new THREE.Vector3();
  const min = new THREE.Vector3(Infinity, Infinity, Infinity);
  const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);

  type TriRecord = {
    x0: number;
    y0: number;
    z0: number;
    x1: number;
    y1: number;
    z1: number;
    x2: number;
    y2: number;
    z2: number;
    ny: number;
  };

  const horizontalTris: TriRecord[] = [];
  const downwardFaces: OverhangBin[] = [];

  let triangles = 0;
  let signedVolumeMm3 = 0;
  let surfaceAreaMm2 = 0;
  let sideAreaMm2 = 0;
  let flatAreaMm2 = 0;

  root.traverse((node) => {
    if (!(node instanceof THREE.Mesh) || node.userData?.isHelper) return;
    const geom = node.geometry as THREE.BufferGeometry | undefined;
    if (!geom) return;
    const pos = geom.getAttribute("position");
    if (!pos) return;

    const index = geom.getIndex();
    const matrix = node.matrixWorld;
    const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);

    for (let t = 0; t < triCount; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

      v0.fromBufferAttribute(pos, i0).applyMatrix4(matrix);
      v1.fromBufferAttribute(pos, i1).applyMatrix4(matrix);
      v2.fromBufferAttribute(pos, i2).applyMatrix4(matrix);

      min.min(v0).min(v1).min(v2);
      max.max(v0).max(v1).max(v2);
      triangles++;

      cross.crossVectors(v1, v2);
      signedVolumeMm3 += v0.dot(cross) / 6;

      e1.subVectors(v1, v0);
      e2.subVectors(v2, v0);
      cross.crossVectors(e1, e2);
      const area = 0.5 * cross.length();
      if (area <= 1e-6) continue;

      surfaceAreaMm2 += area;
      const ny = cross.y / (2 * area);
      flatAreaMm2 += area * Math.abs(ny);
      sideAreaMm2 += area * Math.sqrt(Math.max(0, 1 - ny * ny));

      const cy = (v0.y + v1.y + v2.y) / 3;
      if (ny < -0.05 && cy > 0.5) {
        downwardFaces.push({ areaMm2: area, absNy: -ny });
      }

      if (Math.abs(ny) >= 0.05) {
        horizontalTris.push({
          x0: v0.x,
          y0: v0.y,
          z0: v0.z,
          x1: v1.x,
          y1: v1.y,
          z1: v1.z,
          x2: v2.x,
          y2: v2.y,
          z2: v2.z,
          ny,
        });
      }
    }
  });

  if (triangles === 0 || !Number.isFinite(min.x)) {
    return {
      dims: { x: 0, y: 0, z: 0 },
      triangles: 0,
      volumeCm3: 0,
      isWatertight: false,
      surfaceAreaCm2: 0,
      sideAreaMm2: 0,
      flatAreaMm2: 0,
      columns: [],
      downwardFaces: [],
    };
  }

  const sizeX = Math.max(0.01, max.x - min.x);
  const sizeY = Math.max(0.01, max.y - min.y);
  const sizeZ = Math.max(0.01, max.z - min.z);
  const bboxVolMm3 = sizeX * sizeY * sizeZ;
  const absVolMm3 = Math.abs(signedVolumeMm3);

  const isWatertight =
    absVolMm3 >= bboxVolMm3 * 0.005 && absVolMm3 <= bboxVolMm3 * 1.05;
  const effectiveVolMm3 = isWatertight ? absVolMm3 : bboxVolMm3 * 0.35;

  // Build spatial column hits for accurate support detection & visualization
  const dx = sizeX / GRID_RES;
  const dz = sizeZ / GRID_RES;
  const cellArea = dx * dz;
  const columns: GridColumn[] = new Array(GRID_RES * GRID_RES);
  for (let iz = 0; iz < GRID_RES; iz++) {
    for (let ix = 0; ix < GRID_RES; ix++) {
      columns[iz * GRID_RES + ix] = {
        x: min.x + (ix + 0.5) * dx,
        z: min.z + (iz + 0.5) * dz,
        cellArea,
        hits: [],
      };
    }
  }

  for (let i = 0; i < horizontalTris.length; i++) {
    const tri = horizontalTris[i];
    const tMinX = Math.min(tri.x0, tri.x1, tri.x2);
    const tMaxX = Math.max(tri.x0, tri.x1, tri.x2);
    const tMinZ = Math.min(tri.z0, tri.z1, tri.z2);
    const tMaxZ = Math.max(tri.z0, tri.z1, tri.z2);

    const ix0 = Math.max(0, Math.floor((tMinX - min.x) / dx));
    const ix1 = Math.min(GRID_RES - 1, Math.floor((tMaxX - min.x) / dx));
    const iz0 = Math.max(0, Math.floor((tMinZ - min.z) / dz));
    const iz1 = Math.min(GRID_RES - 1, Math.floor((tMaxZ - min.z) / dz));

    const denom =
      (tri.z1 - tri.z2) * (tri.x0 - tri.x2) +
      (tri.x2 - tri.x1) * (tri.z0 - tri.z2);
    if (Math.abs(denom) < 1e-9) continue;

    for (let iz = iz0; iz <= iz1; iz++) {
      const cz = min.z + (iz + 0.5) * dz;
      for (let ix = ix0; ix <= ix1; ix++) {
        const cx = min.x + (ix + 0.5) * dx;
        const w0 =
          ((tri.z1 - tri.z2) * (cx - tri.x2) +
            (tri.x2 - tri.x1) * (cz - tri.z2)) /
          denom;
        if (w0 < -1e-4) continue;
        const w1 =
          ((tri.z2 - tri.z0) * (cx - tri.x2) +
            (tri.x0 - tri.x2) * (cz - tri.z2)) /
          denom;
        if (w1 < -1e-4) continue;
        const w2 = 1 - w0 - w1;
        if (w2 < -1e-4) continue;

        const y = w0 * tri.y0 + w1 * tri.y1 + w2 * tri.y2 - min.y;
        columns[iz * GRID_RES + ix].hits.push({ y, ny: tri.ny });
      }
    }
  }

  // Pre-sort hits per column once
  const activeColumns: GridColumn[] = [];
  for (let i = 0; i < columns.length; i++) {
    if (columns[i].hits.length > 0) {
      columns[i].hits.sort((a, b) => a.y - b.y);
      activeColumns.push(columns[i]);
    }
  }

  return {
    dims: { x: sizeX, y: sizeY, z: sizeZ },
    triangles,
    volumeCm3: effectiveVolMm3 / 1000,
    isWatertight,
    surfaceAreaCm2: surfaceAreaMm2 / 100,
    sideAreaMm2,
    flatAreaMm2,
    columns: activeColumns,
    downwardFaces,
  };
}

export function computeQuoteFromMetrics(
  weightG: number,
  printTimeSec: number,
  cost: CostConfig
): QuoteBreakdown {
  const qty = Math.max(1, Math.round(cost.quantity || 1));
  const machineMult = Math.max(0.1, cost.printerMachineMultiplier ?? 1);
  const unitMaterialCost = (weightG / 1000) * Math.max(0, cost.filamentPerKg);
  const unitMachineCost =
    (printTimeSec / 3600) * Math.max(0, cost.machinePerHour) * machineMult;
  const materialCost = unitMaterialCost * qty;
  const machineCost = unitMachineCost * qty;

  const batchDiscountPct = qty >= 25 ? 15 : qty >= 10 ? 10 : qty >= 5 ? 5 : 0;
  const batchDiscount = (materialCost + machineCost) * (batchDiscountPct / 100);
  const failureRiskPct = Math.max(0, Math.min(50, cost.failureRiskPct ?? 0));
  const riskAllowance =
    (materialCost + machineCost - batchDiscount) * (failureRiskPct / 100);

  const laborCost = Math.max(0, cost.labor);
  const baseCost =
    materialCost + machineCost - batchDiscount + riskAllowance + laborCost;
  const markupAmount = baseCost * (Math.max(0, cost.markup) / 100);
  const minOrderFee = Math.max(0, cost.minOrderFee ?? 0);
  const preDeliveryRaw = baseCost + markupAmount;
  const minOrderApplied = minOrderFee > 0 && preDeliveryRaw < minOrderFee;
  const preDelivery = minOrderApplied ? minOrderFee : preDeliveryRaw;

  const deliveryCost = cost.deliveryEnabled ? Math.max(0, cost.delivery) : 0;
  const preTaxTotal = preDelivery + deliveryCost;
  const taxRatePct = Math.max(0, Math.min(40, cost.taxRatePct ?? 0));
  const taxAmount = preTaxTotal * (taxRatePct / 100);
  const total = preTaxTotal + taxAmount;
  const unitPrice = total / qty;

  return {
    unitMaterialCost,
    unitMachineCost,
    materialCost,
    machineCost,
    batchDiscountPct,
    batchDiscount,
    failureRiskPct,
    riskAllowance,
    laborCost,
    deliveryCost,
    baseCost,
    markupAmount,
    minOrderFee,
    minOrderApplied,
    taxRatePct,
    taxAmount,
    total,
    unitPrice,
  };
}

export function estimatePrintFromGeometry(
  analysis: GeometryAnalysis,
  print: PrintConfig,
  cost: CostConfig
): SimulationEstimate {
  const matSpec = MATERIALS[print.material];
  const printerId: PrinterId =
    print.printerId ||
    (matSpec.process === "SLA" ? "sla_resin" : "generic_fdm_220");
  const printer = PRINTER_PROFILES[printerId];
  const isSla = printer.process === "SLA";
  const volumeMm3 = analysis.volumeCm3 * 1000;
  const layerHeight = Math.max(
    printer.layerMinMm,
    Math.min(printer.layerMaxMm, print.layerHeight)
  );
  const walls = Math.max(1, Math.min(10, Math.round(print.walls)));
  const infillFrac = Math.max(0, Math.min(100, print.infill)) / 100;

  // Overhang calculation based on support_angle (measured from vertical)
  const sinThreshold = Math.sin((print.supportAngle * Math.PI) / 180);
  let overhangAreaMm2 = 0;
  for (let i = 0; i < analysis.downwardFaces.length; i++) {
    if (analysis.downwardFaces[i].absNy > sinThreshold) {
      overhangAreaMm2 += analysis.downwardFaces[i].areaMm2;
    }
  }

  // Support column detection from pre-sorted vertical ray sweeps
  const supportPillars: SupportPillar[] = [];
  let rawSupportAirVolMm3 = 0;

  for (let c = 0; c < analysis.columns.length; c++) {
    const col = analysis.columns[c];
    let lastSolidTopY = 0;
    let lastPillarTopY = -1;

    for (let h = 0; h < col.hits.length; h++) {
      const hit = col.hits[h];
      if (hit.ny > 0.05) {
        if (hit.y > lastSolidTopY) lastSolidTopY = hit.y;
      } else if (hit.ny < -sinThreshold) {
        const gap = hit.y - lastSolidTopY;
        if (gap > 0.8 && Math.abs(hit.y - lastPillarTopY) > 0.5) {
          rawSupportAirVolMm3 += col.cellArea * gap;
          supportPillars.push({
            x: col.x,
            z: col.z,
            yBottom: lastSolidTopY,
            yTop: hit.y,
            height: gap,
          });
          lastPillarTopY = hit.y;
        }
      }
    }
  }

  const layers = Math.max(1, Math.ceil(analysis.dims.y / layerHeight));
  let modelWeightG = 0;
  let supportWeightG = 0;
  let printTimeSec = 0;
  let filamentMeters = 0;

  if (isSla) {
    // Industrial MSLA Resin: solid photopolymer cure + fine tree support ratio + wash/cure
    const modelResinMm3 = volumeMm3;
    const supportResinMm3 = print.supports ? rawSupportAirVolMm3 * 0.12 : 0;
    modelWeightG = (modelResinMm3 / 1000) * matSpec.density;
    supportWeightG = (supportResinMm3 / 1000) * matSpec.density;
    printTimeSec = Math.round((layers * 8.5) / matSpec.speedFactor + 900);
    filamentMeters = 0;
  } else {
    // FDM slicing physics calibrated to nozzle width & print speed
    const lineWidth = printer.nozzleOrPixelMm || LINE_WIDTH_MM;
    const wallThickness = walls * lineWidth;
    const topBottomThickness = Math.max(0.8, 5 * layerHeight);
    const rawShellVolMm3 =
      analysis.sideAreaMm2 * wallThickness * 0.88 +
      analysis.flatAreaMm2 * topBottomThickness * 0.85;

    const shellVolMm3 =
      volumeMm3 > 0
        ? volumeMm3 * (1 - Math.exp(-rawShellVolMm3 / volumeMm3))
        : 0;
    const interiorVolMm3 = Math.max(0, volumeMm3 - shellVolMm3);
    const infillVolMm3 = interiorVolMm3 * infillFrac;
    const modelExtrudedMm3 = shellVolMm3 + infillVolMm3;

    // 15% zigzag support density + interface roof allowance
    const supportExtrudedMm3 = print.supports ? rawSupportAirVolMm3 * 0.165 : 0;

    modelWeightG = (modelExtrudedMm3 / 1000) * matSpec.density;
    supportWeightG = (supportExtrudedMm3 / 1000) * matSpec.density;

    const crossSectionMm2 = lineWidth * layerHeight;
    const shellPathMm = shellVolMm3 / crossSectionMm2;
    const infillPathMm = infillVolMm3 / crossSectionMm2;
    const supportPathMm = supportExtrudedMm3 / crossSectionMm2;

    const basePrintTimeSec =
      (shellPathMm / 26 + infillPathMm / 56 + supportPathMm / 48) /
        printer.speedMultiplier +
      layers * 1.4 +
      120;

    printTimeSec = Math.round(basePrintTimeSec / matSpec.speedFactor);

    const filamentCrossSectionMm2 =
      (Math.PI * FILAMENT_DIAMETER_MM * FILAMENT_DIAMETER_MM) / 4;
    filamentMeters =
      (modelExtrudedMm3 + supportExtrudedMm3) / filamentCrossSectionMm2 / 1000;
  }

  const weightG = modelWeightG + supportWeightG;

  // Warnings matching active printer's build volume
  const bv = printer.buildVolumeMm;
  const exceedsBed =
    analysis.dims.x > bv.x ||
    analysis.dims.z > bv.y ||
    analysis.dims.y > bv.z;
  const tinyScale =
    analysis.dims.x > 0 &&
    Math.max(analysis.dims.x, analysis.dims.y, analysis.dims.z) < 4;
  const nonManifold = !analysis.isWatertight && analysis.triangles > 0;
  const unsupportedOverhang = !print.supports && overhangAreaMm2 > 150;

  const warnings: string[] = [];
  if (exceedsBed) {
    warnings.push(
      `Exceeds ${bv.x} × ${bv.y} × ${bv.z} mm ${printer.process} build volume — reduce scale or switch printer.`
    );
  }
  if (tinyScale) {
    warnings.push(
      "Model is under 4 mm — if exported in meters or inches, increase scale."
    );
  }
  if (nonManifold) {
    warnings.push(
      "Open or non-manifold mesh detected — volume estimated from bounding shell."
    );
  }
  if (unsupportedOverhang) {
    warnings.push(
      `${(overhangAreaMm2 / 100).toFixed(1)} cm² overhangs exceed ${print.supportAngle}° with supports disabled — consider enabling supports or rotating.`
    );
  }

  const quote = computeQuoteFromMetrics(weightG, printTimeSec, {
    ...cost,
    printerMachineMultiplier: printer.machineMultiplier,
  });

  return {
    dims: analysis.dims,
    triangles: analysis.triangles,
    volumeCm3: analysis.volumeCm3,
    isWatertight: analysis.isWatertight,
    surfaceAreaCm2: analysis.surfaceAreaCm2,
    overhangAreaCm2: overhangAreaMm2 / 100,
    modelWeightG,
    supportWeightG,
    weightG,
    layers,
    printTimeSec,
    filamentMeters,
    printerId,
    process: printer.process,
    supportPillars: print.supports ? supportPillars : [],
    warnings,
    flags: {
      exceedsBed,
      tinyScale,
      nonManifold,
      unsupportedOverhang,
    },
    quote,
    source: "browser-simulator",
  };
}

const PRINCIPAL_ROTATIONS: RotationSteps[] = [
  { x: 0, y: 0, z: 0 },
  { x: 1, y: 0, z: 0 },
  { x: 2, y: 0, z: 0 },
  { x: 3, y: 0, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: 3 },
  { x: 0, y: 1, z: 0 },
];

export function computeOrientationCandidates(
  root: THREE.Object3D,
  totalScale: number
): OrientationCandidate[] {
  const prevPos = root.position.clone();
  const prevRot = root.rotation.clone();
  const prevScale = root.scale.clone();

  const candidates: OrientationCandidate[] = [];
  const s = Math.max(0.05, totalScale);

  for (const rot of PRINCIPAL_ROTATIONS) {
    root.position.set(0, 0, 0);
    root.rotation.set(
      THREE.MathUtils.degToRad(rot.x * 90),
      THREE.MathUtils.degToRad(rot.y * 90),
      THREE.MathUtils.degToRad(rot.z * 90)
    );
    root.scale.set(s, s, s);
    root.updateMatrixWorld(true);

    const box = new THREE.Box3().setFromObject(root);
    if (!box.isEmpty()) {
      const center = box.getCenter(new THREE.Vector3());
      root.position.set(-center.x, -box.min.y, -center.z);
    }
    root.updateMatrixWorld(true);

    candidates.push({
      rotation: rot,
      analysis: extractGeometryAnalysis(root),
    });
  }

  root.position.copy(prevPos);
  root.rotation.copy(prevRot);
  root.scale.copy(prevScale);
  root.updateMatrixWorld(true);

  return candidates;
}
