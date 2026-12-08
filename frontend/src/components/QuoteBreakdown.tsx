import { useMemo, useState } from "react";
import {
  CurrencyPreset,
  formatDuration,
  formatMoney,
  PRINTER_PROFILES,
  PrinterId,
} from "../data/catalog";
import { DfmAnalysis, enrichDfmWithEstimate } from "../engine/dfmAnalyzer";
import {
  CostConfig,
  estimatePrintFromGeometry,
  GeometryAnalysis,
  PrintConfig,
  RotationSteps,
  SimulationEstimate,
} from "../engine/meshAnalyzer";
import {
  NestingInputItem,
  packPartsOnBuildPlate,
} from "../engine/plateNesting";
import { Lang, PRINTER_I18N, UI_COPY } from "../i18n/translations";

export type SavedQuoteItem = {
  id: string;
  modelName: string;
  material: string;
  layerHeight: number;
  infill: number;
  supports: boolean;
  quantity: number;
  weightG: number;
  printTimeSec: number;
  printerId?: PrinterId;
  dimsMm?: { x: number; y: number; z: number };
  currencyCode: string;
  unitPrice: number;
  total: number;
};

type SnippetTab = "quality" | "receipt" | "nesting" | "dfm";

export type AutoOrientSuggestion = {
  rotation: RotationSteps;
  newTotal: number;
  savings: number;
  savingsPct: number;
  weightSavedG: number;
  fixesBedFit: boolean;
};

type Props = {
  lang: Lang;
  viewMode: "customer" | "operator";
  modelName: string;
  analysis: GeometryAnalysis | null;
  estimate: SimulationEstimate | null;
  autoOrient: AutoOrientSuggestion | null;
  printConfig: PrintConfig;
  costConfig: CostConfig;
  currency: CurrencyPreset;
  savedQuotes: SavedQuoteItem[];
  dfm?: DfmAnalysis | null;
  showDfmHeatmap?: boolean;
  onToggleDfmHeatmap?: () => void;
  onApplyQualityPreset: (layerHeight: number, infill: number, walls: number) => void;
  onApplyAutoOrient: (rotation: RotationSteps) => void;
  onScaleToFit: () => void;
  onApplyUnitMultiplier: (multiplier: number) => void;
  onAddSavedQuote: () => void;
  onOpenPdfQuote: () => void;
  onCheckout?: () => void;
  onShareLink: () => void;
  shareStatus?: string | null;
  onRemoveSavedQuote: (id: string) => void;
  onClearSavedQuotes: () => void;
};

export default function QuoteBreakdown({
  lang,
  viewMode,
  modelName,
  analysis,
  estimate,
  autoOrient,
  printConfig,
  costConfig,
  currency,
  savedQuotes,
  dfm = null,
  showDfmHeatmap = false,
  onToggleDfmHeatmap,
  onApplyQualityPreset,
  onApplyAutoOrient,
  onScaleToFit,
  onApplyUnitMultiplier,
  onAddSavedQuote,
  onOpenPdfQuote,
  onCheckout,
  onShareLink,
  shareStatus,
  onRemoveSavedQuote,
  onClearSavedQuotes,
}: Props) {
  const [copied, setCopied] = useState(false);
  const [activeTab, setActiveTab] = useState<SnippetTab>("quality");
  const t = UI_COPY[lang];
  const isCustomer = viewMode === "customer";
  const activePrinterId: PrinterId =
    estimate?.printerId || printConfig.printerId || "generic_fdm_220";
  const activePrinter = PRINTER_PROFILES[activePrinterId];
  const isSla = (estimate?.process || activePrinter.process) === "SLA";

  const effectiveDfm = useMemo(
    () =>
      enrichDfmWithEstimate(
        dfm,
        estimate,
        activePrinterId,
        printConfig.supportAngle
      ),
    [dfm, estimate, activePrinterId, printConfig.supportAngle]
  );

  const nesting = useMemo(() => {
    const items: NestingInputItem[] = [];
    if (savedQuotes.length > 0) {
      for (const q of savedQuotes) {
        items.push({
          id: q.id,
          label: q.modelName,
          widthMm: q.dimsMm?.x || estimate?.dims.x || 48,
          depthMm: q.dimsMm?.z || estimate?.dims.z || 48,
          heightMm: q.dimsMm?.y || estimate?.dims.y || 36,
          quantity: q.quantity,
        });
      }
    } else if (estimate) {
      items.push({
        id: "active",
        label: modelName,
        widthMm: estimate.dims.x,
        depthMm: estimate.dims.z,
        heightMm: estimate.dims.y,
        quantity: costConfig.quantity,
      });
    }
    return packPartsOnBuildPlate(items, activePrinter.buildVolumeMm);
  }, [savedQuotes, estimate, modelName, costConfig.quantity, activePrinter.buildVolumeMm]);

  const qualityTiers = useMemo(
    () =>
      isSla
        ? [
            { id: "draft", label: t.tierDraft, layerHeight: 0.1, infill: 100, walls: 3 },
            { id: "standard", label: t.tierStandard, layerHeight: 0.05, infill: 100, walls: 3 },
            { id: "fine", label: t.tierFine, layerHeight: 0.025, infill: 100, walls: 3 },
          ]
        : [
            { id: "draft", label: t.tierDraft, layerHeight: 0.28, infill: 15, walls: 2 },
            { id: "standard", label: t.tierStandard, layerHeight: 0.2, infill: 20, walls: 3 },
            { id: "fine", label: t.tierFine, layerHeight: 0.12, infill: 30, walls: 4 },
          ],
    [t, isSla]
  );

  const tierEstimates = useMemo(() => {
    if (!analysis || analysis.triangles === 0) return [];
    return qualityTiers.map((tier) => {
      const est = estimatePrintFromGeometry(
        analysis,
        {
          ...printConfig,
          layerHeight: tier.layerHeight,
          infill: tier.infill,
          walls: tier.walls,
        },
        costConfig
      );
      return { tier, est };
    });
  }, [analysis, printConfig, costConfig, qualityTiers]);

  if (!estimate) return null;

  const { quote, flags } = estimate;
  const totalSafe = Math.max(quote.total, 1e-9);
  const markupFactor = 1 + Math.max(0, costConfig.markup) / 100;

  // In Customer View, fold profit margin proportionally into buyer-facing lines
  const segments = isCustomer
    ? [
        {
          key: "material",
          label: t.segMaterial,
          value: quote.materialCost * markupFactor,
          pct: ((quote.materialCost * markupFactor) / totalSafe) * 100,
          color: "#aaa0ff",
        },
        {
          key: "machine",
          label: t.segManufacturing,
          value: quote.machineCost * markupFactor,
          pct: ((quote.machineCost * markupFactor) / totalSafe) * 100,
          color: "#6ce5c1",
        },
        {
          key: "labor",
          label: t.segLabor,
          value: quote.laborCost * markupFactor,
          pct: ((quote.laborCost * markupFactor) / totalSafe) * 100,
          color: "#f2b866",
        },
        ...(quote.deliveryCost > 0
          ? [
              {
                key: "delivery",
                label: t.segDelivery,
                value: quote.deliveryCost,
                pct: (quote.deliveryCost / totalSafe) * 100,
                color: "#69b3ff",
              },
            ]
          : []),
        ...(quote.taxAmount > 0
          ? [
              {
                key: "tax",
                label: t.taxVatLabel,
                value: quote.taxAmount,
                pct: (quote.taxAmount / totalSafe) * 100,
                color: "#f59e0b",
              },
            ]
          : []),
      ]
    : [
        {
          key: "material",
          label: t.segMaterial,
          value: quote.materialCost,
          pct: (quote.materialCost / totalSafe) * 100,
          color: "#aaa0ff",
        },
        {
          key: "machine",
          label: t.segMachine,
          value: quote.machineCost,
          pct: (quote.machineCost / totalSafe) * 100,
          color: "#6ce5c1",
        },
        {
          key: "labor",
          label: t.segLabor,
          value: quote.laborCost,
          pct: (quote.laborCost / totalSafe) * 100,
          color: "#f2b866",
        },
        ...(quote.deliveryCost > 0
          ? [
              {
                key: "delivery",
                label: t.segDelivery,
                value: quote.deliveryCost,
                pct: (quote.deliveryCost / totalSafe) * 100,
                color: "#69b3ff",
              },
            ]
          : []),
        ...(quote.taxAmount > 0
          ? [
              {
                key: "tax",
                label: t.taxVatLabel,
                value: quote.taxAmount,
                pct: (quote.taxAmount / totalSafe) * 100,
                color: "#f59e0b",
              },
            ]
          : []),
        {
          key: "markup",
          label: `${t.segMargin} (${costConfig.markup}%)`,
          value: quote.markupAmount,
          pct: (quote.markupAmount / totalSafe) * 100,
          color: "#d77cf7",
        },
      ];

  const copySummary = async () => {
    const lines = [
      `3DPRICE / PrintCost`,
      `${modelName}`,
      `${PRINTER_I18N.en[activePrinterId].name}`,
      `${estimate.dims.x.toFixed(1)} × ${estimate.dims.y.toFixed(1)} × ${estimate.dims.z.toFixed(1)} mm (${estimate.volumeCm3.toFixed(2)} cm³)`,
      isSla
        ? `${printConfig.material} · ${printConfig.layerHeight.toFixed(3)}mm UV · supports ${printConfig.supports ? "ON" : "OFF"}`
        : `${printConfig.material} · ${printConfig.layerHeight.toFixed(2)}mm · ${printConfig.infill}% · ${printConfig.walls}w`,
      `${t.metricTime}: ${formatDuration(estimate.printTimeSec, lang)} · ${estimate.weightG.toFixed(1)} g · ${estimate.layers}L`,
      `${t.quantityField}: ×${costConfig.quantity}`,
      `${t.rowTotal} (${currency.code}): ${formatMoney(quote.total, currency)}`,
    ];
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const downloadJson = () => {
    const payload = {
      generatedAt: new Date().toISOString(),
      model: modelName,
      currency: currency.code,
      printConfig,
      ...(isCustomer ? {} : { costConfig }),
      metrics: {
        dimensionsMm: estimate.dims,
        volumeCm3: Number(estimate.volumeCm3.toFixed(3)),
        triangles: estimate.triangles,
        layers: estimate.layers,
        modelWeightG: Number(estimate.modelWeightG.toFixed(2)),
        supportWeightG: Number(estimate.supportWeightG.toFixed(2)),
        totalWeightG: Number(estimate.weightG.toFixed(2)),
        printTimeSec: estimate.printTimeSec,
        overhangAreaCm2: Number(estimate.overhangAreaCm2.toFixed(2)),
      },
      quote: isCustomer
        ? { total: quote.total, unitPrice: quote.unitPrice }
        : quote,
      savedBasket: savedQuotes,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${modelName.replace(/\.[^.]+$/, "")}-quote.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const basketTotal = savedQuotes
    .filter((q) => q.currencyCode === currency.code)
    .reduce((acc, q) => acc + q.total, 0);

  return (
    <div className="breakdown-wrap">
      {autoOrient && (
        <div className="auto-orient-banner">
          <div className="auto-orient-copy">
            <b>{t.autoOrientTag}</b>
            <span>
              {lang === "fa"
                ? autoOrient.fixesBedFit
                  ? `چرخش به زاویه (${autoOrient.rotation.x * 90}°, ${autoOrient.rotation.y * 90}°, ${autoOrient.rotation.z * 90}°) مدل را در صفحه چاپ جا می‌دهد و هزینه را به ${formatMoney(autoOrient.newTotal, currency)} می‌رساند.`
                  : `چرخش به زاویه (${autoOrient.rotation.x * 90}°, ${autoOrient.rotation.y * 90}°, ${autoOrient.rotation.z * 90}°) وزن ساپورت را ${autoOrient.weightSavedG.toFixed(1)} گرم کاهش داده و ${formatMoney(autoOrient.savings, currency)} (${autoOrient.savingsPct.toFixed(0)}%) صرفه‌جویی می‌کند.`
                : autoOrient.fixesBedFit
                ? `Rotating to (${autoOrient.rotation.x * 90}°, ${autoOrient.rotation.y * 90}°, ${autoOrient.rotation.z * 90}°) fits the build bed and adjusts quote to ${formatMoney(autoOrient.newTotal, currency)}.`
                : `Rotating to (${autoOrient.rotation.x * 90}°, ${autoOrient.rotation.y * 90}°, ${autoOrient.rotation.z * 90}°) trims ${autoOrient.weightSavedG.toFixed(1)}g of supports and saves ${formatMoney(autoOrient.savings, currency)} (${autoOrient.savingsPct.toFixed(0)}%).`}
            </span>
          </div>
          <button
            type="button"
            className="auto-orient-btn"
            onClick={() => onApplyAutoOrient(autoOrient.rotation)}
          >
            {t.autoOrientApply}
          </button>
        </div>
      )}

      {(flags.exceedsBed ||
        flags.tinyScale ||
        flags.nonManifold ||
        flags.unsupportedOverhang) && (
        <div className="warnings-bar">
          {flags.exceedsBed && (
            <div className="warning-pill">
              <b>{t.printabilityNotice}</b>
              <span>
                {lang === "fa"
                  ? `ابعاد قطعه از فضای چاپ ${activePrinter.buildVolumeMm.x} × ${activePrinter.buildVolumeMm.y} × ${activePrinter.buildVolumeMm.z} میلی‌متر (${PRINTER_I18N.fa[activePrinterId].name}) بزرگ‌تر است.`
                  : `Exceeds ${activePrinter.buildVolumeMm.x} × ${activePrinter.buildVolumeMm.y} × ${activePrinter.buildVolumeMm.z} mm build volume (${PRINTER_I18N.en[activePrinterId].name}) — reduce scale or rotate part.`}
              </span>
              <button type="button" className="warn-action-btn" onClick={onScaleToFit}>
                {t.scaleToFitBtn}
              </button>
            </div>
          )}
          {flags.tinyScale && (
            <div className="warning-pill">
              <b>{t.printabilityNotice}</b>
              <span>
                {lang === "fa"
                  ? "ابعاد مدل کمتر از ۴ میلی‌متر است؛ اگر خروجی به سانتی‌متر، اینچ یا متر بوده واحد را تبدیل کنید:"
                  : "Model is under 4 mm — convert CAD export units if needed:"}
              </span>
              <div className="warn-actions">
                <button
                  type="button"
                  className="warn-action-btn"
                  onClick={() => onApplyUnitMultiplier(10)}
                >
                  {t.unitCmBtn}
                </button>
                <button
                  type="button"
                  className="warn-action-btn"
                  onClick={() => onApplyUnitMultiplier(25.4)}
                >
                  {t.unitInBtn}
                </button>
                <button
                  type="button"
                  className="warn-action-btn"
                  onClick={() => onApplyUnitMultiplier(1000)}
                >
                  {t.unitMBtn}
                </button>
              </div>
            </div>
          )}
          {flags.nonManifold && (
            <div className="warning-pill">
              <b>{t.printabilityNotice}</b>
              <span>
                {lang === "fa"
                  ? "مش غیربسته (Non-manifold) شناسایی شد — حجم از پوسته محیطی تخمین زده شد."
                  : "Open or non-manifold mesh detected — volume estimated from bounding shell."}
              </span>
            </div>
          )}
          {flags.unsupportedOverhang && (
            <div className="warning-pill">
              <b>{t.printabilityNotice}</b>
              <span>
                {lang === "fa"
                  ? `${estimate.overhangAreaCm2.toFixed(1)} سانتی‌متر مربع اورهنگ تندتر از ${printConfig.supportAngle}° با ساپورت خاموش — فعال‌سازی ساپورت یا چرخش قطعه پیشنهاد می‌شود.`
                  : `${estimate.overhangAreaCm2.toFixed(1)} cm² overhangs exceed ${printConfig.supportAngle}° with supports disabled — consider enabling supports or rotating.`}
              </span>
            </div>
          )}
        </div>
      )}

      <div className="breakdown-snippet-shell">
        <div className="snippet-toolbar">
          <div className="snippet-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "quality"}
              className={activeTab === "quality" ? "active" : ""}
              onClick={() => setActiveTab("quality")}
            >
              {t.tabQualityBasket}
              {savedQuotes.length > 0 ? ` (${savedQuotes.length})` : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "receipt"}
              className={activeTab === "receipt" ? "active" : ""}
              onClick={() => setActiveTab("receipt")}
            >
              {t.tabReceipt}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "nesting"}
              className={activeTab === "nesting" ? "active" : ""}
              onClick={() => setActiveTab("nesting")}
            >
              {t.tabNesting}
              <span dir="ltr"> · {nesting.platesNeeded}P</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "dfm"}
              className={activeTab === "dfm" ? "active" : ""}
              onClick={() => setActiveTab("dfm")}
            >
              {t.tabDfm}
              {effectiveDfm && (
                <span
                  dir="ltr"
                  className={`dfm-mini-score ${
                    effectiveDfm.score >= 85 ? "ok" : effectiveDfm.score >= 60 ? "warn" : "bad"
                  }`}
                >
                  {effectiveDfm.score}
                </span>
              )}
            </button>
          </div>

          <div className="quote-actions">
            {onCheckout && (
              <button type="button" className="ghost-btn accent" onClick={onCheckout}>
                {t.checkoutBtn}
              </button>
            )}
            <button type="button" className="ghost-btn accent" onClick={onOpenPdfQuote}>
              {t.openPdfQuote}
            </button>
            <button type="button" className="ghost-btn" onClick={onShareLink}>
              {shareStatus || t.copyShareLink}
            </button>
            <button type="button" className="ghost-btn" onClick={onAddSavedQuote}>
              {t.addQuoteBtn}
            </button>
          </div>
        </div>

        {activeTab === "receipt" && (
        <div className="breakdown-card">
          <div className="card-head">
            <div>
              <small>{t.breakdownEyebrow}</small>
              <h3>{isCustomer ? t.breakdownCustomerTitle : t.breakdownTitle}</h3>
            </div>
            <div className="quote-actions">
              <button type="button" className="ghost-btn" onClick={copySummary}>
                {copied ? t.copied : t.copyQuote}
              </button>
              <button type="button" className="ghost-btn" onClick={downloadJson}>
                {t.exportJson}
              </button>
            </div>
          </div>

          {isSla && <p className="card-sub">{t.resinHollowNote}</p>}

          <div className="stacked-bar" aria-label="Cost distribution">
            {segments.map((seg) => (
              <div
                key={seg.key}
                style={{
                  width: `${Math.max(seg.pct, 1.5)}%`,
                  backgroundColor: seg.color,
                }}
                title={`${seg.label}: ${formatMoney(seg.value, currency)} (${seg.pct.toFixed(1)}%)`}
              />
            ))}
          </div>

          <div className="legend-row">
            {segments.map((seg) => (
              <span key={seg.key}>
                <i style={{ backgroundColor: seg.color }} />
                {seg.label} <b dir="ltr">{seg.pct.toFixed(1)}%</b>
              </span>
            ))}
          </div>

          <div className="receipt-rows">
            {isCustomer ? (
              <>
                <div>
                  <span>
                    {t.segMaterial} (<span dir="ltr">{estimate.weightG.toFixed(1)} g × {costConfig.quantity}</span>)
                  </span>
                  <b dir="ltr">{formatMoney(quote.materialCost * markupFactor, currency)}</b>
                </div>
                <div>
                  <span>
                    {t.segManufacturing} (<span dir="ltr">{formatDuration(estimate.printTimeSec, lang)} × {costConfig.quantity}</span>)
                  </span>
                  <b dir="ltr">{formatMoney(quote.machineCost * markupFactor, currency)}</b>
                </div>
                {quote.batchDiscount > 0 && (
                  <div className="discount-row">
                    <span>
                      {t.batchDiscountLabel} (<span dir="ltr">-{quote.batchDiscountPct}%</span>)
                    </span>
                    <b dir="ltr">-{formatMoney(quote.batchDiscount * markupFactor, currency)}</b>
                  </div>
                )}
                <div>
                  <span>{t.rowLabor}</span>
                  <b dir="ltr">{formatMoney(quote.laborCost * markupFactor, currency)}</b>
                </div>
                {quote.minOrderApplied && (
                  <div className="floor-row">
                    <span>{t.minOrderFloorLabel}</span>
                    <b dir="ltr">{formatMoney(quote.minOrderFee, currency)}</b>
                  </div>
                )}
                {quote.deliveryCost > 0 && (
                  <div>
                    <span>{t.rowDelivery}</span>
                    <b dir="ltr">{formatMoney(quote.deliveryCost, currency)}</b>
                  </div>
                )}
                {quote.taxAmount > 0 && (
                  <div>
                    <span>
                      {t.taxVatLabel} (<span dir="ltr">{quote.taxRatePct}%</span>)
                    </span>
                    <b dir="ltr">{formatMoney(quote.taxAmount, currency)}</b>
                  </div>
                )}
              </>
            ) : (
              <>
                <div>
                  <span>
                    {t.rowFilament} (<span dir="ltr">{estimate.weightG.toFixed(1)} g × {costConfig.quantity} @ {formatMoney(costConfig.filamentPerKg, currency)}/kg</span>)
                  </span>
                  <b dir="ltr">{formatMoney(quote.materialCost, currency)}</b>
                </div>
                <div>
                  <span>
                    {t.rowMachine} (<span dir="ltr">{formatDuration(estimate.printTimeSec, lang)} × {costConfig.quantity} @ {formatMoney(costConfig.machinePerHour, currency)}/hr</span>)
                  </span>
                  <b dir="ltr">{formatMoney(quote.machineCost, currency)}</b>
                </div>
                {quote.batchDiscount > 0 && (
                  <div className="discount-row">
                    <span>
                      {t.batchDiscountLabel} (<span dir="ltr">-{quote.batchDiscountPct}%</span>)
                    </span>
                    <b dir="ltr">-{formatMoney(quote.batchDiscount, currency)}</b>
                  </div>
                )}
                {quote.riskAllowance > 0 && (
                  <div>
                    <span>
                      {t.riskAllowanceLabel} (<span dir="ltr">{quote.failureRiskPct}%</span>)
                    </span>
                    <b dir="ltr">{formatMoney(quote.riskAllowance, currency)}</b>
                  </div>
                )}
                <div>
                  <span>{t.rowLabor}</span>
                  <b dir="ltr">{formatMoney(quote.laborCost, currency)}</b>
                </div>
                <div className="subtotal-row">
                  <span>{t.rowBase}</span>
                  <b dir="ltr">{formatMoney(quote.baseCost, currency)}</b>
                </div>
                <div>
                  <span>
                    {t.rowMarkup} (<span dir="ltr">{costConfig.markup}%</span>)
                  </span>
                  <b dir="ltr">{formatMoney(quote.markupAmount, currency)}</b>
                </div>
                {quote.minOrderApplied && (
                  <div className="floor-row">
                    <span>{t.minOrderFloorLabel}</span>
                    <b dir="ltr">{formatMoney(quote.minOrderFee, currency)}</b>
                  </div>
                )}
                {quote.deliveryCost > 0 && (
                  <div>
                    <span>{t.rowDelivery}</span>
                    <b dir="ltr">{formatMoney(quote.deliveryCost, currency)}</b>
                  </div>
                )}
                {quote.taxAmount > 0 && (
                  <div>
                    <span>
                      {t.taxVatLabel} (<span dir="ltr">{quote.taxRatePct}%</span>)
                    </span>
                    <b dir="ltr">{formatMoney(quote.taxAmount, currency)}</b>
                  </div>
                )}
              </>
            )}
            <div className="total-row">
              <span>
                {t.rowTotal} (
                {costConfig.quantity > 1
                  ? `${formatMoney(quote.unitPrice, currency)} ${t.perUnitShort} × ${costConfig.quantity}`
                  : t.singleUnit}
                )
              </span>
              <strong dir="ltr">{formatMoney(quote.total, currency)}</strong>
            </div>
          </div>
        </div>
        )}

        {activeTab === "quality" && (
        <div className="breakdown-card">
          <div className="card-head">
            <div>
              <small>{t.sensitivityEyebrow}</small>
              <h3>{t.sensitivityTitle}</h3>
            </div>
          </div>
          <p className="card-sub">
            <b>{modelName}</b> — {t.sensitivitySub}
          </p>

          <div className="tier-cards">
            {tierEstimates.map(({ tier, est }) => {
              const active =
                Math.abs(printConfig.layerHeight - tier.layerHeight) < 0.005 &&
                (isSla ||
                  (printConfig.infill === tier.infill &&
                    printConfig.walls === tier.walls));
              return (
                <button
                  type="button"
                  key={tier.id}
                  className={`tier-card ${active ? "active" : ""}`}
                  onClick={() =>
                    onApplyQualityPreset(tier.layerHeight, tier.infill, tier.walls)
                  }
                >
                  <div className="tier-top">
                    <b>{tier.label}</b>
                    <span dir="ltr">
                      {isSla
                        ? `${tier.layerHeight.toFixed(3)} mm · UV`
                        : `${tier.layerHeight.toFixed(2)} mm · ${tier.infill}% · ${tier.walls}w`}
                    </span>
                  </div>
                  <div className="tier-metrics">
                    <span>{formatDuration(est.printTimeSec, lang)}</span>
                    <span dir="ltr">{est.weightG.toFixed(1)} g</span>
                    <span dir="ltr">{est.layers} L</span>
                  </div>
                  <div className="tier-price">
                    <strong dir="ltr">{formatMoney(est.quote.total, currency)}</strong>
                    <small>{active ? t.activeBadge : t.applyBadge}</small>
                  </div>
                </button>
              );
            })}
          </div>

          {savedQuotes.length > 0 && (
            <div className="saved-basket">
              <div className="basket-head">
                <span>
                  {t.savedBasketTitle} ({savedQuotes.length})
                </span>
                <button type="button" onClick={onClearSavedQuotes}>
                  {t.clearBasket}
                </button>
              </div>
              <div className="basket-list">
                {savedQuotes.map((item) => (
                  <div key={item.id} className="basket-item">
                    <div>
                      <b>
                        {item.modelName} <span dir="ltr">×{item.quantity}</span>
                      </b>
                      <small dir="ltr">
                        {item.material} · {item.layerHeight.toFixed(2)}mm ·{" "}
                        {item.weightG.toFixed(1)}g ·{" "}
                        {formatDuration(item.printTimeSec, lang)}
                      </small>
                    </div>
                    <div className="basket-right">
                      <span dir="ltr">
                        {item.currencyCode === currency.code
                          ? formatMoney(item.total, currency)
                          : `${item.total.toLocaleString()} ${item.currencyCode}`}
                      </span>
                      <button
                        type="button"
                        onClick={() => onRemoveSavedQuote(item.id)}
                        aria-label="Remove item"
                      >
                        ×
                      </button>
                    </div>
                  </div>
                ))}
              </div>
              {basketTotal > 0 && (
                <div className="basket-total">
                  <span>
                    {t.basketTotal} ({currency.code})
                  </span>
                  <strong dir="ltr">{formatMoney(basketTotal, currency)}</strong>
                </div>
              )}
            </div>
          )}
        </div>
        )}

        {activeTab === "nesting" && (
        <div className="breakdown-card">
          <div className="card-head">
            <div>
              <small>{PRINTER_I18N[lang][activePrinterId].name}</small>
              <h3>{t.nestingTitle}</h3>
            </div>
          </div>
          <p className="card-sub">{t.nestingSub}</p>

          <div className="nesting-kpis">
            <div>
              <span>{t.nestingPlatesLabel}</span>
              <strong dir="ltr">{nesting.platesNeeded}</strong>
            </div>
            <div>
              <span>{t.nestingUtilLabel}</span>
              <strong dir="ltr">{nesting.areaUtilizationPct.toFixed(1)}%</strong>
            </div>
            <div>
              <span>{t.nestingSavingsLabel}</span>
              <strong dir="ltr">-{nesting.sharedSetupSavingsPct.toFixed(1)}%</strong>
            </div>
          </div>

          {nesting.totalParts <= 1 && (
            <p className="card-sub">{t.nestingEmptyNote}</p>
          )}

          <div className="nesting-svg-wrap" dir="ltr">
            <svg
              viewBox={`0 0 ${nesting.plateWidthMm} ${nesting.plateDepthMm}`}
              className="nesting-svg"
              role="img"
              aria-label="Build plate 2D layout"
            >
              <rect
                x={0}
                y={0}
                width={nesting.plateWidthMm}
                height={nesting.plateDepthMm}
                fill="#0b0c12"
                stroke="#2f3242"
                strokeWidth={1.5}
              />
              {nesting.placements
                .filter((p) => p.plateIndex === 0)
                .map((p, idx) => (
                  <g key={`${p.itemId}-${p.copyIndex}-${idx}`}>
                    <rect
                      x={p.x}
                      y={p.y}
                      width={p.w}
                      height={p.d}
                      fill="rgba(170, 160, 255, 0.24)"
                      stroke="#6ce5c1"
                      strokeWidth={1.2}
                    />
                    <text
                      x={p.x + p.w / 2}
                      y={p.y + p.d / 2}
                      fill="#f3f1f8"
                      fontSize={Math.max(5, Math.min(11, Math.min(p.w, p.d) * 0.22))}
                      textAnchor="middle"
                      dominantBaseline="middle"
                    >
                      #{p.copyIndex + 1}
                      {p.rotated ? " ↻" : ""}
                    </text>
                  </g>
                ))}
            </svg>
            <small>
              Plate #1 · {nesting.plateWidthMm} × {nesting.plateDepthMm} mm (
              {nesting.placements.filter((p) => p.plateIndex === 0).length}/
              {nesting.totalParts} parts)
            </small>
          </div>
        </div>
        )}

        {activeTab === "dfm" && effectiveDfm && (
        <div className="breakdown-card">
          <div className="card-head">
            <div>
              <small>{t.tabDfm}</small>
              <h3>
                {t.dfmScoreLabel}:{" "}
                <span
                  dir="ltr"
                  className={
                    effectiveDfm.score >= 85
                      ? "dfm-score-ok"
                      : effectiveDfm.score >= 60
                      ? "dfm-score-warn"
                      : "dfm-score-bad"
                  }
                >
                  {effectiveDfm.score} / 100
                </span>
              </h3>
            </div>
            {onToggleDfmHeatmap && (
              <button
                type="button"
                className={`ghost-btn ${showDfmHeatmap ? "accent" : ""}`}
                onClick={onToggleDfmHeatmap}
              >
                {t.btnDfmHeatmap}
              </button>
            )}
          </div>

          <div className="nesting-kpis">
            <div>
              <span>{t.dfmMinWallLabel}</span>
              <strong dir="ltr">
                ~{effectiveDfm.minEstimatedWallMm.toFixed(2)} mm
              </strong>
            </div>
            <div>
              <span>Min Rec ({activePrinterId})</span>
              <strong dir="ltr">
                {effectiveDfm.minRecommendedWallMm.toFixed(2)} mm
              </strong>
            </div>
            <div>
              <span>Thin Surfaces</span>
              <strong dir="ltr">{effectiveDfm.thinWallPct.toFixed(1)}%</strong>
            </div>
          </div>

          {effectiveDfm.issues.length === 0 ? (
            <div className="dfm-pass-pill">{t.dfmPassBadge}</div>
          ) : (
            <ul className="dfm-issues-list">
              {effectiveDfm.issues.map((iss, idx) => (
                <li key={`${iss.code}-${idx}`} className={`dfm-${iss.severity}`}>
                  {lang === "fa" ? iss.detailFa : iss.detailEn}
                </li>
              ))}
            </ul>
          )}
        </div>
        )}
      </div>
    </div>
  );
}
