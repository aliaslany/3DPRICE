import { CurrencyCode, MaterialId, PrinterId } from "../data/catalog";

export type OrderStatus =
  | "pending_payment"
  | "queued"
  | "slicing"
  | "printing"
  | "qc"
  | "shipped"
  | "delivered";

export type PaymentStatus = "unpaid" | "paid" | "refunded";
export type PaymentGateway = "zarinpal" | "stripe" | "sandbox" | "bank_transfer";

export const ORDER_STATUS_SEQUENCE: OrderStatus[] = [
  "pending_payment",
  "queued",
  "slicing",
  "printing",
  "qc",
  "shipped",
  "delivered",
];

export type OrderItem = {
  modelName: string;
  material: MaterialId | string;
  layerHeight: number;
  infill: number;
  supports: boolean;
  quantity: number;
  weightG: number;
  printTimeSec: number;
  unitPrice: number;
  total: number;
};

export type OrderRecord = {
  id: string;
  trackingToken?: string;
  createdAt: string;
  updatedAt: string;
  quoteId?: string | null;
  customerName: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  shippingAddress?: string | null;
  currency: CurrencyCode;
  lang: "fa" | "en";
  printerId: PrinterId;
  paymentGateway: PaymentGateway;
  paymentStatus: PaymentStatus;
  paymentRef?: string | null;
  orderStatus: OrderStatus;
  items: OrderItem[];
  total: number;
  notes?: string | null;
  edgePersisted?: boolean;
};

const LS_ORDERS_KEY = "3dprice.orders.v1";

const DEMO_SEED_ORDER: OrderRecord = {
  id: "ORD-DEMO4812",
  createdAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
  updatedAt: new Date(Date.now() - 25 * 60_000).toISOString(),
  quoteId: "Q-DEMO8412",
  customerName: "استودیو نمونه‌سازی پارس / Pars Prototype Lab",
  customerEmail: "orders@3dprice.demo",
  currency: "IRR",
  lang: "fa",
  printerId: "generic_fdm_220",
  paymentGateway: "zarinpal",
  paymentStatus: "paid",
  paymentRef: "ZP-98421055",
  orderStatus: "printing",
  items: [
    {
      modelName: "براکت مکانیکی L",
      material: "PETG",
      layerHeight: 0.2,
      infill: 20,
      supports: true,
      quantity: 2,
      weightG: 72.1,
      printTimeSec: 22260,
      unitPrice: 724000,
      total: 1448000,
    },
  ],
  total: 1448000,
  notes: "نمونه نمایشی پیگیری سفارش در خط چاپ",
  edgePersisted: false,
};

function genOrderHex(bytesLen: number): string {
  const arr = new Uint8Array(bytesLen);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

export function loadOrdersFromStorage(): OrderRecord[] {
  try {
    const raw = localStorage.getItem(LS_ORDERS_KEY);
    if (!raw) return [DEMO_SEED_ORDER];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed as OrderRecord[];
    }
  } catch {
    // ignore storage errors
  }
  return [DEMO_SEED_ORDER];
}

export function saveOrdersToStorage(orders: OrderRecord[]): void {
  try {
    localStorage.setItem(LS_ORDERS_KEY, JSON.stringify(orders.slice(0, 50)));
  } catch {
    // ignore
  }
}

async function isEdgeOrdersAvailable(apiBase: string): Promise<boolean> {
  const base = apiBase.trim().replace(/\/+$/, "");
  const isGithubPages = window.location.hostname.endsWith("github.io");
  if (isGithubPages && !base) return false;
  try {
    const res = await fetch(`${base}/api/capabilities`);
    if (!res.ok) return false;
    const cap = (await res.json()) as { orders?: boolean };
    return Boolean(cap.orders);
  } catch {
    return false;
  }
}

export async function createOrderRecord(
  input: {
    quoteId?: string | null;
    customerName: string;
    customerEmail?: string;
    customerPhone?: string;
    shippingAddress?: string;
    currency: CurrencyCode;
    lang: "fa" | "en";
    printerId: PrinterId;
    paymentGateway: PaymentGateway;
    items: OrderItem[];
    total: number;
    notes?: string;
  },
  apiBase: string
): Promise<{ order: OrderRecord; checkoutUrl: string | null }> {
  const base = apiBase.trim().replace(/\/+$/, "");
  if (await isEdgeOrdersAvailable(base)) {
    try {
      const res = await fetch(`${base}/api/orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          order: OrderRecord;
          checkoutUrl?: string | null;
        };
        if (data.order) {
          return {
            order: { ...data.order, edgePersisted: true },
            checkoutUrl: data.checkoutUrl || null,
          };
        }
      }
    } catch {
      // fall back cleanly to local browser persistence
    }
  }

  const now = new Date().toISOString();
  const order: OrderRecord = {
    id: `ORD-${genOrderHex(4)}`,
    trackingToken: genOrderHex(8),
    createdAt: now,
    updatedAt: now,
    quoteId: input.quoteId || null,
    customerName: input.customerName,
    customerEmail: input.customerEmail || null,
    customerPhone: input.customerPhone || null,
    shippingAddress: input.shippingAddress || null,
    currency: input.currency,
    lang: input.lang,
    printerId: input.printerId,
    paymentGateway: input.paymentGateway,
    paymentStatus: "unpaid",
    paymentRef: null,
    orderStatus: "pending_payment",
    items: input.items,
    total: input.total,
    notes: input.notes || null,
    edgePersisted: false,
  };
  return { order, checkoutUrl: null };
}

export async function payOrderRecord(
  order: OrderRecord,
  apiBase: string
): Promise<OrderRecord> {
  const paymentRef =
    order.paymentGateway === "zarinpal"
      ? `ZP-${genOrderHex(4)}`
      : order.paymentGateway === "stripe"
      ? `cs_live_${genOrderHex(4)}`
      : `PAY-${genOrderHex(4)}`;

  const base = apiBase.trim().replace(/\/+$/, "");
  if (order.edgePersisted) {
    try {
      const res = await fetch(
        `${base}/api/orders/${encodeURIComponent(order.id)}/pay`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ paymentRef }),
        }
      );
      if (res.ok) {
        const data = (await res.json()) as { order: OrderRecord };
        if (data.order) {
          return { ...data.order, edgePersisted: true };
        }
      }
    } catch {
      // fall through
    }
  }

  return {
    ...order,
    paymentStatus: "paid",
    paymentRef,
    orderStatus: order.orderStatus === "pending_payment" ? "queued" : order.orderStatus,
    updatedAt: new Date().toISOString(),
  };
}

export async function advanceOrderStatusRecord(
  order: OrderRecord,
  nextStatus: OrderStatus,
  apiBase: string
): Promise<OrderRecord> {
  const base = apiBase.trim().replace(/\/+$/, "");
  if (order.edgePersisted) {
    try {
      const res = await fetch(
        `${base}/api/orders/${encodeURIComponent(order.id)}/status`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ orderStatus: nextStatus }),
        }
      );
      if (res.ok) {
        const data = (await res.json()) as { order: OrderRecord };
        if (data.order) {
          return { ...data.order, edgePersisted: true };
        }
      }
    } catch {
      // fall through
    }
  }

  return {
    ...order,
    orderStatus: nextStatus,
    updatedAt: new Date().toISOString(),
  };
}

export async function fetchOrderById(
  orderId: string,
  apiBase: string
): Promise<OrderRecord | null> {
  const base = apiBase.trim().replace(/\/+$/, "");
  if (!(await isEdgeOrdersAvailable(base))) return null;
  try {
    const res = await fetch(
      `${base}/api/orders/${encodeURIComponent(orderId.trim().toUpperCase())}`
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { order?: OrderRecord };
    return data.order ? { ...data.order, edgePersisted: true } : null;
  } catch {
    return null;
  }
}
