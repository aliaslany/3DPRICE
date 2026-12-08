import { useMemo, useState } from "react";
import {
  CURRENCIES,
  CurrencyCode,
  CurrencyPreset,
  formatDuration,
  formatMoney,
  PRINTER_PROFILES,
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
import { Lang, SAMPLE_I18N, UI_COPY } from "../i18n/translations";

type Props = {
  lang: Lang;
  sampleAnalyses: Record<string, GeometryAnalysis>;
  activeSampleId: string | null;
  printConfig: PrintConfig;
  costConfig: CostConfig;
  activeCurrency: CurrencyPreset;
  shopTierId: ShopTierId;
  onSelectSample: (sample: SampleObjectMeta) => void;
  onSelectCurrency: (code: CurrencyCode) => void;
};

const COMPARE_CURRENCIES: CurrencyCode[] = ["IRR", "USD", "EUR", "GBP"];

export default function SampleCatalogSection({
  lang,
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
  const [expandedMatrix, setExpandedMatrix] = useState<boolean>(false);
  const tier = SHOP_TIERS[shopTierId];
  const t = UI_COPY[lang];
  const sampleNames = SAMPLE_I18N[lang];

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

      const printerProfile =
        PRINTER_PROFILES[printConfig.printerId || "generic_fdm_220"];
      const multiCurrency = COMPARE_CURRENCIES.map((code) => {
        const preset = CURRENCIES[code];
        const est = estimatePrintFromGeometry(analysis, printConfig, {
          filamentPerKg: preset.filamentPerKg[printConfig.material],
          machinePerHour: preset.machinePerHour * tier.machineMultiplier,
          printerMachineMultiplier: printerProfile.machineMultiplier,
          labor: preset.labor * tier.laborMultiplier,
          delivery: preset.delivery,
          deliveryEnabled: costConfig.deliveryEnabled,
          markup: costConfig.markup,
          quantity: matrixQty,
          minOrderFee: preset.minOrderFee,
          failureRiskPct: costConfig.failureRiskPct,
          taxRatePct: costConfig.taxRatePct,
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
          <div className="eyebrow">{t.catalogEyebrow}</div>
          <h2>
            {t.catalogTitleTop}
            <br />
            <em>{t.catalogTitleAccent}</em>
          </h2>
        </div>
        <div className="catalog-head-right">
          <p>
            {t.catalogSub} (
            <span dir="ltr">
              {printConfig.printerId || "generic_fdm_220"} · {printConfig.material},{" "}
              {printConfig.layerHeight.toFixed(printConfig.printerId === "sla_resin" ? 3 : 2)}mm,{" "}
              {printConfig.printerId === "sla_resin"
                ? `supports ${printConfig.supports ? "ON" : "OFF"}`
                : `${printConfig.infill}% infill, ${printConfig.walls}w, supports ${
                    printConfig.supports ? "ON" : "OFF"
                  }`}
            </span>
            ).
          </p>
          <div className="matrix-qty">
            <span>{t.batchQty}</span>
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

      <div className="matrix-compact-strip">
        {rows.map(({ sample, activeEstimate }) => {
          const isSelected = activeSampleId === sample.id;
          const sMeta = sampleNames[sample.id];
          return (
            <button
              type="button"
              key={sample.id}
              className={`compact-sample-pill ${isSelected ? "active" : ""}`}
              onClick={() => onSelectSample(sample)}
            >
              <strong>{sMeta?.name || sample.name}</strong>
              <span dir="ltr">
                {activeEstimate
                  ? formatMoney(activeEstimate.quote.total, activeCurrency)
                  : "—"}
              </span>
            </button>
          );
        })}
        <button
          type="button"
          className="snippet-toggle-btn"
          onClick={() => setExpandedMatrix((v) => !v)}
        >
          {expandedMatrix ? t.matrixCollapseBtn : t.matrixExpandBtn}
        </button>
      </div>

      {expandedMatrix && (
      <div className="matrix-table-wrap">
        <table className="matrix-table">
          <thead>
            <tr>
              <th>{t.colObject}</th>
              <th>{t.colDims}</th>
              <th>{t.colVolWeight}</th>
              <th>{t.colTime}</th>
              <th className="num">
                {t.colActiveCurr} ({activeCurrency.code})
              </th>
              {COMPARE_CURRENCIES.map((code) => (
                <th key={code} className="num">
                  <button
                    type="button"
                    className={`th-curr ${activeCurrency.code === code ? "active" : ""}`}
                    onClick={() => onSelectCurrency(code)}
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
              const sMeta = sampleNames[sample.id];
              return (
                <tr key={sample.id} className={isSelected ? "selected-row" : ""}>
                  <td>
                    <div className="obj-cell">
                      <strong>{sMeta?.name || sample.name}</strong>
                      <small>{sMeta?.category || sample.category}</small>
                      <span className="obj-insight">
                        {sMeta?.insight || sample.pricingInsight}
                      </span>
                    </div>
                  </td>
                  <td className="mono-cell" dir="ltr">
                    {analysis
                      ? `${analysis.dims.x.toFixed(0)} × ${analysis.dims.y.toFixed(0)} × ${analysis.dims.z.toFixed(0)}`
                      : "—"}
                  </td>
                  <td className="mono-cell">
                    {activeEstimate ? (
                      <>
                        <span dir="ltr">{analysis?.volumeCm3.toFixed(1)} cm³</span>
                        <small dir="ltr">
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
                        {formatDuration(activeEstimate.printTimeSec, lang)}
                        <small dir="ltr">{activeEstimate.layers} layers</small>
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="num active-price-cell">
                    {activeEstimate ? (
                      <>
                        <strong dir="ltr">
                          {formatMoney(activeEstimate.quote.total, activeCurrency)}
                        </strong>
                        {matrixQty > 1 && (
                          <small dir="ltr">
                            {formatMoney(activeEstimate.quote.unitPrice, activeCurrency)}{" "}
                            {t.perUnitShort}
                          </small>
                        )}
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  {multiCurrency.map((mc) => (
                    <td key={mc.code} className="num mono-cell">
                      <span dir="ltr">{formatMoney(mc.total, mc.preset)}</span>
                      {matrixQty > 1 && (
                        <small dir="ltr">
                          {formatMoney(mc.unit, mc.preset)} {t.perUnitShort}
                        </small>
                      )}
                    </td>
                  ))}
                  <td className="action-cell">
                    <button
                      type="button"
                      className={isSelected ? "loaded-btn" : "load-btn"}
                      onClick={() => onSelectSample(sample)}
                    >
                      {isSelected ? t.btnLoaded : t.btnSimulate}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      )}
    </section>
  );
}
