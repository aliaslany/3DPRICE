import type { Env, ExecutionContext } from "./env";

const MAX_QUOTE_JSON_BYTES = 131_072; // 128 KB
const MAX_ORDER_JSON_BYTES = 196_608; // 192 KB
const MAX_MODEL_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
const ALLOWED_EXTS = new Set(["stl", "obj", "3mf"]);
const ORDER_STAGES = new Set([
  "pending_payment",
  "queued",
  "slicing",
  "printing",
  "qc",
  "shipped",
  "delivered",
]);
const ZERO_DECIMAL_CURRENCIES = new Set(["JPY", "IRR"]);

const isSlicerProxyRoute = (pathname: string) =>
  pathname === "/api/slice" ||
  pathname.startsWith("/api/slice/") ||
  pathname === "/api/printers" ||
  pathname === "/health";

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

function jsonNoStore(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

type CfSubtleCrypto = SubtleCrypto & {
  timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean;
};

async function timingSafeEqualSha256(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const subtle = crypto.subtle as CfSubtleCrypto;
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(ha, hb);
  }
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = va.length ^ vb.length;
  for (let i = 0; i < va.length; i++) {
    diff |= va[i] ^ vb[i];
  }
  return diff === 0;
}

async function verifyAdminRequest(request: Request, env: Env): Promise<boolean> {
  if (!env.ADMIN_TOKEN) return true; // open in unconfigured dev/sandbox mode
  const provided = request.headers.get("x-admin-token") || "";
  if (!provided) return false;
  return timingSafeEqualSha256(provided, env.ADMIN_TOKEN);
}

async function verifyPrinterWebhookRequest(request: Request, env: Env): Promise<boolean> {
  const secret = env.PRINTER_WEBHOOK_SECRET || env.ADMIN_TOKEN;
  if (!secret) return true;
  const provided =
    request.headers.get("x-printer-secret") ||
    request.headers.get("x-admin-token") ||
    "";
  if (!provided) return false;
  return timingSafeEqualSha256(provided, secret);
}

const memoryRateCounters = new Map<string, { windowStart: number; count: number }>();

async function checkEdgeRateLimit(
  request: Request,
  env: Env,
  scope: string,
  maxHits: number,
  windowSec = 60
): Promise<{ allowed: boolean; retryAfterSec: number }> {
  const ip =
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown";
  const key = `${scope}:${ip}`;
  const nowSec = Math.floor(Date.now() / 1000);
  const windowStart = nowSec - (nowSec % windowSec);

  if (env.QUOTES_DB) {
    try {
      const existing = await env.QUOTES_DB.prepare(
        `SELECT window_start, count FROM rate_limits WHERE key = ?`
      )
        .bind(key)
        .first<{ window_start: number; count: number }>();

      if (existing && existing.window_start === windowStart) {
        if (existing.count >= maxHits) {
          return {
            allowed: false,
            retryAfterSec: Math.max(1, windowStart + windowSec - nowSec),
          };
        }
        await env.QUOTES_DB.prepare(
          `UPDATE rate_limits SET count = count + 1 WHERE key = ?`
        )
          .bind(key)
          .run();
        return { allowed: true, retryAfterSec: 0 };
      }

      await env.QUOTES_DB.prepare(
        `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
         ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = 1`
      )
        .bind(key, windowStart)
        .run();
      return { allowed: true, retryAfterSec: 0 };
    } catch {
      // Fall back to isolate memory counter if rate_limits table is not migrated yet
    }
  }

  const prev = memoryRateCounters.get(key);
  if (prev && prev.windowStart === windowStart) {
    if (prev.count >= maxHits) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, windowStart + windowSec - nowSec),
      };
    }
    prev.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  }
  memoryRateCounters.set(key, { windowStart, count: 1 });
  return { allowed: true, retryAfterSec: 0 };
}

async function handleCapabilities(env: Env): Promise<Response> {
  return jsonNoStore({
    ok: true,
    persistence: Boolean(env.QUOTES_DB),
    orders: Boolean(env.QUOTES_DB),
    storage: Boolean(env.MODELS_BUCKET),
    slicerConfigured: Boolean(env.BACKEND_ORIGIN),
    gateways: {
      stripe: Boolean(env.STRIPE_SECRET_KEY),
      zarinpal: Boolean(env.ZARINPAL_MERCHANT_ID),
      sandbox: true,
    },
  });
}

async function handleCreateQuote(request: Request, env: Env): Promise<Response> {
  if (!env.QUOTES_DB) {
    return jsonNoStore(
      { error: "D1 quote database is not bound on this Worker." },
      501
    );
  }

  const contentLength = Number(request.headers.get("content-length") || "0");
  if (contentLength > MAX_QUOTE_JSON_BYTES) {
    return jsonNoStore({ error: "Quote payload exceeds 128 KB limit." }, 413);
  }

  let bodyText: string;
  try {
    bodyText = await request.text();
  } catch {
    return jsonNoStore({ error: "Invalid request body." }, 400);
  }
  if (bodyText.length > MAX_QUOTE_JSON_BYTES) {
    return jsonNoStore({ error: "Quote payload exceeds 128 KB limit." }, 413);
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    return jsonNoStore({ error: "Malformed JSON payload." }, 400);
  }

  const currency = typeof payload.currency === "string" ? payload.currency.slice(0, 8) : "IRR";
  const lang = payload.lang === "en" ? "en" : "fa";
  const modelName =
    typeof payload.modelName === "string" && payload.modelName.trim()
      ? payload.modelName.trim().slice(0, 120)
      : "3D Model";
  const modelSha256 =
    typeof payload.modelSha256 === "string" && /^[a-f0-9]{64}$/i.test(payload.modelSha256)
      ? payload.modelSha256.toLowerCase()
      : null;
  const r2Key =
    typeof payload.r2Key === "string" ? payload.r2Key.slice(0, 160) : null;
  const total =
    typeof payload.total === "number" && Number.isFinite(payload.total)
      ? payload.total
      : 0;

  const id = `Q-${randomHex(5)}`;
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();

  await env.QUOTES_DB.prepare(
    `INSERT INTO quotes (id, created_at, currency, lang, model_name, model_sha256, r2_key, total, quote_json, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      createdAt,
      currency,
      lang,
      modelName,
      modelSha256,
      r2Key,
      total,
      JSON.stringify({ ...payload, id, createdAt, expiresAt }),
      expiresAt
    )
    .run();

  const origin = new URL(request.url).origin;
  return jsonNoStore(
    {
      id,
      createdAt,
      expiresAt,
      shareUrl: `${origin}/?quote=${encodeURIComponent(id)}`,
    },
    201
  );
}

async function handleGetQuote(quoteId: string, env: Env): Promise<Response> {
  if (!env.QUOTES_DB) {
    return jsonNoStore({ error: "D1 quote database is not bound." }, 501);
  }
  if (!/^Q-[A-F0-9]{8,16}$/i.test(quoteId)) {
    return jsonNoStore({ error: "Invalid quote identifier." }, 400);
  }

  const row = await env.QUOTES_DB.prepare(
    `SELECT quote_json FROM quotes WHERE id = ?`
  )
    .bind(quoteId.toUpperCase())
    .first<{ quote_json: string }>();

  if (!row) {
    return jsonNoStore({ error: "Quote not found." }, 404);
  }

  return new Response(row.quote_json, {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=60",
    },
  });
}

async function handleDedupModelUpload(request: Request, env: Env): Promise<Response> {
  if (!env.MODELS_BUCKET) {
    return jsonNoStore({ error: "R2 bucket is not bound." }, 501);
  }

  const sha = request.headers.get("x-model-sha256") || "";
  const ext = (request.headers.get("x-model-ext") || "stl").toLowerCase();
  if (!/^[a-f0-9]{64}$/i.test(sha) || !ALLOWED_EXTS.has(ext)) {
    return jsonNoStore({ error: "Invalid model hash or extension." }, 400);
  }

  const key = `models/${sha.toLowerCase()}.${ext}`;
  const existing = await env.MODELS_BUCKET.head(key);
  if (existing) {
    return jsonNoStore({ deduplicated: true, key, size: existing.size });
  }

  if (request.method === "HEAD") {
    return jsonNoStore({ deduplicated: false, key }, 404);
  }

  const contentLength = Number(request.headers.get("content-length") || "0");
  if (!request.body || contentLength <= 0 || contentLength > MAX_MODEL_UPLOAD_BYTES) {
    return jsonNoStore({ error: "Model file missing or exceeds 50 MB limit." }, 413);
  }

  await env.MODELS_BUCKET.put(key, request.body, {
    httpMetadata: { contentType: "application/octet-stream" },
  });

  return jsonNoStore({ deduplicated: false, key, size: contentLength }, 201);
}

type OrderRow = {
  id: string;
  tracking_token: string;
  created_at: string;
  updated_at: string;
  quote_id: string | null;
  customer_name: string;
  customer_email: string | null;
  customer_phone: string | null;
  shipping_address: string | null;
  currency: string;
  lang: string;
  printer_id: string;
  payment_gateway: string;
  payment_status: string;
  payment_ref: string | null;
  order_status: string;
  items_json: string;
  total: number;
  notes: string | null;
};

function serializeOrder(row: OrderRow, includeToken = false) {
  let items: unknown[] = [];
  try {
    items = JSON.parse(row.items_json) as unknown[];
  } catch {
    items = [];
  }
  return {
    id: row.id,
    ...(includeToken ? { trackingToken: row.tracking_token } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    quoteId: row.quote_id,
    customerName: row.customer_name,
    customerEmail: row.customer_email,
    customerPhone: row.customer_phone,
    shippingAddress: row.shipping_address,
    currency: row.currency,
    lang: row.lang,
    printerId: row.printer_id,
    paymentGateway: row.payment_gateway,
    paymentStatus: row.payment_status,
    paymentRef: row.payment_ref,
    orderStatus: row.order_status,
    items,
    total: row.total,
    notes: row.notes,
  };
}

async function createStripeCheckoutUrl(
  env: Env,
  origin: string,
  orderId: string,
  currency: string,
  total: number,
  customerEmail: string | null
): Promise<{ checkoutUrl: string; sessionId: string } | null> {
  if (!env.STRIPE_SECRET_KEY) return null;
  const stripeCurr = currency.toLowerCase();
  if (stripeCurr === "irr") return null;

  const amountMinor = ZERO_DECIMAL_CURRENCIES.has(currency)
    ? Math.max(50, Math.round(total))
    : Math.max(50, Math.round(total * 100));

  const body = new URLSearchParams({
    mode: "payment",
    success_url: `${origin}/?order=${encodeURIComponent(orderId)}&session_id={CHECKOUT_SESSION_ID}#orders`,
    cancel_url: `${origin}/?order=${encodeURIComponent(orderId)}#orders`,
    "line_items[0][price_data][currency]": stripeCurr,
    "line_items[0][price_data][product_data][name]": `3DPRICE Print Order ${orderId}`,
    "line_items[0][price_data][unit_amount]": String(amountMinor),
    "line_items[0][quantity]": "1",
    "metadata[order_id]": orderId,
  });
  if (customerEmail) {
    body.set("customer_email", customerEmail);
  }

  const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { id?: string; url?: string };
  if (!data.url || !data.id) return null;
  return { checkoutUrl: data.url, sessionId: data.id };
}

function zarinpalBaseOrigin(env: Env): string {
  return env.ZARINPAL_SANDBOX === "true"
    ? "https://sandbox.zarinpal.com"
    : "https://payment.zarinpal.com";
}

async function createZarinpalPaymentUrl(
  env: Env,
  origin: string,
  orderId: string,
  totalToman: number,
  customerEmail: string | null,
  customerPhone: string | null
): Promise<{ checkoutUrl: string; authority: string } | null> {
  if (!env.ZARINPAL_MERCHANT_ID) return null;
  const host = zarinpalBaseOrigin(env);
  const amountRials = Math.max(10_000, Math.round(totalToman * 10));
  const callbackUrl = `${origin}/api/webhooks/zarinpal?order=${encodeURIComponent(orderId)}`;

  const payload: Record<string, unknown> = {
    merchant_id: env.ZARINPAL_MERCHANT_ID,
    amount: amountRials,
    callback_url: callbackUrl,
    description: `3DPRICE Order ${orderId}`,
    metadata: {
      order_id: orderId,
      ...(customerEmail ? { email: customerEmail } : {}),
      ...(customerPhone ? { mobile: customerPhone } : {}),
    },
  };

  try {
    const res = await fetch(`${host}/pg/v4/payment/request.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      data?: { code?: number; authority?: string };
    };
    const authority = json.data?.authority;
    if (json.data?.code !== 100 || !authority) return null;
    return {
      authority,
      checkoutUrl: `${host}/pg/StartPay/${encodeURIComponent(authority)}`,
    };
  } catch {
    return null;
  }
}

async function handleCreateOrder(request: Request, env: Env): Promise<Response> {
  if (!env.QUOTES_DB) {
    return jsonNoStore({ error: "D1 database is not bound on this Worker." }, 501);
  }

  const contentLength = Number(request.headers.get("content-length") || "0");
  if (contentLength > MAX_ORDER_JSON_BYTES) {
    return jsonNoStore({ error: "Order payload exceeds limit." }, 413);
  }
  const text = await request.text();
  if (text.length > MAX_ORDER_JSON_BYTES) {
    return jsonNoStore({ error: "Order payload exceeds limit." }, 413);
  }

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return jsonNoStore({ error: "Malformed JSON body." }, 400);
  }

  const customerName =
    typeof body.customerName === "string" && body.customerName.trim()
      ? body.customerName.trim().slice(0, 120)
      : "";
  if (!customerName) {
    return jsonNoStore({ error: "customerName is required." }, 400);
  }

  const id = `ORD-${randomHex(4)}`;
  const trackingToken = randomHex(16);
  const now = new Date().toISOString();
  const currency = typeof body.currency === "string" ? body.currency.slice(0, 8) : "IRR";
  const lang = body.lang === "en" ? "en" : "fa";
  const printerId =
    typeof body.printerId === "string" ? body.printerId.slice(0, 32) : "generic_fdm_220";
  const gateway =
    typeof body.paymentGateway === "string" ? body.paymentGateway.slice(0, 32) : "sandbox";
  const quoteId = typeof body.quoteId === "string" ? body.quoteId.slice(0, 32) : null;
  const customerEmail =
    typeof body.customerEmail === "string" ? body.customerEmail.trim().slice(0, 140) : null;
  const customerPhone =
    typeof body.customerPhone === "string" ? body.customerPhone.trim().slice(0, 40) : null;
  const shippingAddress =
    typeof body.shippingAddress === "string" ? body.shippingAddress.trim().slice(0, 300) : null;
  const notes = typeof body.notes === "string" ? body.notes.trim().slice(0, 300) : null;
  const total =
    typeof body.total === "number" && Number.isFinite(body.total) ? Math.max(0, body.total) : 0;
  const itemsJson = JSON.stringify(Array.isArray(body.items) ? body.items : []);

  let paymentRef: string | null = null;
  let checkoutUrl: string | null = null;
  const origin = new URL(request.url).origin;

  if (gateway === "stripe" && env.STRIPE_SECRET_KEY) {
    const stripeSession = await createStripeCheckoutUrl(
      env,
      origin,
      id,
      currency,
      total,
      customerEmail
    );
    if (stripeSession) {
      checkoutUrl = stripeSession.checkoutUrl;
      paymentRef = stripeSession.sessionId;
    }
  } else if (gateway === "zarinpal" && env.ZARINPAL_MERCHANT_ID && currency === "IRR") {
    const zp = await createZarinpalPaymentUrl(
      env,
      origin,
      id,
      total,
      customerEmail,
      customerPhone
    );
    if (zp) {
      checkoutUrl = zp.checkoutUrl;
      paymentRef = zp.authority;
    }
  }

  await env.QUOTES_DB.prepare(
    `INSERT INTO orders (
      id, tracking_token, created_at, updated_at, quote_id, customer_name,
      customer_email, customer_phone, shipping_address, currency, lang, printer_id,
      payment_gateway, payment_status, payment_ref, order_status, items_json, total, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpaid', ?, 'pending_payment', ?, ?, ?)`
  )
    .bind(
      id,
      trackingToken,
      now,
      now,
      quoteId,
      customerName,
      customerEmail,
      customerPhone,
      shippingAddress,
      currency,
      lang,
      printerId,
      gateway,
      paymentRef,
      itemsJson,
      total,
      notes
    )
    .run();

  const createdRow = await env.QUOTES_DB.prepare(`SELECT * FROM orders WHERE id = ?`)
    .bind(id)
    .first<OrderRow>();

  return jsonNoStore(
    {
      order: createdRow ? serializeOrder(createdRow, true) : null,
      checkoutUrl,
    },
    201
  );
}

async function handleListOrders(request: Request, env: Env): Promise<Response> {
  if (!env.QUOTES_DB) {
    return jsonNoStore({ error: "D1 database is not bound." }, 501);
  }
  const authorized = await verifyAdminRequest(request, env);
  if (!authorized) {
    return jsonNoStore({ error: "Unauthorized." }, 401);
  }

  const res = await env.QUOTES_DB.prepare(
    `SELECT * FROM orders ORDER BY created_at DESC LIMIT 40`
  ).all<OrderRow>();

  return jsonNoStore({
    orders: (res.results || []).map((row) => serializeOrder(row, false)),
  });
}

async function handleGetOrder(orderId: string, request: Request, env: Env): Promise<Response> {
  if (!env.QUOTES_DB) {
    return jsonNoStore({ error: "D1 database is not bound." }, 501);
  }
  if (!/^ORD-[A-F0-9]{6,16}$/i.test(orderId)) {
    return jsonNoStore({ error: "Invalid order ID." }, 400);
  }

  const row = await env.QUOTES_DB.prepare(`SELECT * FROM orders WHERE id = ?`)
    .bind(orderId.toUpperCase())
    .first<OrderRow>();
  if (!row) {
    return jsonNoStore({ error: "Order not found." }, 404);
  }

  const isAdmin = await verifyAdminRequest(request, env);
  const tokenParam = new URL(request.url).searchParams.get("token") || "";
  const tokenOk =
    tokenParam.length > 0 && (await timingSafeEqualSha256(tokenParam, row.tracking_token));
  if (!isAdmin && !tokenOk && env.ADMIN_TOKEN) {
    return jsonNoStore({ error: "Valid tracking token required." }, 403);
  }

  return jsonNoStore({ order: serializeOrder(row, false) });
}

async function handlePayOrder(orderId: string, request: Request, env: Env): Promise<Response> {
  if (!env.QUOTES_DB) {
    return jsonNoStore({ error: "D1 database is not bound." }, 501);
  }
  if (!/^ORD-[A-F0-9]{6,16}$/i.test(orderId)) {
    return jsonNoStore({ error: "Invalid order ID." }, 400);
  }

  const row = await env.QUOTES_DB.prepare(`SELECT * FROM orders WHERE id = ?`)
    .bind(orderId.toUpperCase())
    .first<OrderRow>();
  if (!row) {
    return jsonNoStore({ error: "Order not found." }, 404);
  }

  let payload: Record<string, unknown> = {};
  try {
    const raw = await request.text();
    if (raw) payload = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return jsonNoStore({ error: "Malformed JSON body." }, 400);
  }

  const ref =
    typeof payload.paymentRef === "string" && payload.paymentRef.trim()
      ? payload.paymentRef.trim().slice(0, 80)
      : row.payment_ref || `PAY-${randomHex(4)}`;

  const now = new Date().toISOString();
  const nextStatus =
    row.order_status === "pending_payment" ? "queued" : row.order_status;

  await env.QUOTES_DB.prepare(
    `UPDATE orders SET payment_status = 'paid', payment_ref = ?, order_status = ?, updated_at = ? WHERE id = ?`
  )
    .bind(ref, nextStatus, now, row.id)
    .run();

  const updated = await env.QUOTES_DB.prepare(`SELECT * FROM orders WHERE id = ?`)
    .bind(row.id)
    .first<OrderRow>();
  return jsonNoStore({ order: updated ? serializeOrder(updated, false) : null });
}

async function handleUpdateOrderStatus(
  orderId: string,
  request: Request,
  env: Env
): Promise<Response> {
  if (!env.QUOTES_DB) {
    return jsonNoStore({ error: "D1 database is not bound." }, 501);
  }
  const authorized = await verifyAdminRequest(request, env);
  if (!authorized) {
    return jsonNoStore({ error: "Unauthorized." }, 401);
  }
  if (!/^ORD-[A-F0-9]{6,16}$/i.test(orderId)) {
    return jsonNoStore({ error: "Invalid order ID." }, 400);
  }

  let body: { orderStatus?: string };
  try {
    body = (await request.json()) as { orderStatus?: string };
  } catch {
    return jsonNoStore({ error: "Malformed JSON body." }, 400);
  }

  const nextStatus = body.orderStatus || "";
  if (!ORDER_STAGES.has(nextStatus)) {
    return jsonNoStore({ error: "Invalid order status." }, 400);
  }

  const now = new Date().toISOString();
  await env.QUOTES_DB.prepare(
    `UPDATE orders SET order_status = ?, updated_at = ? WHERE id = ?`
  )
    .bind(nextStatus, now, orderId.toUpperCase())
    .run();

  const updated = await env.QUOTES_DB.prepare(`SELECT * FROM orders WHERE id = ?`)
    .bind(orderId.toUpperCase())
    .first<OrderRow>();
  if (!updated) {
    return jsonNoStore({ error: "Order not found." }, 404);
  }
  return jsonNoStore({ order: serializeOrder(updated, false) });
}

async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  if (!env.QUOTES_DB || !env.STRIPE_WEBHOOK_SECRET) {
    return jsonNoStore({ error: "Stripe webhook is not configured." }, 501);
  }
  const sigHeader = request.headers.get("stripe-signature") || "";
  const rawBody = await request.text();
  const parts = Object.fromEntries(
    sigHeader.split(",").map((kv) => {
      const idx = kv.indexOf("=");
      return idx > 0 ? [kv.slice(0, idx), kv.slice(idx + 1)] : [kv, ""];
    })
  );
  if (!parts.t || !parts.v1) {
    return jsonNoStore({ error: "Missing Stripe signature." }, 400);
  }

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(env.STRIPE_WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signed = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`${parts.t}.${rawBody}`)
  );
  const expectedHex = Array.from(new Uint8Array(signed))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  if (!(await timingSafeEqualSha256(parts.v1, expectedHex))) {
    return jsonNoStore({ error: "Invalid Stripe signature." }, 401);
  }

  const event = JSON.parse(rawBody) as {
    type?: string;
    data?: { object?: { id?: string; metadata?: { order_id?: string } } };
  };
  if (event.type === "checkout.session.completed") {
    const orderId = event.data?.object?.metadata?.order_id;
    const sessionId = event.data?.object?.id || "stripe_webhook";
    if (orderId && /^ORD-[A-F0-9]{6,16}$/i.test(orderId)) {
      const now = new Date().toISOString();
      await env.QUOTES_DB.prepare(
        `UPDATE orders SET payment_status = 'paid', payment_ref = ?, order_status = CASE WHEN order_status = 'pending_payment' THEN 'queued' ELSE order_status END, updated_at = ? WHERE id = ?`
      )
        .bind(sessionId, now, orderId.toUpperCase())
        .run();
    }
  }
  return jsonNoStore({ received: true });
}

async function handleZarinpalWebhook(
  request: Request,
  url: URL,
  env: Env
): Promise<Response> {
  if (!env.QUOTES_DB || !env.ZARINPAL_MERCHANT_ID) {
    return jsonNoStore({ error: "Zarinpal merchant verification is not configured." }, 501);
  }

  let authority = url.searchParams.get("Authority") || "";
  let status = url.searchParams.get("Status") || "";
  let orderId = (url.searchParams.get("order") || "").toUpperCase();

  if (request.method === "POST") {
    try {
      const body = (await request.json()) as {
        authority?: string;
        status?: string;
        orderId?: string;
      };
      if (body.authority) authority = body.authority.trim();
      if (body.status) status = body.status.trim();
      if (body.orderId) orderId = body.orderId.trim().toUpperCase();
    } catch {
      return jsonNoStore({ error: "Malformed JSON body." }, 400);
    }
  }

  if (!authority) {
    return jsonNoStore({ error: "Missing Zarinpal Authority." }, 400);
  }

  const row = orderId
    ? await env.QUOTES_DB.prepare(`SELECT * FROM orders WHERE id = ?`)
        .bind(orderId)
        .first<OrderRow>()
    : await env.QUOTES_DB.prepare(`SELECT * FROM orders WHERE payment_ref = ?`)
        .bind(authority)
        .first<OrderRow>();

  if (!row) {
    return jsonNoStore({ error: "Order not found." }, 404);
  }

  if (request.method === "GET" && status.toUpperCase() !== "OK") {
    return Response.redirect(`${url.origin}/?order=${encodeURIComponent(row.id)}&paid=0#orders`, 302);
  }

  const host = zarinpalBaseOrigin(env);
  const amountRials = Math.max(10_000, Math.round(row.total * 10));
  const verifyRes = await fetch(`${host}/pg/v4/payment/verify.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      merchant_id: env.ZARINPAL_MERCHANT_ID,
      amount: amountRials,
      authority,
    }),
  });

  if (!verifyRes.ok) {
    return jsonNoStore({ error: "Zarinpal verification failed." }, 502);
  }

  const verifyJson = (await verifyRes.json()) as {
    data?: { code?: number; ref_id?: number | string };
  };
  const code = verifyJson.data?.code;
  if (code !== 100 && code !== 101) {
    if (request.method === "GET") {
      return Response.redirect(`${url.origin}/?order=${encodeURIComponent(row.id)}&paid=0#orders`, 302);
    }
    return jsonNoStore({ verified: false, code: code ?? null }, 402);
  }

  const refId = verifyJson.data?.ref_id ? `ZP-${verifyJson.data.ref_id}` : authority;
  const now = new Date().toISOString();
  const nextStatus = row.order_status === "pending_payment" ? "queued" : row.order_status;

  await env.QUOTES_DB.prepare(
    `UPDATE orders SET payment_status = 'paid', payment_ref = ?, order_status = ?, updated_at = ? WHERE id = ?`
  )
    .bind(refId, nextStatus, now, row.id)
    .run();

  const updated = await env.QUOTES_DB.prepare(`SELECT * FROM orders WHERE id = ?`)
    .bind(row.id)
    .first<OrderRow>();

  if (request.method === "GET") {
    return Response.redirect(`${url.origin}/?order=${encodeURIComponent(row.id)}&paid=1#orders`, 302);
  }
  return jsonNoStore({
    verified: true,
    code,
    order: updated ? serializeOrder(updated, false) : null,
  });
}

async function handlePrinterWebhook(request: Request, env: Env): Promise<Response> {
  if (!env.QUOTES_DB) {
    return jsonNoStore({ error: "D1 database is not bound." }, 501);
  }
  if (!(await verifyPrinterWebhookRequest(request, env))) {
    return jsonNoStore({ error: "Unauthorized printer telemetry webhook." }, 401);
  }

  let body: {
    orderId?: string;
    event?: string;
    orderStatus?: string;
    printerId?: string;
    telemetryNote?: string;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return jsonNoStore({ error: "Malformed JSON body." }, 400);
  }

  const orderId = (body.orderId || "").trim().toUpperCase();
  if (!/^ORD-[A-F0-9]{6,16}$/i.test(orderId)) {
    return jsonNoStore({ error: "Invalid order ID." }, 400);
  }

  const eventMap: Record<string, string> = {
    started: "printing",
    printing: "printing",
    completed: "qc",
    finished: "qc",
    qc_passed: "shipped",
    shipped: "shipped",
  };
  const nextStatus =
    (body.orderStatus && ORDER_STAGES.has(body.orderStatus) ? body.orderStatus : "") ||
    (body.event ? eventMap[body.event.toLowerCase()] || "" : "");
  if (!ORDER_STAGES.has(nextStatus)) {
    return jsonNoStore({ error: "Unrecognized printer event or status." }, 400);
  }

  const existing = await env.QUOTES_DB.prepare(`SELECT * FROM orders WHERE id = ?`)
    .bind(orderId)
    .first<OrderRow>();
  if (!existing) {
    return jsonNoStore({ error: "Order not found." }, 404);
  }

  const now = new Date().toISOString();
  const nextNotes = body.telemetryNote
    ? `${existing.notes ? `${existing.notes} | ` : ""}${body.telemetryNote.slice(0, 120)}`.slice(0, 300)
    : existing.notes;
  const nextPrinter =
    typeof body.printerId === "string" && body.printerId.trim()
      ? body.printerId.trim().slice(0, 32)
      : existing.printer_id;

  await env.QUOTES_DB.prepare(
    `UPDATE orders SET order_status = ?, printer_id = ?, notes = ?, updated_at = ? WHERE id = ?`
  )
    .bind(nextStatus, nextPrinter, nextNotes, now, orderId)
    .run();

  const updated = await env.QUOTES_DB.prepare(`SELECT * FROM orders WHERE id = ?`)
    .bind(orderId)
    .first<OrderRow>();
  return jsonNoStore({ order: updated ? serializeOrder(updated, false) : null });
}

async function proxyToSlicerBackend(request: Request, url: URL, env: Env): Promise<Response> {
  if (!env.BACKEND_ORIGIN) {
    return jsonNoStore({ error: "Slicer backend is not configured." }, 503);
  }

  const backend = new URL(env.BACKEND_ORIGIN);
  backend.pathname = url.pathname;
  backend.search = url.search;

  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("origin");

  try {
    const response = await fetch(
      new Request(backend.toString(), {
        method: request.method,
        headers,
        body:
          request.method === "GET" || request.method === "HEAD"
            ? undefined
            : request.body,
        redirect: "manual",
      })
    );

    const output = new Response(response.body, response);
    output.headers.set("Cache-Control", "no-store");
    return output;
  } catch (err) {
    console.error(
      JSON.stringify({
        message: "slicer backend proxy failed",
        path: url.pathname,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return jsonNoStore({ error: "Slicer backend is unavailable." }, 502);
  }
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/capabilities" && request.method === "GET") {
        return await handleCapabilities(env);
      }

      if (url.pathname === "/api/quotes" && request.method === "POST") {
        const rl = await checkEdgeRateLimit(request, env, "quotes", 30, 60);
        if (!rl.allowed) {
          return Response.json(
            { error: "Too many quote requests." },
            { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
          );
        }
        return await handleCreateQuote(request, env);
      }

      if (url.pathname.startsWith("/api/quotes/") && request.method === "GET") {
        const quoteId = decodeURIComponent(url.pathname.slice("/api/quotes/".length));
        return await handleGetQuote(quoteId, env);
      }

      if (
        url.pathname === "/api/models/dedup" &&
        (request.method === "POST" || request.method === "HEAD")
      ) {
        return await handleDedupModelUpload(request, env);
      }

      if (url.pathname === "/api/orders" && request.method === "POST") {
        const rl = await checkEdgeRateLimit(request, env, "orders", 15, 60);
        if (!rl.allowed) {
          return Response.json(
            { error: "Too many order requests." },
            { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
          );
        }
        return await handleCreateOrder(request, env);
      }

      if (url.pathname === "/api/orders" && request.method === "GET") {
        return await handleListOrders(request, env);
      }

      if (url.pathname.startsWith("/api/orders/")) {
        const rest = url.pathname.slice("/api/orders/".length);
        if (rest.endsWith("/pay") && request.method === "POST") {
          const orderId = decodeURIComponent(rest.slice(0, -"/pay".length));
          return await handlePayOrder(orderId, request, env);
        }
        if (rest.endsWith("/status") && request.method === "PATCH") {
          const orderId = decodeURIComponent(rest.slice(0, -"/status".length));
          return await handleUpdateOrderStatus(orderId, request, env);
        }
        if (!rest.includes("/") && request.method === "GET") {
          return await handleGetOrder(decodeURIComponent(rest), request, env);
        }
      }

      if (url.pathname === "/api/webhooks/stripe" && request.method === "POST") {
        return await handleStripeWebhook(request, env);
      }

      if (
        url.pathname === "/api/webhooks/zarinpal" &&
        (request.method === "GET" || request.method === "POST")
      ) {
        return await handleZarinpalWebhook(request, url, env);
      }

      if (url.pathname === "/api/webhooks/printer" && request.method === "POST") {
        return await handlePrinterWebhook(request, env);
      }

      if (
        (url.pathname === "/api/slice" || url.pathname === "/api/slice/jobs") &&
        request.method === "POST"
      ) {
        const rl = await checkEdgeRateLimit(request, env, "slice", 20, 60);
        if (!rl.allowed) {
          return Response.json(
            { error: "Slicing rate limit exceeded." },
            { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
          );
        }
      }

      if (isSlicerProxyRoute(url.pathname) || url.pathname.startsWith("/api/")) {
        return await proxyToSlicerBackend(request, url, env);
      }

      return await env.ASSETS.fetch(request);
    } catch (err) {
      console.error(
        JSON.stringify({
          message: "unhandled worker error",
          method: request.method,
          path: url.pathname,
          error: err instanceof Error ? err.message : String(err),
        })
      );
      return jsonNoStore({ error: "Internal server error." }, 500);
    }
  },
};
