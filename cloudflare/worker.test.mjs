import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";

// Expects WORKER_BUNDLE env path or defaults to ./dist-test/worker.mjs (built by CI / verification command)
const bundlePath = process.env.WORKER_BUNDLE || "./dist-test/worker.mjs";
const { default: worker } = await import(new URL(bundlePath, import.meta.url).href);

function createMockD1() {
  const quotes = new Map();
  const orders = new Map();
  const rateLimits = new Map();

  return {
    quotes,
    orders,
    rateLimits,
    prepare(sql) {
      let bound = [];
      const stmt = {
        bind(...vals) {
          bound = vals;
          return stmt;
        },
        async first() {
          if (sql.includes("FROM quotes WHERE id = ?")) {
            return quotes.get(bound[0]) || null;
          }
          if (sql.includes("FROM orders WHERE id = ?")) {
            return orders.get(bound[0]) || null;
          }
          if (sql.includes("FROM orders WHERE payment_ref = ?")) {
            for (const row of orders.values()) {
              if (row.payment_ref === bound[0]) return row;
            }
            return null;
          }
          if (sql.includes("FROM rate_limits WHERE key = ?")) {
            return rateLimits.get(bound[0]) || null;
          }
          return null;
        },
        async all() {
          if (sql.includes("FROM orders ORDER BY created_at DESC")) {
            const results = Array.from(orders.values()).sort((a, b) =>
              b.created_at.localeCompare(a.created_at)
            );
            return { results };
          }
          return { results: [] };
        },
        async run() {
          if (sql.startsWith("INSERT INTO quotes")) {
            quotes.set(bound[0], {
              id: bound[0],
              created_at: bound[1],
              currency: bound[2],
              lang: bound[3],
              model_name: bound[4],
              model_sha256: bound[5],
              total: bound[6],
              quote_json: bound[7],
              expires_at: bound[8],
            });
          } else if (sql.startsWith("INSERT INTO orders")) {
            orders.set(bound[0], {
              id: bound[0],
              tracking_token: bound[1],
              created_at: bound[2],
              updated_at: bound[3],
              quote_id: bound[4],
              customer_name: bound[5],
              customer_email: bound[6],
              customer_phone: bound[7],
              shipping_address: bound[8],
              currency: bound[9],
              lang: bound[10],
              printer_id: bound[11],
              payment_gateway: bound[12],
              payment_status: "unpaid",
              payment_ref: bound[13],
              order_status: "pending_payment",
              items_json: bound[14],
              total: bound[15],
              notes: bound[16],
            });
          } else if (sql.includes("UPDATE orders SET payment_status = 'paid'")) {
            const id = bound[bound.length - 1];
            const row = orders.get(id);
            if (row) {
              row.payment_status = "paid";
              row.payment_ref = bound[0];
              if (sql.includes("order_status = ?")) {
                row.order_status = bound[1];
                row.updated_at = bound[2];
              } else {
                if (row.order_status === "pending_payment") {
                  row.order_status = "queued";
                }
                row.updated_at = bound[1];
              }
            }
          } else if (sql.includes("UPDATE orders SET order_status = ?, printer_id = ?, notes = ?")) {
            const row = orders.get(bound[4]);
            if (row) {
              row.order_status = bound[0];
              row.printer_id = bound[1];
              row.notes = bound[2];
              row.updated_at = bound[3];
            }
          } else if (sql.includes("UPDATE orders SET order_status = ?, updated_at = ?")) {
            const row = orders.get(bound[2]);
            if (row) {
              row.order_status = bound[0];
              row.updated_at = bound[1];
            }
          } else if (sql.startsWith("INSERT INTO rate_limits")) {
            rateLimits.set(bound[0], {
              key: bound[0],
              window_start: bound[1],
              count: 1,
            });
          } else if (sql.startsWith("UPDATE rate_limits SET count = count + 1")) {
            const prev = rateLimits.get(bound[0]);
            if (prev) prev.count += 1;
          }
          return { success: true };
        },
      };
      return stmt;
    },
  };
}

function makeEnv(overrides = {}) {
  const r2Objects = new Map();
  return {
    ASSETS: {
      async fetch() {
        return new Response("SPA OK", { status: 200 });
      },
    },
    QUOTES_DB: createMockD1(),
    MODELS_BUCKET: {
      async head(k) {
        return r2Objects.get(k) || null;
      },
      async put(k, v) {
        const size = typeof v === "string" ? v.length : v.byteLength || 10;
        r2Objects.set(k, { key: k, size });
      },
    },
    ADMIN_TOKEN: "test-admin-secret",
    STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
    ZARINPAL_MERCHANT_ID: "00000000-0000-0000-0000-000000000000",
    ...overrides,
  };
}

const dummyCtx = { waitUntil() {} };

describe("Cloudflare Worker runtime tests", () => {
  it("reports capabilities accurately", async () => {
    const env = makeEnv();
    const res = await worker.fetch(
      new Request("https://printcost.example.com/api/capabilities"),
      env,
      dummyCtx
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.persistence, true);
    assert.equal(data.orders, true);
    assert.equal(data.gateways.zarinpal, true);
  });

  it("creates, authenticates, verifies Stripe webhook, and advances order", async () => {
    const env = makeEnv();

    const createRes = await worker.fetch(
      new Request("https://printcost.example.com/api/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "cf-connecting-ip": "1.2.3.4",
        },
        body: JSON.stringify({
          customerName: "Sara Nik",
          currency: "USD",
          printerId: "large_fdm_350",
          paymentGateway: "stripe",
          total: 84.5,
          items: [{ modelName: "gear.stl", quantity: 2, total: 84.5 }],
        }),
      }),
      env,
      dummyCtx
    );
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const orderId = created.order.id;
    const token = created.order.trackingToken;
    assert.match(orderId, /^ORD-/);
    assert.ok(token);

    // Without token or admin header -> 403
    const deniedRes = await worker.fetch(
      new Request(`https://printcost.example.com/api/orders/${orderId}`),
      env,
      dummyCtx
    );
    assert.equal(deniedRes.status, 403);

    // With tracking token -> 200
    const getRes = await worker.fetch(
      new Request(`https://printcost.example.com/api/orders/${orderId}?token=${token}`),
      env,
      dummyCtx
    );
    assert.equal(getRes.status, 200);

    // Invalid Stripe signature -> 401
    const payload = JSON.stringify({
      type: "checkout.session.completed",
      data: { object: { id: "cs_test_123", metadata: { order_id: orderId } } },
    });
    const badSigRes = await worker.fetch(
      new Request("https://printcost.example.com/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": "t=1700000000,v1=deadbeef" },
        body: payload,
      }),
      env,
      dummyCtx
    );
    assert.equal(badSigRes.status, 401);

    // Valid Stripe HMAC-SHA256 webhook -> marks paid + queued
    const ts = "1700000000";
    const sig = crypto
      .createHmac("sha256", env.STRIPE_WEBHOOK_SECRET)
      .update(`${ts}.${payload}`)
      .digest("hex");
    const goodHook = await worker.fetch(
      new Request("https://printcost.example.com/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": `t=${ts},v1=${sig}` },
        body: payload,
      }),
      env,
      dummyCtx
    );
    assert.equal(goodHook.status, 200);

    const afterPaid = await worker.fetch(
      new Request(`https://printcost.example.com/api/orders/${orderId}?token=${token}`),
      env,
      dummyCtx
    );
    const paidBody = await afterPaid.json();
    assert.equal(paidBody.order.paymentStatus, "paid");
    assert.equal(paidBody.order.orderStatus, "queued");
    assert.equal(paidBody.order.paymentRef, "cs_test_123");

    // Printer webhook advances order without full admin UI
    const printerHook = await worker.fetch(
      new Request("https://printcost.example.com/api/webhooks/printer", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-admin-token": "test-admin-secret",
        },
        body: JSON.stringify({
          orderId,
          event: "completed",
          telemetryNote: "OctoPrint finished cleanly",
        }),
      }),
      env,
      dummyCtx
    );
    assert.equal(printerHook.status, 200);
    const printerData = await printerHook.json();
    assert.equal(printerData.order.orderStatus, "qc");
  });

  it("initiates and verifies Zarinpal v4 IRR callback", async () => {
    const env = makeEnv();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      const target = String(url);
      if (target.includes("/pg/v4/payment/request.json")) {
        const body = JSON.parse(opts.body);
        assert.equal(body.amount, 2_500_000 * 10); // Toman -> IRR Rials
        return new Response(
          JSON.stringify({ data: { code: 100, authority: "A00000000000000000000000000999" } }),
          { status: 200 }
        );
      }
      if (target.includes("/pg/v4/payment/verify.json")) {
        return new Response(
          JSON.stringify({ data: { code: 100, ref_id: 77889911 } }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected upstream fetch: ${target}`);
    };

    try {
      const createRes = await worker.fetch(
        new Request("https://printcost.example.com/api/orders", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "cf-connecting-ip": "9.8.7.6",
          },
          body: JSON.stringify({
            customerName: "کارگاه پارس",
            currency: "IRR",
            printerId: "generic_fdm_220",
            paymentGateway: "zarinpal",
            total: 2_500_000,
            items: [{ modelName: "bracket.stl", quantity: 1, total: 2_500_000 }],
          }),
        }),
        env,
        dummyCtx
      );
      assert.equal(createRes.status, 201);
      const { order, checkoutUrl } = await createRes.json();
      assert.match(checkoutUrl, /StartPay\/A00000000000000000000000000999/);

      const cbRes = await worker.fetch(
        new Request(
          `https://printcost.example.com/api/webhooks/zarinpal?Authority=A00000000000000000000000000999&Status=OK&order=${order.id}`
        ),
        env,
        dummyCtx
      );
      assert.equal(cbRes.status, 302);
      assert.match(cbRes.headers.get("location"), /paid=1#orders$/);

      const saved = await env.QUOTES_DB.orders.get(order.id);
      assert.equal(saved.payment_status, "paid");
      assert.equal(saved.payment_ref, "ZP-77889911");
      assert.equal(saved.order_status, "queued");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("enforces edge rate limits on order creation", async () => {
    const env = makeEnv();
    for (let i = 0; i < 15; i++) {
      const r = await worker.fetch(
        new Request("https://printcost.example.com/api/orders", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "cf-connecting-ip": "5.5.5.5",
          },
          body: JSON.stringify({ customerName: `Buyer ${i}`, total: 100 }),
        }),
        env,
        dummyCtx
      );
      assert.equal(r.status, 201);
    }
    const blocked = await worker.fetch(
      new Request("https://printcost.example.com/api/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "cf-connecting-ip": "5.5.5.5",
        },
        body: JSON.stringify({ customerName: "Too Fast", total: 100 }),
      }),
      env,
      dummyCtx
    );
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers.get("retry-after"));
  });
});
