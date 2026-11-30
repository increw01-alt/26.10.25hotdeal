import type { RawPost } from "./types";

export const INGEST_BATCH_SIZE = 3;
export async function sendBatches(posts: RawPost[], metadata: Record<string, unknown>, send: (body: unknown) => Promise<Record<string, number | boolean>>) {
  const totals = {parsed: 0, newDeals: 0, received: 0, queued: 0, skipped: 0, products: 0};
  for (let i = 0; i < posts.length; i += INGEST_BATCH_SIZE) {
    const batch = posts.slice(i, i + INGEST_BATCH_SIZE);
    const result = await send({stage: "chunk", posts: batch});
    if (!result.ok || result.received !== batch.length) throw Error("incomplete ingestion batch");
    for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += Number(result[key] ?? 0);
  }
  // Do not advance source freshness if any earlier chunk failed.
  const result = await send({stage: "complete", posts: [], totals, ...metadata});
  if (!result.ok) throw Error("ingestion finalization failed");
  return {...totals, ...result};
}
