-- Derived aggregates only. Original deals/posts/prices are preserved.
CREATE TABLE IF NOT EXISTS runtime_cache (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
