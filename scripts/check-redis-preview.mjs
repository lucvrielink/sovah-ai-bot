// Preview-only smoke test. Never reads or writes real customer records.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
if (process.env.VERCEL_ENV === "preview" && process.env.VERCEL_GIT_COMMIT_REF === "feature/customer-journey-analytics") {
  const pair = [
    [process.env.JOURNEY_REDIS_URL, process.env.JOURNEY_REDIS_TOKEN],
    [process.env.KV_REST_API_URL, process.env.KV_REST_API_TOKEN],
    [process.env.UPSTASH_REDIS_REST_URL, process.env.UPSTASH_REDIS_REST_TOKEN],
  ].find(([url, token]) => url?.startsWith("https://") && token);
  if (!pair) { console.error("SOVAH Redis preview smoke: credentials unavailable"); process.exit(1); }
  const [url, token] = pair;
  const key = "sovah:journey:smoke:" + randomUUID();
  const test = "synthetic-ok";
  async function redis(commands, atomic = false) {
    const response = await fetch(url.replace(/\/$/, "") + (atomic ? "/multi-exec" : "/pipeline"), {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(commands), cache: "no-store", signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error("Redis request failed");
    const result = await response.json();
    if (!Array.isArray(result) || result.some(x => x.error)) throw new Error("Redis response error");
    return result.map(x => x.result);
  }
  let ok = false;
  try {
    const ping = await redis([["PING"]]);
    if (ping[0] !== "PONG") throw new Error("ping");
    const [set, value, ttl] = await redis([["SET",key,test,"EX",60],["GET",key],["TTL",key]],true);
    if (set !== "OK" || value !== test || !(Number(ttl)>0 && Number(ttl)<=60)) throw new Error("roundtrip");
    const [removed, exists] = await redis([["DEL",key],["EXISTS",key]],true);
    if (removed !== 1 || exists !== 0) throw new Error("cleanup");
    ok = true;
  } catch { console.error("SOVAH Redis preview smoke: failed (no credentials logged)"); }
  finally { if (!ok) { try { await redis([["DEL",key]]); } catch {} } }
  if (!ok) process.exit(1);
  console.log("SOVAH Redis preview smoke: PASS (PING, isolated write/read, expiration and deletion)");
  // Run the exact production Lua script against isolated, expiring synthetic keys.
  const source = readFileSync(new URL("../app/api/journey/route.ts", import.meta.url), "utf8");
  const script = source.match(/const recordScript = \x60([\s\S]*?)\x60;/)?.[1];
  if (!script) throw new Error("record script missing");
  const keys = ["events","withdrawn","rate","budget","index","paid"].map(x=>key+":"+x);
  const event = async (paid, type) => (await redis([["EVAL",script,6,...keys,paid?"1":"0",60,Date.now(),JSON.stringify({type}),"synthetic-session"]]))[0];
  try {
    if (await event(true,"purchase") !== 0) throw new Error("untracked purchase accepted");
    if (await event(false,"page_view") !== 1) throw new Error("page rejected");
    if (await event(true,"purchase") !== 1) throw new Error("purchase rejected");
    if (await event(true,"purchase") !== 0) throw new Error("duplicate purchase accepted");
    const [count] = await redis([["LLEN",keys[0]]]);
    if (count !== 2) throw new Error("incorrect event count");
    await redis([["SET",keys[1],"1","EX",60],["DEL",keys[0],keys[2]],["ZREM",keys[4],"synthetic-session"]],true);
    if (await event(false,"page_view") !== 0 || await event(true,"purchase") !== 0) throw new Error("withdrawn session recreated");
    console.log("SOVAH payment record smoke: PASS (untracked, duplicate and withdrawn events rejected)");
  } finally { await redis([["DEL",...keys]]); }

}
