-- Cloudflare D1 schema for persistent commercial quotations & order fulfillment
CREATE TABLE IF NOT EXISTS quotes (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  currency TEXT NOT NULL,
  lang TEXT NOT NULL DEFAULT 'fa',
  model_name TEXT NOT NULL,
  model_sha256 TEXT,
  r2_key TEXT,
  total REAL NOT NULL,
  quote_json TEXT NOT NULL,
  expires_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_quotes_created_at ON quotes(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_quotes_sha256 ON quotes(model_sha256);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  tracking_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  quote_id TEXT,
  customer_name TEXT NOT NULL,
  customer_email TEXT,
  customer_phone TEXT,
  shipping_address TEXT,
  currency TEXT NOT NULL,
  lang TEXT NOT NULL DEFAULT 'fa',
  printer_id TEXT NOT NULL,
  payment_gateway TEXT NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'unpaid',
  payment_ref TEXT,
  order_status TEXT NOT NULL DEFAULT 'pending_payment',
  items_json TEXT NOT NULL,
  total REAL NOT NULL,
  notes TEXT
);

CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(order_status);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
