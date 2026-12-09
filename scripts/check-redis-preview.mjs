// Preview-only smoke test. Never reads or writes real customer records.
import { randomUUID } from "node:crypto";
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
}
