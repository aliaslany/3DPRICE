import { useMemo, useState } from "react";
import {
  CurrencyPreset,
  formatDuration,
  formatMoney,
} from "../data/catalog";
import {
  CostConfig,
  estimatePrintFromGeometry,
  GeometryAnalysis,
  PrintConfig,
  SimulationEstimate,
} from "../engine/meshAnalyzer";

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
  currencyCode: string;
  unitPrice: number;
  total: number;
};

type Props = {
  modelName: string;
  analysis: GeometryAnalysis | null;
  estimate: SimulationEstimate | null;
  printConfig: PrintConfig;
  costConfig: CostConfig;
  currency: CurrencyPreset;
  savedQuotes: SavedQuoteItem[];
  onApplyQualityPreset: (layerHeight: number, infill: number, walls: number) => void;
  onAddSavedQuote: () => void;
  onRemoveSavedQuote: (id: string) => void;
  onClearSavedQuotes: () => void;
};

const QUALITY_TIERS = [
  { id: "draft", label: "Draft Prototype", layerHeight: 0.28, infill: 15, walls: 2 },
  { id: "standard", label: "Standard Production", layerHeight: 0.2, infill: 20, walls: 3 },
  { id: "fine", label: "Fine Surface Detail", layerHeight: 0.12, infill: 30, walls: 4 },
];

export default function QuoteBreakdown({
  modelName,
  analysis,
  estimate,
  printConfig,
  costConfig,
  currency,
  savedQuotes,
  onApplyQualityPreset,
  onAddSavedQuote,
  onRemoveSavedQuote,
  onClearSavedQuotes,
}: Props) {
  const [copied, setCopied] = useState(false);

  const tierEstimates = useMemo(() => {
    if (!analysis || analysis.triangles === 0) return [];
    return QUALITY_TIERS.map((tier) => {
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
  }, [analysis, printConfig, costConfig]);

  if (!estimate) return null;

  const { quote } = estimate;
  const totalSafe = Math.max(quote.total, 1e-9);
  const segments = [
    {
      key: "material",
      label: "Material",
      value: quote.materialCost,
      pct: (quote.materialCost / totalSafe) * 100,
      color: "#aaa0ff",
    },
    {
      key: "machine",
      label: "Machine Time",
      value: quote.machineCost,
      pct: (quote.machineCost / totalSafe) * 100,
      color: "#6ce5c1",
    },
    {
      key: "labor",
      label: "Setup & Labor",
      value: quote.laborCost,
      pct: (quote.laborCost / totalSafe) * 100,
      color: "#f2b866",
    },
    ...(quote.deliveryCost > 0
      ? [
          {
            key: "delivery",
            label: "Delivery",
            value: quote.deliveryCost,
            pct: (quote.deliveryCost / totalSafe) * 100,
            color: "#69b3ff",
          },
        ]
      : []),
    {
      key: "markup",
      label: `Margin (${costConfig.markup}%)`,
      value: quote.markupAmount,
      pct: (quote.markupAmount / totalSafe) * 100,
      color: "#d77cf7",
    },
  ];

  const copySummary = async () => {
    const lines = [
      `3DPRICE / PrintCost Quote Summary`,
      `Model: ${modelName}`,
      `Dimensions: ${estimate.dims.x.toFixed(1)} × ${estimate.dims.y.toFixed(1)} × ${estimate.dims.z.toFixed(1)} mm (${estimate.volumeCm3.toFixed(2)} cm³)`,
      `Settings: ${printConfig.material} · ${printConfig.layerHeight.toFixed(2)}mm layer · ${printConfig.infill}% infill · ${printConfig.walls} walls · Supports ${printConfig.supports ? `ON (${printConfig.supportAngle}°)` : "OFF"}`,
      `Print Estimate: ${formatDuration(estimate.printTimeSec)} · ${estimate.weightG.toFixed(1)} g (${estimate.modelWeightG.toFixed(1)}g model + ${estimate.supportWeightG.toFixed(1)}g support) · ${estimate.layers} layers`,
      `Quantity: ×${costConfig.quantity}`,
      `Breakdown (${currency.code}):`,
      `  - Material: ${formatMoney(quote.materialCost, currency)}`,
      `  - Machine Time: ${formatMoney(quote.machineCost, currency)}`,
      `  - Setup & Labor: ${formatMoney(quote.laborCost, currency)}`,
      ...(quote.deliveryCost > 0
        ? [`  - Delivery: ${formatMoney(quote.deliveryCost, currency)}`]
        : []),
      `  - Profit Markup (${costConfig.markup}%): ${formatMoney(quote.markupAmount, currency)}`,
      `Unit Price: ${formatMoney(quote.unitPrice, currency)}`,
      `Total Quote: ${formatMoney(quote.total, currency)}`,
    ];
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const downloadJson = () => {
    const payload = {
      generatedAt: new Date().toISOString(),
      model: modelName,
      currency: currency.code,
      printConfig,
      costConfig,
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
      quote,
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
      {estimate.warnings.length > 0 && (
        <div className="warnings-bar">
          {estimate.warnings.map((w, idx) => (
            <div key={idx} className="warning-pill">
              <b>PRINTABILITY NOTICE</b>
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}

      <div className="breakdown-grid">
        <div className="breakdown-card">
          <div className="card-head">
            <div>
              <small>TRANSPARENT COST BREAKDOWN</small>
              <h3>Every number explained</h3>
            </div>
            <div className="quote-actions">
              <button type="button" className="ghost-btn" onClick={onAddSavedQuote}>
                + Add to Quote List
              </button>
              <button type="button" className="ghost-btn" onClick={copySummary}>
                {copied ? "Copied ✓" : "Copy Quote"}
              </button>
              <button type="button" className="ghost-btn" onClick={downloadJson}>
                Export JSON
              </button>
            </div>
          </div>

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
                {seg.label} <b>{seg.pct.toFixed(1)}%</b>
              </span>
            ))}
          </div>

          <div className="receipt-rows">
            <div>
              <span>
                Filament ({estimate.weightG.toFixed(1)} g × {costConfig.quantity} @{" "}
                {formatMoney(costConfig.filamentPerKg, currency)}/kg)
              </span>
              <b>{formatMoney(quote.materialCost, currency)}</b>
            </div>
            <div>
              <span>
                Machine Time ({formatDuration(estimate.printTimeSec)} × {costConfig.quantity} @{" "}
                {formatMoney(costConfig.machinePerHour, currency)}/hr)
              </span>
              <b>{formatMoney(quote.machineCost, currency)}</b>
            </div>
            <div>
              <span>Setup, slicing &amp; post-processing labor (per order)</span>
              <b>{formatMoney(quote.laborCost, currency)}</b>
            </div>
            {quote.deliveryCost > 0 && (
              <div>
                <span>Courier / packaging delivery</span>
                <b>{formatMoney(quote.deliveryCost, currency)}</b>
              </div>
            )}
            <div className="subtotal-row">
              <span>Base production cost</span>
              <b>{formatMoney(quote.baseCost, currency)}</b>
            </div>
            <div>
              <span>Profit margin ({costConfig.markup}%)</span>
              <b>{formatMoney(quote.markupAmount, currency)}</b>
            </div>
            <div className="total-row">
              <span>
                Customer Quote ({costConfig.quantity > 1 ? `${formatMoney(quote.unitPrice, currency)} / unit × ${costConfig.quantity}` : "Single unit"})
              </span>
              <strong>{formatMoney(quote.total, currency)}</strong>
            </div>
          </div>
        </div>

        <div className="breakdown-card">
          <div className="card-head">
            <div>
              <small>QUALITY SENSITIVITY</small>
              <h3>How print settings move the price</h3>
            </div>
          </div>
          <p className="card-sub">
            Live recalculation on <b>{modelName}</b> across standard layer profiles. Click any tier to apply.
          </p>

          <div className="tier-cards">
            {tierEstimates.map(({ tier, est }) => {
              const active =
                Math.abs(printConfig.layerHeight - tier.layerHeight) < 0.005 &&
                printConfig.infill === tier.infill &&
                printConfig.walls === tier.walls;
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
                    <span>
                      {tier.layerHeight.toFixed(2)} mm · {tier.infill}% · {tier.walls}w
                    </span>
                  </div>
                  <div className="tier-metrics">
                    <span>{formatDuration(est.printTimeSec)}</span>
                    <span>{est.weightG.toFixed(1)} g</span>
                    <span>{est.layers} layers</span>
                  </div>
                  <div className="tier-price">
                    <strong>{formatMoney(est.quote.total, currency)}</strong>
                    <small>{active ? "ACTIVE" : "APPLY →"}</small>
                  </div>
                </button>
              );
            })}
          </div>

          {savedQuotes.length > 0 && (
            <div className="saved-basket">
              <div className="basket-head">
                <span>SAVED QUOTE ITEMS ({savedQuotes.length})</span>
                <button type="button" onClick={onClearSavedQuotes}>
                  Clear
                </button>
              </div>
              <div className="basket-list">
                {savedQuotes.map((item) => (
                  <div key={item.id} className="basket-item">
                    <div>
                      <b>
                        {item.modelName} ×{item.quantity}
                      </b>
                      <small>
                        {item.material} · {item.layerHeight.toFixed(2)}mm ·{" "}
                        {item.weightG.toFixed(1)}g · {formatDuration(item.printTimeSec)}
                      </small>
                    </div>
                    <div className="basket-right">
                      <span>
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
                  <span>{currency.code} Quote Basket Total</span>
                  <strong>{formatMoney(basketTotal, currency)}</strong>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
