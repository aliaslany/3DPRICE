/// Minimal Worker runtime types matching optional commercial D1/R2 bindings & payment secrets.
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<{ success: boolean }>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
}

export interface R2ObjectHead {
  key: string;
  size: number;
}

export interface R2Bucket {
  head(key: string): Promise<R2ObjectHead | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | string,
    options?: { httpMetadata?: { contentType?: string } }
  ): Promise<unknown>;
}

export interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  ASSETS: Fetcher;
  BACKEND_ORIGIN?: string;
  QUOTES_DB?: D1Database;
  MODELS_BUCKET?: R2Bucket;
  ADMIN_TOKEN?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  ZARINPAL_MERCHANT_ID?: string;
  ZARINPAL_SANDBOX?: string;
  PRINTER_WEBHOOK_SECRET?: string;
}
