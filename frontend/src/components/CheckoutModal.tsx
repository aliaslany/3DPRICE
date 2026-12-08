import { useState } from "react";
import {
  CurrencyPreset,
  formatDuration,
  formatMoney,
  PrinterId,
} from "../data/catalog";
import { Lang, PRINTER_I18N, UI_COPY } from "../i18n/translations";
import {
  createOrderRecord,
  OrderItem,
  OrderRecord,
  PaymentGateway,
  payOrderRecord,
} from "../utils/orderPortal";

type Props = {
  lang: Lang;
  currency: CurrencyPreset;
  printerId: PrinterId;
  items: OrderItem[];
  total: number;
  deliveryEnabled: boolean;
  apiBase: string;
  onOrderCreated: (order: OrderRecord) => void;
  onClose: () => void;
};

export default function CheckoutModal({
  lang,
  currency,
  printerId,
  items,
  total,
  deliveryEnabled,
  apiBase,
  onOrderCreated,
  onClose,
}: Props) {
  const t = UI_COPY[lang];
  const [customerName, setCustomerName] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [shippingAddress, setShippingAddress] = useState("");
  const [notes, setNotes] = useState("");
  const [gateway, setGateway] = useState<PaymentGateway>(
    currency.code === "IRR" ? "zarinpal" : "stripe"
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingOrder, setPendingOrder] = useState<OrderRecord | null>(null);

  const handleSubmitOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customerName.trim()) {
      setError(t.checkoutNameRequired);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const res = await createOrderRecord(
        {
          customerName: customerName.trim(),
          customerEmail: customerEmail.trim() || undefined,
          customerPhone: customerPhone.trim() || undefined,
          shippingAddress: shippingAddress.trim() || undefined,
          currency: currency.code,
          lang,
          printerId,
          paymentGateway: gateway,
          items,
          total,
          notes: notes.trim() || undefined,
        },
        apiBase
      );
      if (res.checkoutUrl) {
        window.location.href = res.checkoutUrl;
        return;
      }
      setPendingOrder(res.order);
    } catch {
      setError(t.checkoutError);
    } finally {
      setBusy(false);
    }
  };

  const handleSandboxPay = async () => {
    if (!pendingOrder) return;
    setBusy(true);
    try {
      const paid = await payOrderRecord(pendingOrder, apiBase);
      onOrderCreated(paid);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const handleLeaveUnpaid = () => {
    if (!pendingOrder) return;
    onOrderCreated(pendingOrder);
    onClose();
  };

  return (
    <div
      className="quote-modal-backdrop"
      role="dialog"
      aria-modal="true"
      dir={lang === "fa" ? "rtl" : "ltr"}
    >
      <div className="checkout-card">
        <div className="checkout-head">
          <div>
            <small>{t.checkoutEyebrow}</small>
            <h3>{pendingOrder ? t.checkoutPayTitle : t.checkoutTitle}</h3>
          </div>
          <button type="button" className="close-sheet-btn" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="checkout-summary">
          <div>
            <span>{t.printerLabel}</span>
            <b>{PRINTER_I18N[lang][printerId].name}</b>
          </div>
          <div>
            <span>{t.checkoutItemsLabel}</span>
            <b>
              {items.length} ({items.reduce((a, b) => a + b.quantity, 0)} pcs ·{" "}
              {formatDuration(
                items.reduce((a, b) => a + b.printTimeSec * b.quantity, 0),
                lang
              )}
              )
            </b>
          </div>
          <div className="checkout-total">
            <span>{t.rowTotal}</span>
            <strong dir="ltr">{formatMoney(total, currency)}</strong>
          </div>
        </div>

        {!pendingOrder ? (
          <form className="checkout-form" onSubmit={handleSubmitOrder}>
            <div className="two-col">
              <label>
                {t.buyerNameLabel} *
                <input
                  type="text"
                  required
                  placeholder={t.buyerNamePlaceholder}
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                />
              </label>
              <label>
                {t.checkoutPhoneLabel}
                <input
                  type="tel"
                  dir="ltr"
                  placeholder="+98 912 ... / +1 ..."
                  value={customerPhone}
                  onChange={(e) => setCustomerPhone(e.target.value)}
                />
              </label>
            </div>

            <label>
              {t.checkoutEmailLabel}
              <input
                type="email"
                dir="ltr"
                placeholder="name@company.com"
                value={customerEmail}
                onChange={(e) => setCustomerEmail(e.target.value)}
              />
            </label>

            {deliveryEnabled && (
              <label>
                {t.checkoutAddressLabel}
                <input
                  type="text"
                  placeholder={t.checkoutAddressPlaceholder}
                  value={shippingAddress}
                  onChange={(e) => setShippingAddress(e.target.value)}
                />
              </label>
            )}

            <label>
              {t.projectNotesLabel}
              <input
                type="text"
                placeholder={t.projectNotesPlaceholder}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </label>

            <div className="gateway-picker">
              <span>{t.checkoutGatewayLabel}</span>
              <div className="gateway-grid">
                <button
                  type="button"
                  className={gateway === "zarinpal" ? "active" : ""}
                  onClick={() => setGateway("zarinpal")}
                >
                  <b>{t.gwZarinpal}</b>
                  <small>IRR / تومان</small>
                </button>
                <button
                  type="button"
                  className={gateway === "stripe" ? "active" : ""}
                  onClick={() => setGateway("stripe")}
                >
                  <b>{t.gwStripe}</b>
                  <small>USD · EUR · GBP</small>
                </button>
                <button
                  type="button"
                  className={gateway === "bank_transfer" ? "active" : ""}
                  onClick={() => setGateway("bank_transfer")}
                >
                  <b>{t.gwBank}</b>
                  <small>PO / B2B</small>
                </button>
              </div>
            </div>

            {error && <div className="checkout-error">{error}</div>}

            <button type="submit" className="slice" disabled={busy}>
              {busy ? "..." : t.checkoutSubmitBtn}
            </button>
          </form>
        ) : (
          <div className="checkout-pay-step">
            <div className="pay-ready-box">
              <small>{t.orderCreatedBadge}</small>
              <strong dir="ltr">{pendingOrder.id}</strong>
              <p>{t.checkoutSandboxHint}</p>
            </div>
            <div className="pay-actions">
              <button
                type="button"
                className="slice"
                disabled={busy}
                onClick={handleSandboxPay}
              >
                {busy ? "..." : t.checkoutPayNowBtn}
              </button>
              <button
                type="button"
                className="ghost-btn"
                onClick={handleLeaveUnpaid}
              >
                {t.checkoutPayLaterBtn}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
