import { useState } from "react";
import {
  CURRENCIES,
  formatDuration,
  formatMoney,
} from "../data/catalog";
import { Lang, PRINTER_I18N, TIER_I18N, UI_COPY } from "../i18n/translations";
import { formatLocalizedDate } from "../utils/dateFormat";
import { publishShareableQuote, SharedQuoteDocument } from "../utils/quoteShare";

type Props = {
  lang: Lang;
  doc: SharedQuoteDocument;
  apiBase: string;
  viewMode: "customer" | "operator";
  onClose: () => void;
};

export default function QuoteSheetModal({
  lang,
  doc,
  apiBase,
  viewMode,
  onClose,
}: Props) {
  const [customerName, setCustomerName] = useState(doc.customerName || "");
  const [taxId, setTaxId] = useState(doc.taxId || "");
  const [isOfficialInvoice, setIsOfficialInvoice] = useState(Boolean(doc.isOfficialInvoice));
  const [projectNotes, setProjectNotes] = useState(doc.projectNotes || "");
  const [sharingBusy, setSharingBusy] = useState(false);
  const [shareMsg, setShareMsg] = useState<string | null>(null);
  const [activeId, setActiveId] = useState(doc.id);

  const t = UI_COPY[lang];
  const currency = CURRENCIES[doc.currency] || CURRENCIES.IRR;
  const tierMeta = TIER_I18N[lang][doc.shopTierId] || TIER_I18N[lang].standard;
  const formattedDate = formatLocalizedDate(doc.createdAt, lang);

  const handleShareLink = async () => {
    setSharingBusy(true);
    setShareMsg(null);
    try {
      const result = await publishShareableQuote(
        {
          ...doc,
          id: activeId,
          customerName: customerName.trim() || undefined,
          taxId: taxId.trim() || undefined,
          isOfficialInvoice,
          projectNotes: projectNotes.trim() || undefined,
        },
        apiBase
      );
      setActiveId(result.id);
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(result.shareUrl);
      }
      setShareMsg(
        result.persistedOnEdge
          ? `${t.shareCopiedEdge} (${result.id})`
          : t.shareCopiedLocal
      );
    } catch {
      setShareMsg(t.shareCopiedLocal);
    } finally {
      setSharingBusy(false);
    }
  };

  const hasBasket = Boolean(doc.basket && doc.basket.length > 0);
  const sameCurrencyBasket = (doc.basket || []).filter(
    (b) => b.currencyCode === doc.currency
  );
  const basketGrandTotal = sameCurrencyBasket.reduce((s, b) => s + b.total, 0);

  return (
    <div
      className="quote-modal-backdrop"
      role="dialog"
      aria-modal="true"
      dir={lang === "fa" ? "rtl" : "ltr"}
    >
      <div className="quote-modal-toolbar no-print">
        <div className="toolbar-title">
          <b>{t.pdfSheetTitle}</b>
          <span dir="ltr">{activeId}</span>
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="primary-sheet-btn"
            onClick={() => window.print()}
          >
            {t.printSavePdf}
          </button>
          <button
            type="button"
            className="secondary-sheet-btn"
            disabled={sharingBusy}
            onClick={handleShareLink}
          >
            {sharingBusy ? "..." : t.copyShareLink}
          </button>
          <button type="button" className="close-sheet-btn" onClick={onClose}>
            ✕
          </button>
        </div>
      </div>

      {shareMsg && <div className="share-toast no-print">{shareMsg}</div>}

      <div className="quote-sheet">
        <header className="sheet-header">
          <div className="sheet-brand">
            <span className="sheet-badge">PC</span>
            <div>
              <strong>PrintCost · 3DPRICE</strong>
              <small>
                {isOfficialInvoice ? t.officialInvoiceBadge : t.sheetSubtitle}
              </small>
            </div>
          </div>
          <div className="sheet-meta">
            <div>
              <span>{t.quoteRefLabel}</span>
              <b dir="ltr">{activeId}</b>
            </div>
            <div>
              <span>{t.quoteDateLabel}</span>
              <b>{formattedDate}</b>
            </div>
            <div>
              <span>{t.quoteValidityLabel}</span>
              <b>{t.quoteValidityVal}</b>
            </div>
          </div>
        </header>

        <section className="sheet-buyer-row">
          <div className="no-print sheet-inputs">
            <label>
              {t.buyerNameLabel}
              <input
                type="text"
                placeholder={t.buyerNamePlaceholder}
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
              />
            </label>
            <label>
              {t.taxIdLabel}
              <input
                type="text"
                dir="ltr"
                placeholder={t.taxIdPlaceholder}
                value={taxId}
                onChange={(e) => setTaxId(e.target.value)}
              />
            </label>
            <label>
              {t.projectNotesLabel}
              <input
                type="text"
                placeholder={t.projectNotesPlaceholder}
                value={projectNotes}
                onChange={(e) => setProjectNotes(e.target.value)}
              />
            </label>
            <label className="sheet-inline-check">
              <input
                type="checkbox"
                checked={isOfficialInvoice}
                onChange={(e) => setIsOfficialInvoice(e.target.checked)}
              />
              <span>{t.officialInvoiceToggle}</span>
            </label>
          </div>
          {(customerName || taxId || projectNotes || isOfficialInvoice) && (
            <div className="print-only-buyer">
              {customerName && (
                <p>
                  <strong>{t.buyerNameLabel}:</strong> {customerName}
                </p>
              )}
              {taxId && (
                <p>
                  <strong>{t.taxIdLabel}:</strong> <span dir="ltr">{taxId}</span>
                </p>
              )}
              {projectNotes && (
                <p>
                  <strong>{t.projectNotesLabel}:</strong> {projectNotes}
                </p>
              )}
            </div>
          )}
        </section>

        <section className="sheet-model-grid">
          <div className="sheet-snapshot-box">
            {doc.snapshotDataUrl ? (
              <img src={doc.snapshotDataUrl} alt={doc.modelName} />
            ) : (
              <div className="sheet-snapshot-empty">{doc.modelName}</div>
            )}
          </div>
          <div className="sheet-specs">
            <h3>{doc.modelName}</h3>
            <div className="spec-table">
              {doc.printerId && (
                <div>
                  <span>{t.printerLabel}</span>
                  <b>{PRINTER_I18N[lang][doc.printerId]?.name || doc.printerId}</b>
                </div>
              )}
              <div>
                <span>{t.colDims}</span>
                <b dir="ltr">
                  {doc.dimsMm.x.toFixed(1)} × {doc.dimsMm.y.toFixed(1)} ×{" "}
                  {doc.dimsMm.z.toFixed(1)} mm
                </b>
              </div>
              <div>
                <span>{t.metricVolume}</span>
                <b dir="ltr">
                  {doc.volumeCm3.toFixed(2)} cm³ · {doc.layers} L
                </b>
              </div>
              <div>
                <span>{t.materialField}</span>
                <b dir="ltr">
                  {doc.material} · {doc.layerHeight.toFixed(2)}mm · {doc.infill}% ·{" "}
                  {doc.walls}w
                </b>
              </div>
              <div>
                <span>{t.metricMass}</span>
                <b dir="ltr">
                  {doc.weightG.toFixed(1)} g ({doc.modelWeightG.toFixed(1)}g +{" "}
                  {doc.supportWeightG.toFixed(1)}g sup)
                </b>
              </div>
              <div>
                <span>{t.metricTime}</span>
                <b>{formatDuration(doc.printTimeSec, lang)}</b>
              </div>
              <div>
                <span>{t.tierLabel}</span>
                <b>
                  {tierMeta.name} ({tierMeta.leadTime})
                </b>
              </div>
              {doc.modelSha256 && (
                <div>
                  <span>SHA-256</span>
                  <b dir="ltr">{doc.modelSha256.slice(0, 16)}…</b>
                </div>
              )}
            </div>
          </div>
        </section>

        <section className="sheet-pricing">
          <h4>{t.sheetBreakdownHeading}</h4>
          <table>
            <thead>
              <tr>
                <th>{t.sheetColItem}</th>
                <th className="num">{t.sheetColAmount}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  {t.rowFilament} (
                  <span dir="ltr">
                    {doc.weightG.toFixed(1)} g × {doc.quantity}
                  </span>
                  )
                </td>
                <td className="num" dir="ltr">
                  {formatMoney(
                    viewMode === "customer"
                      ? doc.materialCost * (1 + doc.markupPct / 100)
                      : doc.materialCost,
                    currency
                  )}
                </td>
              </tr>
              <tr>
                <td>
                  {t.rowMachine} (
                  <span dir="ltr">
                    {formatDuration(doc.printTimeSec, lang)} × {doc.quantity}
                  </span>
                  )
                </td>
                <td className="num" dir="ltr">
                  {formatMoney(
                    viewMode === "customer"
                      ? doc.machineCost * (1 + doc.markupPct / 100)
                      : doc.machineCost,
                    currency
                  )}
                </td>
              </tr>
              {doc.batchDiscount > 0 && (
                <tr className="discount-line">
                  <td>
                    {t.batchDiscountLabel} (<span dir="ltr">-{doc.batchDiscountPct}%</span>)
                  </td>
                  <td className="num" dir="ltr">
                    -
                    {formatMoney(
                      viewMode === "customer"
                        ? doc.batchDiscount * (1 + doc.markupPct / 100)
                        : doc.batchDiscount,
                      currency
                    )}
                  </td>
                </tr>
              )}
              {doc.riskAllowance > 0 && viewMode === "operator" && (
                <tr>
                  <td>{t.riskAllowanceLabel}</td>
                  <td className="num" dir="ltr">
                    {formatMoney(doc.riskAllowance, currency)}
                  </td>
                </tr>
              )}
              <tr>
                <td>{t.rowLabor}</td>
                <td className="num" dir="ltr">
                  {formatMoney(
                    viewMode === "customer"
                      ? doc.laborCost * (1 + doc.markupPct / 100)
                      : doc.laborCost,
                    currency
                  )}
                </td>
              </tr>
              {viewMode === "operator" && doc.markupAmount > 0 && (
                <tr>
                  <td>
                    {t.rowMarkup} (<span dir="ltr">{doc.markupPct}%</span>)
                  </td>
                  <td className="num" dir="ltr">
                    {formatMoney(doc.markupAmount, currency)}
                  </td>
                </tr>
              )}
              {doc.minOrderApplied && (
                <tr className="floor-line">
                  <td>
                    {t.minOrderFloorLabel} (
                    <span dir="ltr">{formatMoney(doc.minOrderFee, currency)}</span>)
                  </td>
                  <td className="num" dir="ltr">
                    {formatMoney(doc.minOrderFee, currency)}
                  </td>
                </tr>
              )}
              {doc.deliveryCost > 0 && (
                <tr>
                  <td>{t.rowDelivery}</td>
                  <td className="num" dir="ltr">
                    {formatMoney(doc.deliveryCost, currency)}
                  </td>
                </tr>
              )}
              {doc.taxAmount > 0 && (
                <tr>
                  <td>
                    {t.taxVatLabel} (<span dir="ltr">{doc.taxRatePct}%</span>)
                  </td>
                  <td className="num" dir="ltr">
                    {formatMoney(doc.taxAmount, currency)}
                  </td>
                </tr>
              )}
              <tr className="grand-total-row">
                <td>
                  <strong>
                    {t.rowTotal} (
                    {doc.quantity > 1
                      ? `${formatMoney(doc.unitPrice, currency)} ${t.perUnitShort} × ${doc.quantity}`
                      : t.singleUnit}
                    )
                  </strong>
                </td>
                <td className="num" dir="ltr">
                  <strong>{formatMoney(doc.total, currency)}</strong>
                </td>
              </tr>
            </tbody>
          </table>
        </section>

        {hasBasket && sameCurrencyBasket.length > 0 && (
          <section className="sheet-basket">
            <h4>
              {t.savedBasketTitle} ({sameCurrencyBasket.length})
            </h4>
            <table>
              <thead>
                <tr>
                  <th>{t.colObject}</th>
                  <th>{t.materialField}</th>
                  <th className="num">{t.quantityField}</th>
                  <th className="num">{t.sheetColAmount}</th>
                </tr>
              </thead>
              <tbody>
                {sameCurrencyBasket.map((item) => (
                  <tr key={item.id}>
                    <td>{item.modelName}</td>
                    <td dir="ltr">
                      {item.material} · {item.layerHeight.toFixed(2)}mm
                    </td>
                    <td className="num" dir="ltr">
                      ×{item.quantity}
                    </td>
                    <td className="num" dir="ltr">
                      {formatMoney(item.total, currency)}
                    </td>
                  </tr>
                ))}
                <tr className="grand-total-row">
                  <td colSpan={3}>
                    <strong>
                      {t.basketTotal} ({currency.code})
                    </strong>
                  </td>
                  <td className="num" dir="ltr">
                    <strong>{formatMoney(basketGrandTotal, currency)}</strong>
                  </td>
                </tr>
              </tbody>
            </table>
          </section>
        )}

        <footer className="sheet-footer">
          <span>
            {t.sheetSourceNote}:{" "}
            {doc.source === "cura-api" ? t.engineCura : t.engineBrowser}
          </span>
          <span>https://aliaslany.github.io/3DPRICE/</span>
        </footer>
      </div>
    </div>
  );
}
