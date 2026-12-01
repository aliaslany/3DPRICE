import { useMemo, useState } from "react";
import {
  CURRENCIES,
  CurrencyCode,
  CurrencyPreset,
  formatDuration,
  formatMoney,
  SAMPLE_OBJECTS,
  SampleObjectMeta,
  SHOP_TIERS,
  ShopTierId,
} from "../data/catalog";
import {
  CostConfig,
  estimatePrintFromGeometry,
  GeometryAnalysis,
  PrintConfig,
} from "../engine/meshAnalyzer";

type Props = {
  sampleAnalyses: Record<string, GeometryAnalysis>;
  activeSampleId: string | null;
  printConfig: PrintConfig;
  costConfig: CostConfig;
  activeCurrency: CurrencyPreset;
  shopTierId: ShopTierId;
  onSelectSample: (sample: SampleObjectMeta) => void;
  onSelectCurrency: (code: CurrencyCode) => void;
};

const COMPARE_CURRENCIES: CurrencyCode[] = ["USD", "EUR", "GBP", "IRR"];

export default function SampleCatalogSection({
  sampleAnalyses,
  activeSampleId,
  printConfig,
  costConfig,
  activeCurrency,
  shopTierId,
  onSelectSample,
  onSelectCurrency,
}: Props) {
  const [matrixQty, setMatrixQty] = useState<number>(1);
  const tier = SHOP_TIERS[shopTierId];

  const rows = useMemo(() => {
    return SAMPLE_OBJECTS.map((sample) => {
      const analysis = sampleAnalyses[sample.id];
      if (!analysis) {
        return { sample, analysis: null, activeEstimate: null, multiCurrency: [] };
      }

      const activeEstimate = estimatePrintFromGeometry(analysis, printConfig, {
        ...costConfig,
        quantity: matrixQty,
      });

      const multiCurrency = COMPARE_CURRENCIES.map((code) => {
        const preset = CURRENCIES[code];
        const est = estimatePrintFromGeometry(analysis, printConfig, {
          filamentPerKg: preset.filamentPerKg[printConfig.material],
          machinePerHour: preset.machinePerHour * tier.machineMultiplier,
          labor: preset.labor * tier.laborMultiplier,
          delivery: preset.delivery,
          deliveryEnabled: costConfig.deliveryEnabled,
          markup: costConfig.markup,
          quantity: matrixQty,
        });
        return { code, preset, total: est.quote.total, unit: est.quote.unitPrice };
      });

      return { sample, analysis, activeEstimate, multiCurrency };
    });
  }, [sampleAnalyses, printConfig, costConfig, matrixQty, tier]);

  return (
    <section className="catalog-section" id="catalog">
      <div className="section-head">
        <div>
          <div className="eyebrow">02 / LIVE SAMPLE OBJECTS &amp; MULTI-CURRENCY MATRIX</div>
          <h2>
            Real geometry across
            <br />
            <em>real currencies.</em>
          </h2>
        </div>
        <div className="catalog-head-right">
          <p>
            Every row below is computed live from actual triangle meshes using your active print
            settings ({printConfig.material}, {printConfig.layerHeight.toFixed(2)}mm,{" "}
            {printConfig.infill}% infill, {printConfig.walls} walls, supports{" "}
            {printConfig.supports ? "ON" : "OFF"}).
          </p>
          <div className="matrix-qty">
            <span>BATCH QTY</span>
            {[1, 5, 10, 25].map((q) => (
              <button
                type="button"
                key={q}
                className={matrixQty === q ? "active" : ""}
                onClick={() => setMatrixQty(q)}
              >
                ×{q}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="matrix-table-wrap">
        <table className="matrix-table">
          <thead>
            <tr>
              <th>3D Sample Object</th>
              <th>Dimensions (mm)</th>
              <th>Volume / Weight</th>
              <th>Print Time</th>
              <th className="num">
                Active ({activeCurrency.code})
              </th>
              {COMPARE_CURRENCIES.map((code) => (
                <th key={code} className="num">
                  <button
                    type="button"
                    className={`th-curr ${activeCurrency.code === code ? "active" : ""}`}
                    onClick={() => onSelectCurrency(code)}
                    title={`Switch workspace currency to ${CURRENCIES[code].name}`}
                  >
                    {code} ({CURRENCIES[code].symbol})
                  </button>
                </th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map(({ sample, analysis, activeEstimate, multiCurrency }) => {
              const isSelected = activeSampleId === sample.id;
              return (
                <tr key={sample.id} className={isSelected ? "selected-row" : ""}>
                  <td>
                    <div className="obj-cell">
                      <strong>{sample.name}</strong>
                      <small>{sample.category}</small>
                      <span className="obj-insight">{sample.pricingInsight}</span>
                    </div>
                  </td>
                  <td className="mono-cell">
                    {analysis
                      ? `${analysis.dims.x.toFixed(0)} × ${analysis.dims.y.toFixed(0)} × ${analysis.dims.z.toFixed(0)}`
                      : "Loading…"}
                  </td>
                  <td className="mono-cell">
                    {activeEstimate ? (
                      <>
                        {analysis?.volumeCm3.toFixed(1)} cm³
                        <small>
                          {activeEstimate.weightG.toFixed(1)} g
                          {activeEstimate.supportWeightG > 0.1
                            ? ` (+${activeEstimate.supportWeightG.toFixed(1)}g sup)`
                            : ""}
                        </small>
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="mono-cell">
                    {activeEstimate ? (
                      <>
                        {formatDuration(activeEstimate.printTimeSec)}
                        <small>{activeEstimate.layers} layers</small>
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="num active-price-cell">
                    {activeEstimate ? (
                      <>
                        <strong>{formatMoney(activeEstimate.quote.total, activeCurrency)}</strong>
                        {matrixQty > 1 && (
                          <small>{formatMoney(activeEstimate.quote.unitPrice, activeCurrency)} / ea</small>
                        )}
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  {multiCurrency.map((mc) => (
                    <td key={mc.code} className="num mono-cell">
                      <span>{formatMoney(mc.total, mc.preset)}</span>
                      {matrixQty > 1 && (
                        <small>{formatMoney(mc.unit, mc.preset)} / ea</small>
                      )}
                    </td>
                  ))}
                  <td className="action-cell">
                    <button
                      type="button"
                      className={isSelected ? "loaded-btn" : "load-btn"}
                      onClick={() => onSelectSample(sample)}
                    >
                      {isSelected ? "Loaded ✓" : "Simulate →"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
