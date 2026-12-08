-- Cloudflare D1 schema for persistent commercial quotations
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
