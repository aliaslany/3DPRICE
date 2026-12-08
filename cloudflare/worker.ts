import type { Env, ExecutionContext } from "./env";

const MAX_QUOTE_JSON_BYTES = 131_072; // 128 KB bounded quote payload
const MAX_MODEL_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB max STL/OBJ/3MF upload
const ALLOWED_EXTS = new Set(["stl", "obj", "3mf"]);

const isSlicerProxyRoute = (pathname: string) =>
  pathname === "/api/slice" || pathname === "/health";

function generateQuoteId(): string {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `Q-${hex}`;
}

function jsonNoStore(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

async function handleCapabilities(env: Env): Promise<Response> {
  return jsonNoStore({
    ok: true,
    persistence: Boolean(env.QUOTES_DB),
    storage: Boolean(env.MODELS_BUCKET),
    slicerConfigured: Boolean(env.BACKEND_ORIGIN),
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

  const id = generateQuoteId();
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
