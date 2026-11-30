import { it, expect } from "vitest";
import { sendBatches } from "../src/relay-batches";

const posts = Array.from({length: 13}, (_, i) => ({source:"test",postId:String(i),url:`https://example.test/${i}`,title:"fixture"}));
it("keeps all posts in order and finalizes exactly once after every chunk", async () => {
  const sent: any[]=[];
  await sendBatches(posts,{counts:{test:13}},async (input:any)=>{
    sent.push(input);return {ok:true,received:input.posts.length,parsed:input.posts.length,newDeals:0};
  });
  expect(sent.map(x=>x.posts.length)).toEqual([3,3,3,3,1,0]);
  expect(sent.slice(0,-1).flatMap(x=>x.posts)).toEqual(posts);
  expect(sent.at(-1).totals.received).toBe(13);
  expect(sent.at(-1).counts).toEqual({test:13});
});
it("does not mark sources fresh after a failed or incomplete chunk",async()=>{
  const stages:string[]=[];
  await expect(sendBatches(posts,{},async(input:any)=>{
    stages.push(input.stage);return {ok:true,received:0};
  })).rejects.toThrow("incomplete ingestion batch");
  expect(stages).toEqual(["chunk"]);
});
it("an empty collection still reports source errors",async()=>{
  let input:any;
  await sendBatches([],{errors:{test:"timeout"}},async body=>{input=body;return {ok:true};});
  expect(input.stage).toBe("complete");expect(input.errors).toEqual({test:"timeout"});
});
