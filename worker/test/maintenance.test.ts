import { it, expect } from "vitest";
// @ts-expect-error Node 22+ runtime provides sqlite; bundled type declarations target Node 20.
import { DatabaseSync } from "node:sqlite";
import { loadMedians, maintainOnce } from "../src/maintenance";
import { median } from "../src/score";
import type { Env } from "../src/types";

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE deal_posts(source TEXT,votes INTEGER,comments INTEGER,first_seen TEXT);
    CREATE TABLE runtime_cache(key TEXT PRIMARY KEY,value TEXT,expires_at INTEGER);`);
  let aggregateReads = 0;
  const env = { DB: { prepare(sql: string) {
    if (sql.startsWith("WITH ranked")) aggregateReads++;
    let values: unknown[] = [];
    const stmt = {
      bind(...args: unknown[]) { values = args; return stmt; },
      async first() { return db.prepare(sql).get(...values as any[]) ?? null; },
      async all() { return {results: db.prepare(sql).all(...values as any[])}; },
      async run() { return db.prepare(sql).run(...values as any[]); },
    };
    return stmt;
  } } } as unknown as Env;
  return { db, env, reads: () => aggregateReads };
}

it("SQL normalization matches the old median for odd/even/zero values; excludes old rows", async () => {
  const {db, env} = fixture(), now = Date.parse("2026-11-30T03:00:00Z");
  const insert = db.prepare("INSERT INTO deal_posts VALUES (?,?,?,?)");
  const samples = {a: [0,1,2,9], b: [0,9,2], c: [0,0]};
  for (const [source, values] of Object.entries(samples)) {
    values.forEach(v => insert.run(source,v,v * 2,new Date(now).toISOString()));
    insert.run(source,999,999,"2026-01-01T00:00:00Z");
  }
  const actual = await loadMedians(env,now);
  for (const [source, values] of Object.entries(samples)) expect(actual[source]).toEqual({votes:Math.max(1,median(values)),comments:Math.max(1,median(values.map(v=>v*2)))});
  db.close();
});

it("aggregate cache survives a new caller, expires at five minutes and keeps empty sources valid", async () => {
  const {db, env, reads} = fixture();
  expect(await loadMedians(env,1000000000)).toEqual({});
  await loadMedians(env,1000299999); expect(reads()).toBe(1);
  await loadMedians(env,1000300000); expect(reads()).toBe(2);
  db.close();
});

it("relay and cron run one sweep per minute; failed sweep can retry without masking errors", async () => {
  const {db, env} = fixture(); let runs = 0;
  const task = async () => {runs++;};
  expect(await maintainOnce(env,100000,task)).toBe(true);
  expect(await maintainOnce(env,159999,task)).toBe(false);
  expect(runs).toBe(1);
  await expect(maintainOnce(env,160000,async () => {throw Error("D1 unavailable");})).rejects.toThrow("D1 unavailable");
  expect(await maintainOnce(env,160001,task)).toBe(true);
  expect(runs).toBe(2); db.close();
});
