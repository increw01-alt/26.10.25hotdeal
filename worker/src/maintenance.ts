import type { Env } from "./types";

export type Medians = Record<string, { votes: number; comments: number }>;
// Seven-day ranking baselines need less frequent refresh than live votes/status.
// Live scores still update every minute; only normalization is cached 30 minutes.
export const MEDIANS_TTL_MS = 30 * 60000;
// Keep seven-day normalization, but return one row per source instead of
// decoding and sorting thousands of post rows in every Worker invocation.
export const MEDIANS_SQL = `WITH ranked AS (
  SELECT source, votes, comments,
    ROW_NUMBER() OVER (PARTITION BY source ORDER BY votes) AS vr,
    ROW_NUMBER() OVER (PARTITION BY source ORDER BY comments) AS cr,
    COUNT(*) OVER (PARTITION BY source) AS n
  FROM deal_posts WHERE first_seen >= ?
)
SELECT source,
  MAX(1, AVG(CASE WHEN vr IN ((n+1)/2, (n+2)/2) THEN votes END)) AS votes,
  MAX(1, AVG(CASE WHEN cr IN ((n+1)/2, (n+2)/2) THEN comments END)) AS comments
FROM ranked GROUP BY source`;

export async function loadMedians(env: Env, now: number): Promise<Medians> {
  const cached = await env.DB.prepare("SELECT value FROM runtime_cache WHERE key = 'medians' AND expires_at > ?").bind(now).first<{value: string}>();
  if (cached) return JSON.parse(cached.value) as Medians;
  const rows = (await env.DB.prepare(MEDIANS_SQL).bind(new Date(now - 7 * 86400000).toISOString()).all<{source: string; votes: number; comments: number}>()).results;
  const result = Object.fromEntries(rows.map(({source, votes, comments}) => [source, {votes, comments}]));
  await env.DB.prepare("INSERT INTO runtime_cache (key,value,expires_at) VALUES ('medians',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at")
    .bind(JSON.stringify(result), now + MEDIANS_TTL_MS).run();
  return result;
}

/** Cron and relay share one per-minute sweep. A failed sweep releases its lease. */
export async function maintainOnce(env: Env, now: number, task: () => Promise<void>): Promise<boolean> {
  const lease = crypto.randomUUID();
  const acquired = await env.DB.prepare(`INSERT INTO runtime_cache (key,value,expires_at) VALUES ('maintenance',?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at
    WHERE runtime_cache.expires_at <= ? RETURNING key`).bind(lease, now + 60000, now).first();
  if (!acquired) return false;
  try { await task(); } catch (error) {
    await env.DB.prepare("DELETE FROM runtime_cache WHERE key='maintenance' AND value=?").bind(lease).run();
    throw error;
  }
  return true;
}
