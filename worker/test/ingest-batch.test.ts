import { it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { handleApi } from "../src/api";
import { runCollection } from "../src/collect";
import type { Env } from "../src/types";

it("authenticated batches persist real SQL rows, replay without duplicates and finalize freshness separately",async()=>{
  const db=new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql",import.meta.url),"utf8"));
  const env={ADMIN_TOKEN:"test-only",RATES_ENABLED:"false",DB:{
    prepare(sql:string){let args:any[]=[];const s={
      bind(...values:any[]){args=values;return s;},
      async first(){return db.prepare(sql).get(...args)??null;},
      async all(){return {results:db.prepare(sql).all(...args)};},
      async run(){return db.prepare(sql).run(...args);},
    };return s;},
    async batch(stmts:any[]){return Promise.all(stmts.map(s=>s.run()));},
  }} as unknown as Env;
  const call=(body:unknown,authorized=true)=>handleApi(new Request("https://test.invalid/__admin/ingest-batch",{
    method:"POST",headers:{"Content-Type":"application/json",...(authorized?{"x-admin-token":"test-only"}:{})},body:JSON.stringify(body),
  }),env);
  const posts=Array.from({length:5},(_,i)=>({source:"ppomppu",postId:String(i),url:`https://example.test/${i}`,title:`[쿠팡] 테스트 이어폰 모델${i} (${9900+i}원/무료)`}));
  expect((await call({stage:"chunk",posts},false)).status).toBe(403);
  expect((await call({stage:"chunk",posts:[...posts,posts[0]]})).status).toBe(400);
  const first=await (await call({stage:"chunk",posts})).json() as any;
  expect(first.newDeals).toBe(5);expect(first.received).toBe(5);
  const replay=await (await call({stage:"chunk",posts})).json() as any;
  expect(replay.newDeals).toBe(0);
  expect(db.prepare("SELECT count(*) c FROM relay_state").get()?.c).toBe(0);
  expect(db.prepare("SELECT count(*) c FROM deals").get()?.c).toBe(5);
  const result=await call({stage:"complete",posts:[],totals:{parsed:5,newDeals:5,received:5},counts:{ppomppu:5}});
  expect(result.status).toBe(200);
  expect(db.prepare("SELECT count(*) c FROM runtime_cache WHERE key='maintenance'").get()?.c).toBe(0);
  expect(db.prepare("SELECT last_item_count FROM source_state WHERE source='ppomppu'").get()?.last_item_count).toBe(5);
  expect(db.prepare("SELECT fetched FROM run_log").get()?.fetched).toBe(5);
  const originalPrepare=env.DB.prepare;
  env.DB.prepare=(sql:string)=>{
    if(sql.includes('FROM blocklist')||sql.includes('FROM relay_state'))throw Error('idle cron must not prepare ingestion');
    return originalPrepare(sql);
  };
  const idle=await runCollection(env);
  expect(idle.fetched).toBe(0);expect(idle.activeDeals).toBe(5);expect(idle.guardTripped).toBe(false);
  expect(db.prepare("SELECT count(*) c FROM runtime_cache WHERE key='maintenance'").get()?.c).toBe(1);
  expect(db.prepare('SELECT count(*) c FROM run_log').get()?.c).toBe(2);
  db.close();
});
