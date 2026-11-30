import type { Env } from "./types";
import { num, BRANDS, MERCHANTS } from "./config";
import { isoWeekKST } from "./dedupe";
import { buildIngestCtx, finalizeRun, ingestPosts, runCollection, recordRelayRun } from "./collect";
import { fetchRaw } from "./fetchers/http";
import { fetchSource } from "./fetchers";
import { enabledSources, cronSources, relaySources, SOURCES } from "./config";
import type { RawPost } from "./types";
import { merchantFromShopUrl, sanitizeDetailResults } from "./detail";
import { applyDetails, pendingDetails } from "./detail-store";

/**
 * 공개 피드 API (D-04). 외부 사이트(모두의시세·협회 등)가 가져다 쓰는 엔드포인트.
 *  GET /api/deals.json?limit=50&offset=0&kind=all|gift|product&status=live&brand=cultureland&merchant=coupang&category=gift
 *      kind 기본값은 all(상품권 + 일반 핫딜, D-18). limit 상한 500, 응답의 has_more 가 true 면 offset 을 올려 이어 받는다.
 *  GET /api/brands/{slug}.json      (상품권 브랜드)
 *  GET /api/weekly/{YYYY-Www}.json  (상품권만)
 *  GET /api/deals/{id}.json
 *  GET /api/status.json   (가드·소스 상태, 사이트 배너용)
 *  GET /health
 */
export async function handleApi(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  // 개발용 주입: wrangler dev --var DEV_INGEST:true 일 때만. 네트워크 없이 파서·병합·API를 검증한다.
  if (path === "/__dev/ingest" && req.method === "POST") {
    if (env.DEV_INGEST !== "true") return json({ error: "disabled" }, 403);
    const posts = (await req.json()) as RawPost[];
    const ctx = await buildIngestCtx(env);
    const r = await ingestPosts(env, posts, ctx);
    await finalizeRun(env);
    return json({ ok: true, ...r }, 200, env, 0);
  }
  // 관리용 진단 엔드포인트. secret ADMIN_TOKEN 과 x-admin-token 헤더가 일치할 때만 동작.
  if (path.startsWith("/__admin/")) {
    // 토큰 비교: 파이프 입력(`"pw" | wrangler secret put`)으로 끝에 줄바꿈이 붙는 경우를 감안해 양쪽 trim
    const expected = (env.ADMIN_TOKEN ?? "").trim();
    const given = (req.headers.get("x-admin-token") ?? url.searchParams.get("token") ?? "").trim();
    if (!expected || given !== expected) return json({ error: "forbidden", hint: expected ? "x-admin-token header mismatch" : "ADMIN_TOKEN secret not set" }, 403);
    try { return await handleAdmin(req, path, url, env); } catch (e) { return json({ error: (e as Error).message }, 500); }
  }
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);

  try {
    if (path === "/health") return json({ ok: true, time: new Date().toISOString() });
    if (path === "/api/status.json") return json(await statusPayload(env), 200, env, 60);
    if (path === "/api/deals.json") return json(await dealsPayload(env, url.searchParams), 200, env);
    let m: RegExpMatchArray | null;
    if ((m = path.match(/^\/api\/brands\/([a-z0-9_-]+)\.json$/))) {
      if (!BRANDS.some((b) => b.slug === m![1])) return json({ error: "unknown brand" }, 404);
      const p = new URLSearchParams(url.searchParams); p.set("brand", m[1]);
      return json(await dealsPayload(env, p), 200, env);
    }
    if ((m = path.match(/^\/api\/weekly\/(\d{4}-W\d{2})\.json$/))) return json(await weeklyPayload(env, m[1]), 200, env, 3600);
    if ((m = path.match(/^\/api\/deals\/([a-f0-9]{16})\.json$/))) {
      const d = await dealDetail(env, m[1]);
      return d ? json(d, 200, env) : json({ error: "not found" }, 404);
    }
    if (path === "/api/brands.json") return json({ brands: BRANDS.map(({ slug, name, category }) => ({ slug, name, category })) }, 200, env, 86400);
    return json({ error: "not found", docs: `${env.SITE_URL}/open-data/` }, 404);
  } catch (e) {
    console.error("[api]", (e as Error).message);
    return json({ error: "internal" }, 500);
  }
}

const DEAL_COLUMNS = `id, iso_week, brand, merchant, category, title, face_value, sale_price, discount_rate,
  card_issuers, card_benefit, limit_per_person, payment_note, valid_until, buy_rate, rate_gap, rate_source,
  deal_url, is_affiliate, affiliate_url, status, score, votes_total, comments_total, first_seen, last_seen, ended_at,
  kind, product_name, merchant_raw, price_kind, price_text, shipping, product_category, shop_url, image_url,
  (SELECT GROUP_CONCAT(DISTINCT p.source) FROM deal_posts p WHERE p.deal_id = deals.id) AS sources`;

export const MAX_LIMIT = 500;

export function rowToDeal(r: Record<string, unknown>) {
  const kind = r.kind === "product" ? "product" : "gift"; // 옛 행·옛 사본에는 kind 가 없다 → 상품권
  const b = BRANDS.find((x) => x.slug === r.brand);
  // 제목에 판매처가 없던 딜은 쇼핑몰 주소의 도메인으로 채운다(D-22 이전에 저장된 행 포함)
  const merchant = (r.merchant as string | null) ?? (typeof r.shop_url === "string" ? merchantFromShopUrl(r.shop_url) : null);
  const merchantName = MERCHANTS.find((m) => m.slug === merchant)?.name;
  return {
    ...r,
    merchant,
    kind,
    brand_name: kind === "product" ? null : (b?.name ?? r.brand),
    // 일반 딜은 사전에 없는 판매처를 merchant_raw 로 따로 준다
    merchant_name: kind === "product" ? (merchantName ?? null) : (merchantName ?? merchant ?? null),
    card_issuers: safeJson(r.card_issuers as string, []),
    sources: typeof r.sources === "string" && r.sources ? r.sources.split(",") : [],
    is_affiliate: !!r.is_affiliate,
    // 제휴 미사용(D-05) 시 affiliate_url은 노출하지 않음
    affiliate_url: r.is_affiliate ? r.affiliate_url : undefined,
  };
}

/** /api/deals.json 의 쿼리 → SQL. has_more 를 알려고 limit 보다 한 건 더 읽는다 */
export function buildDealsQuery(q: URLSearchParams): { sql: string; binds: unknown[]; limit: number; offset: number } {
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(q.get("limit") ?? 50)) || 50));
  const offset = Math.max(0, Math.floor(Number(q.get("offset") ?? 0)) || 0);
  const status = q.get("status") ?? "active"; // active = live+ending
  const kind = q.get("kind");
  const where: string[] = []; const binds: unknown[] = [];
  // "!= 'ended'" 가 아니라 IN 으로 써야 (status, score)·(kind, status, score) 인덱스를 탄다. 종료 딜은 계속 쌓인다.
  if (status === "active") where.push("status IN ('live','ending')");
  else if (["live", "ending", "ended"].includes(status)) { where.push("status = ?"); binds.push(status); }
  if (kind === "gift" || kind === "product") { where.push("kind = ?"); binds.push(kind); }
  if (q.get("brand")) { where.push("brand = ?"); binds.push(q.get("brand")); }
  if (q.get("merchant")) { where.push("merchant = ?"); binds.push(q.get("merchant")); }
  if (q.get("category")) { where.push("category = ?"); binds.push(q.get("category")); }
  if (q.get("week")) { where.push("iso_week = ?"); binds.push(q.get("week")); }
  const sort = q.get("sort") === "recent" ? "first_seen DESC" : q.get("sort") === "discount" ? "discount_rate DESC NULLS LAST" : "score DESC";
  const sql = `SELECT ${DEAL_COLUMNS} FROM deals ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${sort}, id LIMIT ? OFFSET ?`;
  return { sql, binds: [...binds, limit + 1, offset], limit, offset };
}

async function dealsPayload(env: Env, q: URLSearchParams) {
  const { sql, binds, limit, offset } = buildDealsQuery(q);
  const all = (await env.DB.prepare(sql).bind(...binds).all<Record<string, unknown>>()).results;
  const rows = all.slice(0, limit);
  const last = await env.DB.prepare("SELECT ran_at FROM run_log ORDER BY id DESC LIMIT 1").first<{ ran_at: string }>();
  return {
    source: { name: env.SITE_NAME, url: env.SITE_URL, terms: `${env.SITE_URL}/open-data/` },
    generated_at: new Date().toISOString(),
    last_updated: last?.ran_at ?? null,
    week: isoWeekKST(),
    count: rows.length,
    offset,
    has_more: all.length > limit,
    deals: rows.map(rowToDeal),
  };
}

async function weeklyPayload(env: Env, week: string) {
  // 주간 비교는 상품권 기능이다(일반 딜은 넣지 않는다)
  const rows = (await env.DB.prepare(`SELECT ${DEAL_COLUMNS} FROM deals WHERE iso_week = ? AND kind != 'product' ORDER BY brand, discount_rate DESC`).bind(week).all<Record<string, unknown>>()).results;
  const byBrand: Record<string, unknown[]> = {};
  for (const r of rows) (byBrand[r.brand as string] ??= []).push(rowToDeal(r));
  return { source: { name: env.SITE_NAME, url: env.SITE_URL }, week, count: rows.length, brands: byBrand };
}

async function dealDetail(env: Env, id: string) {
  const deal = await env.DB.prepare(`SELECT ${DEAL_COLUMNS}, dedupe_key FROM deals WHERE id = ?`).bind(id).first<Record<string, unknown>>();
  if (!deal) return null;
  const posts = (await env.DB.prepare("SELECT source, post_url, title, posted_at, votes, comments, shop_url FROM deal_posts WHERE deal_id = ? ORDER BY first_seen").bind(id).all()).results;
  const prices = (await env.DB.prepare("SELECT date, sale_price, buy_rate, votes, comments FROM deal_prices WHERE deal_id = ? ORDER BY date").bind(id).all()).results;
  // 같은 조건(주차 제외)의 과거 딜: 반복 주차 표시용 (D-02)
  // 일반 딜은 과거 반복을 계산하지 않는다(상품권 기능).
  const baseKey = String(deal.dedupe_key).split("|").slice(0, 4).join("|") + "|";
  const history = deal.kind === "product" ? [] : (await env.DB.prepare("SELECT id, iso_week, sale_price, status, first_seen FROM deals WHERE dedupe_key LIKE ? AND id != ? ORDER BY iso_week DESC LIMIT 8").bind(baseKey + "%", id).all()).results;
  const { dedupe_key: _k, ...rest } = deal;
  return { source: { name: env.SITE_NAME, url: env.SITE_URL }, deal: rowToDeal(rest), posts, prices, history, repeat_weeks: history.length + 1 };
}

async function statusPayload(env: Env) {
  const last = await env.DB.prepare("SELECT ran_at, active_deals, guard_tripped FROM run_log ORDER BY id DESC LIMIT 1").first<{ ran_at: string; active_deals: number; guard_tripped: number }>();
  const sources = (await env.DB.prepare("SELECT source, consecutive_fail, paused_until, last_ok_at, last_item_count FROM source_state").all()).results;
  const relayRows = (await env.DB.prepare("SELECT source, last_at FROM relay_state").all<{ source: string; last_at: string }>().catch(() => ({ results: [] as { source: string; last_at: string }[] }))).results;
  const relay = relaySources().map((s) => {
    const row = relayRows.find((r) => r.source === s.slug);
    const ageMin = row ? (Date.now() - new Date(row.last_at).getTime()) / 60000 : null;
    return { source: s.slug, last_at: row?.last_at ?? null, stale: ageMin === null || ageMin > 10 };
  });
  const staleHours = num(env, "GUARD_STALE_HOURS", 2);
  const ageHours = last ? (Date.now() - new Date(last.ran_at).getTime()) / 3600000 : null;
  const kindRows = (await env.DB.prepare("SELECT kind, COUNT(*) AS c FROM deals WHERE status IN ('live','ending') GROUP BY kind").all<{ kind: string; c: number }>()).results;
  const countOf = (k: string) => kindRows.find((r) => r.kind === k)?.c ?? 0;
  return {
    last_updated: last?.ran_at ?? null,
    active_deals: last?.active_deals ?? 0,
    active_by_kind: { gift: countOf("gift"), product: countOf("product") },
    stale: ageHours === null || ageHours > staleHours,
    guard_tripped: !!last?.guard_tripped,
    sources,
    relay,
  };
}

function safeJson<T>(s: string, fallback: T): T { try { return JSON.parse(s) as T; } catch { return fallback; } }

function cors(): Record<string, string> {
  return { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "content-type" };
}

function json(body: unknown, status = 200, env?: Env, cacheSeconds?: number): Response {
  const maxAge = cacheSeconds ?? (env ? num(env, "FEED_CACHE_SECONDS", 900) : 0);
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": status === 200 ? `public, max-age=${maxAge}, s-maxage=${maxAge}` : "no-store", ...cors() },
  });
}


/**
 * /__admin/probe?url=…      Worker 관점에서 URL 요청 → 상태·헤더·본문 앞부분 (PC와 Worker 응답 차이 확인용)
 * /__admin/fetch?source=…   해당 소스의 fetcher 실행 → 파싱된 글 목록 (파서 점검용)
 * /__admin/run              수집 1회 즉시 실행 → 요약
 * /__admin/sources          source_state 전체(last_error 포함)
 * /__admin/queue            parse_queue 미해결 건
 */
async function handleAdmin(req: Request, path: string, url: URL, env: Env): Promise<Response> {
  const nocache = (b: unknown, status = 200) => json(b, status, env, 0);
  const readJson = async (_u: URL) => { if (req.method !== "POST") return null; try { return await req.json(); } catch { return null; } };
  if (path === "/__admin/probe") {
    const target = url.searchParams.get("url") ?? "";
    if (!/^https?:\/\//.test(target)) return nocache({ error: "url 파라미터 필요" }, 400);
    // 옵션: ua=bot|feed, h=Header:Value (여러 개 가능, 예: h=Referer:https://www.ppomppu.co.kr/)
    const headers: Record<string, string> = {};
    for (const h of url.searchParams.getAll("h")) { const i = h.indexOf(":"); if (i > 0) headers[h.slice(0, i).trim()] = h.slice(i + 1).trim(); }
    const r = await fetchRaw(env, target, { accept: url.searchParams.get("accept") ?? "application/rss+xml, application/xml, text/html, */*", ua: url.searchParams.get("ua") ?? undefined, headers });
    return nocache({ url: target, ua: url.searchParams.get("ua") ?? "bot", headers, status: r.status, contentType: r.contentType, bytes: r.bytes, ms: r.ms, finalUrl: r.finalUrl,
      items: (r.text.match(/<item\b/gi) ?? []).length, kind: /<rss|<feed|<rdf/i.test(r.text.slice(0, 500)) ? "feed" : /<html/i.test(r.text.slice(0, 500)) ? "html" : "other",
      botwall: /cf-browser-verification|challenge-platform|captcha|Just a moment|접근이 차단|비정상적인 접근/i.test(r.text),
      head: r.text.slice(0, Number(url.searchParams.get("n") ?? 1500)) });
  }
  if (path === "/__admin/fetch") {
    const slug = url.searchParams.get("source") ?? "";
    const src = SOURCES.find((s) => s.slug === slug);
    if (!src) return nocache({ error: "unknown source", available: SOURCES.map((s) => s.slug) }, 400);
    const started = Date.now();
    try {
      const posts = await fetchSource(env, src);
      return nocache({ source: slug, ms: Date.now() - started, count: posts.length, posts: posts.slice(0, Number(url.searchParams.get("n") ?? 20)) });
    } catch (e) { return nocache({ source: slug, ms: Date.now() - started, error: (e as Error).message }); }
  }
  if (path === "/__admin/ingest-batch") {
    const body = await readJson(url) as {stage?: string; posts?: RawPost[]; counts?: Record<string,number>; errors?: Record<string,string>; totals?: {parsed:number; newDeals:number; received:number}; relay?: {host?:string}} | null;
    if (!body || !Array.isArray(body.posts)) return nocache({error:"invalid batch"},400);
    if (body.stage === "chunk") {
      if (body.posts.length > 5 || body.posts.some(p=>!p || typeof p.source!=="string" || typeof p.postId!=="string" || typeof p.url!=="string" || typeof p.title!=="string")) return nocache({error:"invalid batch"},400);
      const r = await ingestPosts(env,body.posts,await buildIngestCtx(env));
      return nocache({ok:true,received:body.posts.length,...r});
    }
    if (body.stage !== "complete" || body.posts.length || !body.totals || ![body.totals.parsed,body.totals.newDeals,body.totals.received].every(n=>Number.isInteger(n)&&n>=0&&n<=2000)) return nocache({error:"invalid completion"},400);
    // Existing minute Cron owns the global sweep. Do not combine source
    // finalization and every deal's score computation in a single HTTP budget.
    const summary = await recordRelayRun(env,{counts:body.counts??{},errors:body.errors??{},...body.totals,host:typeof body.relay?.host==="string"?body.relay.host.slice(0,60):undefined});
    return nocache({ok:true,...summary});
  }
  if (path === "/__admin/ingest") {
    // 중계 수집기(dist/relay.mjs)가 보낸 원본 글 목록을 받아 Worker 파이프라인에 넣는다.
    const body = (await readJson(url)) as { posts?: RawPost[]; errors?: Record<string, string>; counts?: Record<string, number>; relay?: unknown } | null;
    if (!body || !Array.isArray(body.posts)) return nocache({ error: "body.posts 배열 필요" }, 400);
    const posts = body.posts.filter((p) => p && typeof p.source === "string" && typeof p.postId === "string" && typeof p.url === "string" && typeof p.title === "string").slice(0, 2000);
    const ctx = await buildIngestCtx(env);
    const r = await ingestPosts(env, posts, ctx);
    await finalizeRun(env);
    const host = typeof (body.relay as { host?: unknown } | undefined)?.host === "string" ? String((body.relay as { host: string }).host).slice(0, 60) : undefined;
    const summary = await recordRelayRun(env, { counts: body.counts ?? {}, errors: body.errors ?? {}, parsed: r.parsed, newDeals: r.newDeals, received: posts.length, host });
    return nocache({ ok: true, received: posts.length, ...r, ...summary });
  }
  if (path === "/__admin/pending-details") {
    // 중계가 상세(쇼핑몰 주소·대표 이미지)를 가져올 글 목록 (D-22)
    return nocache({ posts: await pendingDetails(env, Number(url.searchParams.get("limit") ?? 0) || undefined) });
  }
  if (path === "/__admin/details") {
    const body = (await readJson(url)) as { results?: unknown } | null;
    if (!body || !Array.isArray(body.results)) return nocache({ error: "body.results 배열 필요" }, 400);
    return nocache({ ok: true, ...(await applyDetails(env, sanitizeDetailResults(body.results))) });
  }
  if (path === "/__admin/run") {
    const started = Date.now();
    const s = await runCollection(env);
    return nocache({ ...s, ms: Date.now() - started, cron: cronSources(env).map((x) => x.slug), relay_only: relaySources().map((x) => x.slug) });
  }
  if (path === "/__admin/reset") {
    // 서킷 브레이커 해제: ?source=ppomppu 또는 전체
    const slug = url.searchParams.get("source");
    const r = slug
      ? await env.DB.prepare("UPDATE source_state SET consecutive_fail = 0, paused_until = NULL WHERE source = ?").bind(slug).run()
      : await env.DB.prepare("UPDATE source_state SET consecutive_fail = 0, paused_until = NULL").run();
    return nocache({ reset: slug ?? "all", changed: r.meta.changes });
  }
  if (path === "/__admin/delete") {
    // 오탐 딜 삭제: ?id=딜ID (deal_posts·deal_prices는 ON DELETE CASCADE). 파서 수정 후 정리용.
    const id = url.searchParams.get("id") ?? "";
    if (!/^[a-f0-9]{16}$/.test(id)) return nocache({ error: "id 파라미터(16자리) 필요" }, 400);
    const r = await env.DB.batch([
      env.DB.prepare("DELETE FROM deal_prices WHERE deal_id = ?").bind(id),
      env.DB.prepare("DELETE FROM deal_posts WHERE deal_id = ?").bind(id),
      env.DB.prepare("DELETE FROM deals WHERE id = ?").bind(id),
    ]);
    return nocache({ deleted: id, changes: r.map((x) => x.meta.changes) });
  }
  if (path === "/__admin/dispatch") {
    // 플랜 B 수동 점검: 조건과 무관하게 지금 깨울지 판단 결과만 돌려준다(조건 충족 시 실제 dispatch)
    const { maybeDispatchRelay } = await import("./dispatch");
    return nocache(await maybeDispatchRelay(env));
  }
  if (path === "/__admin/sources") {
    const relay = (await env.DB.prepare("SELECT * FROM relay_state").all().catch(() => ({ results: [] }))).results;
    return nocache({ enabled: enabledSources(env).map((x) => x.slug), cron: cronSources(env).map((x) => x.slug), relay_only: relaySources().map((x) => x.slug), relay, state: (await env.DB.prepare("SELECT * FROM source_state").all()).results });
  }
  if (path === "/__admin/queue") {
    return nocache({ queue: (await env.DB.prepare("SELECT source, post_id, title, reason, queued_at FROM parse_queue WHERE resolved = 0 ORDER BY id DESC LIMIT 50").all()).results });
  }
  return nocache({ error: "not found", routes: ["/__admin/probe?url=&ua=feed&h=Referer:https://…", "/__admin/fetch?source=", "/__admin/run", "/__admin/reset?source=", "/__admin/delete?id=", "/__admin/sources", "/__admin/queue"] }, 404);
}
