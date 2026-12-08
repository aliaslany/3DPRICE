export type NestingInputItem = {
  id: string;
  label: string;
  widthMm: number;
  depthMm: number;
  heightMm: number;
  quantity: number;
};

export type PackedPlacement = {
  itemId: string;
  copyIndex: number;
  plateIndex: number;
  label: string;
  x: number;
  y: number;
  w: number;
  d: number;
  rotated: boolean;
};

export type PlateNestingResult = {
  platesNeeded: number;
  plateWidthMm: number;
  plateDepthMm: number;
  totalParts: number;
  oversizedParts: number;
  areaUtilizationPct: number;
  sharedSetupSavingsPct: number;
  placements: PackedPlacement[];
};

const MAX_RENDERED_PARTS = 64;

/**
 * 2D shelf bin-packing with 90-degree rotation across calibrated build plates.
 * Computes exact XY positions, plate utilization, and shared bed-prep amortization.
 */
export function packPartsOnBuildPlate(
  items: NestingInputItem[],
  bedVolumeMm: { x: number; y: number; z: number },
  gapMm = 6
): PlateNestingResult {
  const margin = 4;
  const maxW = Math.max(20, bedVolumeMm.x - margin * 2);
  const maxD = Math.max(20, bedVolumeMm.z - margin * 2);

  type PartBox = {
    itemId: string;
    copyIndex: number;
    label: string;
    w: number;
    d: number;
    h: number;
  };

  const expanded: PartBox[] = [];
  let totalParts = 0;

  for (const item of items) {
    const qty = Math.max(1, Math.round(item.quantity));
    totalParts += qty;
    const renderQty = Math.min(qty, Math.max(1, MAX_RENDERED_PARTS - expanded.length));
    for (let c = 0; c < renderQty; c++) {
      expanded.push({
        itemId: item.id,
        copyIndex: c,
        label: item.label,
        w: Math.max(4, item.widthMm),
        d: Math.max(4, item.depthMm),
        h: Math.max(2, item.heightMm),
      });
    }
    if (expanded.length >= MAX_RENDERED_PARTS) break;
  }

  // Sort tallest/largest footprint first (Best-Area-Fit shelf heuristic)
  expanded.sort((a, b) => b.w * b.d - a.w * a.d);

  type Shelf = { y: number; height: number; cursorX: number };
  type Plate = { shelves: Shelf[]; usedArea: number };
  const plates: Plate[] = [{ shelves: [], usedArea: 0 }];
  const placements: PackedPlacement[] = [];
  let oversizedParts = 0;

  for (const part of expanded) {
    // Choose orientation fitting inside bed (prefer wider along X for sleeker shelves)
    let w = part.w;
    let d = part.d;
    let rotated = false;

    const fitsNormal = w <= maxW && d <= maxD && part.h <= bedVolumeMm.y;
    const fitsRotated = d <= maxW && w <= maxD && part.h <= bedVolumeMm.y;

    if (!fitsNormal && fitsRotated) {
      [w, d] = [d, w];
      rotated = true;
    } else if (!fitsNormal && !fitsRotated) {
      oversizedParts++;
      placements.push({
        itemId: part.itemId,
        copyIndex: part.copyIndex,
        plateIndex: 0,
        label: part.label,
        x: margin,
        y: margin,
        w: Math.min(w, bedVolumeMm.x - margin * 2),
        d: Math.min(d, bedVolumeMm.z - margin * 2),
        rotated: false,
      });
      continue;
    } else if (fitsNormal && fitsRotated && d > w) {
      [w, d] = [d, w];
      rotated = true;
    }

    let placed = false;
    for (let pIdx = 0; pIdx < plates.length && !placed; pIdx++) {
      const plate = plates[pIdx];
      for (const shelf of plate.shelves) {
        const tryOrientations: Array<{ pw: number; pd: number; rot: boolean }> = [
          { pw: w, pd: d, rot: rotated },
          ...(Math.abs(w - d) > 0.5 ? [{ pw: d, pd: w, rot: !rotated }] : []),
        ];
        for (const o of tryOrientations) {
          if (
            shelf.cursorX + o.pw <= margin + maxW &&
            shelf.y + o.pd <= margin + maxD &&
            o.pd <= shelf.height
          ) {
            placements.push({
              itemId: part.itemId,
              copyIndex: part.copyIndex,
              plateIndex: pIdx,
              label: part.label,
              x: shelf.cursorX,
              y: shelf.y,
              w: o.pw,
              d: o.pd,
              rotated: o.rot,
            });
            shelf.cursorX += o.pw + gapMm;
            plate.usedArea += o.pw * o.pd;
            placed = true;
            break;
          }
        }
        if (placed) break;
      }

      if (!placed) {
        const nextY =
          plate.shelves.length === 0
            ? margin
            : plate.shelves[plate.shelves.length - 1].y +
              plate.shelves[plate.shelves.length - 1].height +
              gapMm;
        const chosen =
          w <= maxW && nextY + d <= margin + maxD
            ? { pw: w, pd: d, rot: rotated }
            : d <= maxW && nextY + w <= margin + maxD
            ? { pw: d, pd: w, rot: !rotated }
            : null;
        if (chosen) {
          plate.shelves.push({
            y: nextY,
            height: chosen.pd,
            cursorX: margin + chosen.pw + gapMm,
          });
          placements.push({
            itemId: part.itemId,
            copyIndex: part.copyIndex,
            plateIndex: pIdx,
            label: part.label,
            x: margin,
            y: nextY,
            w: chosen.pw,
            d: chosen.pd,
            rotated: chosen.rot,
          });
          plate.usedArea += chosen.pw * chosen.pd;
          placed = true;
        }
      }
    }

    if (!placed) {
      const pIdx = plates.length;
      plates.push({
        shelves: [{ y: margin, height: d, cursorX: margin + w + gapMm }],
        usedArea: w * d,
      });
      placements.push({
        itemId: part.itemId,
        copyIndex: part.copyIndex,
        plateIndex: pIdx,
        label: part.label,
        x: margin,
        y: margin,
        w,
        d,
        rotated,
      });
    }
  }

  // Extrapolate plate count proportionally if user requested > MAX_RENDERED_PARTS
  const renderedCount = expanded.length || 1;
  const rawPlates = plates.length;
  const platesNeeded =
    totalParts > renderedCount
      ? Math.ceil((rawPlates * totalParts) / renderedCount)
      : rawPlates;

  const usablePlateArea = bedVolumeMm.x * bedVolumeMm.z;
  const firstPlateUtil =
    usablePlateArea > 0
      ? Math.min(100, (plates[0].usedArea / usablePlateArea) * 100)
      : 0;

  // Shared bed heat-up & print prep amortization (0% for single part, up to 12%)
  const consolidatedRuns = Math.max(0, totalParts - platesNeeded);
  const sharedSetupSavingsPct =
    totalParts > 1 && consolidatedRuns > 0
      ? Number(Math.min(12, (consolidatedRuns / totalParts) * 14).toFixed(1))
      : 0;

  return {
    platesNeeded,
    plateWidthMm: bedVolumeMm.x,
    plateDepthMm: bedVolumeMm.z,
    totalParts,
    oversizedParts,
    areaUtilizationPct: Number(firstPlateUtil.toFixed(1)),
    sharedSetupSavingsPct,
    placements,
  };
}
