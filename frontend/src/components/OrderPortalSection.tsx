import { useState } from "react";
import {
  CURRENCIES,
  formatDuration,
  formatMoney,
} from "../data/catalog";
import { Lang, PRINTER_I18N, UI_COPY } from "../i18n/translations";
import { formatLocalizedDate } from "../utils/dateFormat";
import {
  fetchOrderById,
  ORDER_STATUS_SEQUENCE,
  OrderRecord,
  OrderStatus,
} from "../utils/orderPortal";

type Props = {
  lang: Lang;
  viewMode: "customer" | "operator";
  orders: OrderRecord[];
  selectedOrderId: string;
  apiBase: string;
  onSelectOrderId: (id: string) => void;
  onPayOrder: (order: OrderRecord) => void;
  onAdvanceStatus: (order: OrderRecord, nextStatus: OrderStatus) => void;
  onOrderFetched: (order: OrderRecord) => void;
};

export default function OrderPortalSection({
  lang,
  viewMode,
  orders,
  selectedOrderId,
  apiBase,
  onSelectOrderId,
  onPayOrder,
  onAdvanceStatus,
  onOrderFetched,
}: Props) {
  const t = UI_COPY[lang];
  const [searchId, setSearchId] = useState(selectedOrderId || "");
  const [lookupErr, setLookupErr] = useState<string | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);
  const [showWebhookSnippet, setShowWebhookSnippet] = useState(false);

  const activeOrder =
    orders.find((o) => o.id.toUpperCase() === selectedOrderId.toUpperCase()) ||
    orders[0] ||
    null;

  const statusLabel = (s: OrderStatus): string => {
    const map: Record<OrderStatus, string> = {
      pending_payment: t.stPendingPayment,
      queued: t.stQueued,
      slicing: t.stSlicing,
      printing: t.stPrinting,
      qc: t.stQc,
      shipped: t.stShipped,
      delivered: t.stDelivered,
    };
    return map[s];
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = searchId.trim().toUpperCase();
    if (!cleaned) return;
    setLookupErr(null);

    const localMatch = orders.find((o) => o.id.toUpperCase() === cleaned);
    if (localMatch) {
      onSelectOrderId(localMatch.id);
      return;
    }

    setLookupBusy(true);
    const remote = await fetchOrderById(cleaned, apiBase);
    setLookupBusy(false);
    if (remote) {
      onOrderFetched(remote);
      onSelectOrderId(remote.id);
    } else {
      setLookupErr(t.orderNotFound);
    }
  };

  const activeStageIdx = activeOrder
    ? ORDER_STATUS_SEQUENCE.indexOf(activeOrder.orderStatus)
    : 0;
  const nextStage =
    activeOrder && activeStageIdx >= 0 && activeStageIdx < ORDER_STATUS_SEQUENCE.length - 1
      ? ORDER_STATUS_SEQUENCE[activeStageIdx + 1]
      : null;

  return (
    <section className="orders-section" id="orders">
      <div className="section-head">
        <div>
          <div className="eyebrow">{t.portalEyebrow}</div>
          <h2>
            {t.portalTitleTop}
            <br />
            <em>{t.portalTitleAccent}</em>
          </h2>
        </div>
        <form className="order-search-box" onSubmit={handleSearch}>
          <input
            type="text"
            dir="ltr"
            placeholder="ORD-DEMO4812"
            value={searchId}
            onChange={(e) => setSearchId(e.target.value)}
          />
          <button type="submit" disabled={lookupBusy}>
            {lookupBusy ? "..." : t.trackOrderBtn}
          </button>
          {lookupErr && <small className="lookup-err">{lookupErr}</small>}
        </form>
      </div>

      {orders.length > 0 && (
        <div className="recent-orders-strip">
          <span>{t.recentOrdersLabel}:</span>
          {orders.slice(0, 6).map((ord) => (
            <button
              type="button"
              key={ord.id}
              className={activeOrder?.id === ord.id ? "active" : ""}
              onClick={() => {
                onSelectOrderId(ord.id);
                setSearchId(ord.id);
                setLookupErr(null);
              }}
            >
              <b dir="ltr">{ord.id}</b>
              <em>{statusLabel(ord.orderStatus)}</em>
            </button>
          ))}
        </div>
      )}

      {activeOrder && (
        <div className="order-portal-card">
          <div className="order-card-top">
            <div>
              <div className="order-id-row">
                <strong dir="ltr">{activeOrder.id}</strong>
                <span
                  className={`pay-badge ${
                    activeOrder.paymentStatus === "paid" ? "paid" : "unpaid"
                  }`}
                >
                  {activeOrder.paymentStatus === "paid"
                    ? t.paidBadge
                    : t.unpaidBadge}
                </span>
                <span className="printer-tag">
                  {PRINTER_I18N[lang][activeOrder.printerId]?.name ||
                    activeOrder.printerId}
                </span>
              </div>
              <p className="order-customer-line">
                {activeOrder.customerName}
                {" · "}
                <span>{formatLocalizedDate(activeOrder.createdAt, lang, true)}</span>
                {activeOrder.paymentRef && (
                  <>
                    {" · "}
                    <span dir="ltr">Ref: {activeOrder.paymentRef}</span>
                  </>
                )}
              </p>
            </div>

            <div className="order-top-right">
              <strong dir="ltr">
                {formatMoney(
                  activeOrder.total,
                  CURRENCIES[activeOrder.currency] || CURRENCIES.IRR
                )}
              </strong>
              <div className="order-top-actions">
                {activeOrder.paymentStatus !== "paid" && (
                  <button
                    type="button"
                    className="primary-sheet-btn"
                    onClick={() => onPayOrder(activeOrder)}
                  >
                    {t.checkoutPayNowBtn}
                  </button>
                )}
                {viewMode === "operator" &&
                  nextStage &&
                  activeOrder.orderStatus !== "pending_payment" && (
                    <button
                      type="button"
                      className="advance-btn"
                      onClick={() => onAdvanceStatus(activeOrder, nextStage)}
                    >
                      {t.advanceStageLabel}: {statusLabel(nextStage)} →
                    </button>
                  )}
              </div>
            </div>
          </div>

          <div className="order-pipeline" role="list">
            {ORDER_STATUS_SEQUENCE.map((stage, idx) => {
              const reached = idx <= activeStageIdx;
              const current = idx === activeStageIdx;
              return (
                <div
                  key={stage}
                  role="listitem"
                  className={`pipeline-step ${reached ? "done" : ""} ${
                    current ? "current" : ""
                  }`}
                >
                  <i />
                  <span>{statusLabel(stage)}</span>
                </div>
              );
            })}
          </div>

          <div className="order-items-grid">
            {activeOrder.items.map((item, idx) => (
              <div key={idx} className="order-item-chip">
                <b>
                  {item.modelName} <span dir="ltr">×{item.quantity}</span>
                </b>
                <small dir="ltr">
                  {item.material} · {item.layerHeight.toFixed(item.material.endsWith("_RESIN") ? 3 : 2)}mm ·{" "}
                  {item.weightG.toFixed(1)}g ·{" "}
                  {formatDuration(item.printTimeSec, lang)}
                </small>
              </div>
            ))}
          </div>

          {viewMode === "operator" && (
            <div className="snippet-disclosure">
              <button
                type="button"
                className="snippet-toggle-btn"
                onClick={() => setShowWebhookSnippet((v) => !v)}
              >
                {t.webhookSnippetToggle} {showWebhookSnippet ? "▴" : "▾"}
              </button>
              {showWebhookSnippet && (
                <pre className="code-snippet-box" dir="ltr">
                  {`curl -X POST https://your-worker.dev/api/webhooks/printer \\
  -H "x-admin-token: $ADMIN_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"orderId":"${activeOrder.id}","event":"completed","telemetryNote":"OctoPrint print finished"}'`}
                </pre>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
