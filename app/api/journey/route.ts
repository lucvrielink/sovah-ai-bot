import { createHmac, timingSafeEqual } from "node:crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const DAYS = 30;
const TTL = DAYS * 86400;
const PREFIX = "sovah:journey:v1:";
const INDEX = PREFIX + "index";
const origins = new Set(["https://sovahcare.com", "https://www.sovahcare.com"]);
const events = new Set(["page_view", "product_view", "chat_open", "chat_question", "chat_recommendation", "quiz_start", "quiz_complete", "add_to_cart", "checkout_click"]);
const sources = new Set(["google_organic", "google_search_unknown", "google_paid", "bing", "meta_paid", "meta", "other_search", "referral", "direct", "unknown"]);
const topics = new Set(["product_advice", "ingredients", "usage", "price", "shipping", "returns", "routine", "other"]);
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

type Event = { at: string; type: string; source?: string; topic?: string; via?: string; product?: string; order?: string; amount?: number; currency?: string };
type RedisArg = string | number;

function cors(req: Request) {
  const origin = req.headers.get("origin") || "";
  return { "Access-Control-Allow-Origin": origins.has(origin) ? origin : "null", "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Vary": "Origin", "Cache-Control": "no-store" };
}
function equal(a: string, b: string) {
  const aa = Buffer.from(a), bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function redisConfig() {
  // Select a matching credential pair; never mix credentials between databases.
  const pairs = [
    [process.env.JOURNEY_REDIS_URL, process.env.JOURNEY_REDIS_TOKEN],
    [process.env.KV_REST_API_URL, process.env.KV_REST_API_TOKEN],
    [process.env.UPSTASH_REDIS_REST_URL, process.env.UPSTASH_REDIS_REST_TOKEN]
  ];
  return pairs.find(([url, token]) => url?.startsWith("https://") && token) || [];
}
function configured() {
  const [url, token] = redisConfig();
  return Boolean(process.env.JOURNEY_ENABLED === "true" && url && token &&
    (process.env.JOURNEY_ADMIN_PASSWORD?.length ?? 0) >= 24 &&
    process.env.JOURNEY_SHOPIFY_WEBHOOK_SECRET);
}
async function redis(commands: RedisArg[][], atomic = false): Promise<unknown[]> {
  const [url, token] = redisConfig();
  if (!url || !token) throw new Error("storage not configured");
  const res = await fetch(url.replace(/\/$/, "") + (atomic ? "/multi-exec" : "/pipeline"), {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(commands), cache: "no-store", signal: AbortSignal.timeout(5000)
  });
  if (!res.ok) throw new Error("storage unavailable");
  const result = await res.json() as { result?: unknown; error?: string }[];
  if (!Array.isArray(result) || result.some(x => x.error)) throw new Error("storage error");
  return result.map(x => x.result);
}
const key = (id: string) => PREFIX + "events:" + id;
const tomb = (id: string) => PREFIX + "withdrawn:" + id;
const rate = (id: string) => PREFIX + "rate:" + id;

// Atomically reject withdrawn journeys, cap event volume, and deduplicate paid orders.
// Dedupe marker is keyed to the journey and payment; contains no customer details.
const recordScript = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
local paid = ARGV[1] == '1'
local ttl = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
if paid then
  if redis.call('EXISTS', KEYS[1]) ~= 1 then return 0 end
  if redis.call('SET', KEYS[6], '1', 'NX', 'EX', ttl) == false then return 0 end
else
  local budget = redis.call('INCR', KEYS[4])
  if budget == 1 then redis.call('EXPIRE', KEYS[4], 172800) end
  if budget > 800 then return 0 end
  local rate = redis.call('INCR', KEYS[3])
  if rate == 1 then redis.call('EXPIRE', KEYS[3], 3600) end
  if rate > 80 then return 0 end
end
redis.call('LPUSH', KEYS[1], ARGV[4])
redis.call('LTRIM', KEYS[1], 0, 79)
redis.call('EXPIRE', KEYS[1], ttl)
redis.call('ZADD', KEYS[5], now, ARGV[5])
redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', now - ttl * 1000)
redis.call('EXPIRE', KEYS[5], ttl)
return 1
`;
async function record(id: string, event: Event, paid = false) {
  const daily = PREFIX + "budget:" + new Date().toISOString().slice(0,10);
  const marker = PREFIX + "paid:" + id + ":" + (paid ? event.order : "none");
  await redis([["EVAL", recordScript, 6, key(id), tomb(id), rate(id), daily, INDEX, marker,
    paid ? "1" : "0", TTL, Date.now(), JSON.stringify(event), id]]);
}
function parseId(x: unknown): string | null {
  return typeof x === "string" && idPattern.test(x) ? x.toLowerCase() : null;
}
function esc(x: unknown) {
  return String(x ?? "").replace(/[&<>"']/g, c => (({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" } as Record<string,string>)[c] || c));
}
export function OPTIONS(req: Request) {
  return new Response(null, { status: 204, headers: cors(req) });
}
export async function DELETE(req: Request) {
  const headers = cors(req);
  if (!origins.has(req.headers.get("origin") || "")) return new Response(null,{status:403,headers});
  try {
    const [url, token] = redisConfig();
    if (!url || !token) return new Response(null,{status:503,headers});
    const raw = await req.text();
    if (raw.length > 1024) return new Response(null,{status:413,headers});
    const id = parseId(JSON.parse(raw).id);
    if (!id) return new Response(null,{status:400,headers});
    await redis([["SET",tomb(id),"1","EX",TTL],["DEL",key(id),rate(id)],["ZREM",INDEX,id]],true);
    return new Response(null,{status:204,headers});
  } catch { return new Response(null,{status:503,headers}); }
}
export async function POST(req: Request) {
  const headers = cors(req);
  if (!configured()) return new Response(null,{status:503,headers});
  try {
    const webhook = req.headers.has("x-shopify-hmac-sha256");
    if (!webhook && !origins.has(req.headers.get("origin") || "")) return new Response(null,{status:403,headers});
    const limit = webhook ? 500000 : 2048;
    if (Number(req.headers.get("content-length") || 0) > limit) return new Response(null,{status:413,headers});
    const bytes = Buffer.from(await req.arrayBuffer());
    if (bytes.length > limit) return new Response(null,{status:413,headers});
    if (webhook) {
      const expected = createHmac("sha256",process.env.JOURNEY_SHOPIFY_WEBHOOK_SECRET!).update(bytes).digest("base64");
      if (!equal(expected,req.headers.get("x-shopify-hmac-sha256") || "") ||
          req.headers.get("x-shopify-shop-domain") !== "tkwscj-vk.myshopify.com" ||
          req.headers.get("x-shopify-topic") !== "orders/paid") return new Response(null,{status:401,headers});
      const order = JSON.parse(bytes.toString("utf8"));
      const attrs = Array.isArray(order.note_attributes) ? order.note_attributes : [];
      const id = parseId(attrs.find((a: {name?: string}) => a.name === "sovah_journey_id")?.value);
      if (!id) return new Response(null,{status:204,headers});
      const orderId = String(order.id ?? "");
      const amount = typeof order.total_price === "string" || typeof order.total_price === "number" ? Number(order.total_price) : NaN;
      const currency = String(order.currency ?? "");
      if (!/^\d{1,20}$/.test(orderId) || !Number.isFinite(amount) || amount < 0 || !/^[A-Z]{3}$/.test(currency)) return new Response(null,{status:400,headers});
      // Shopify can redeliver; the atomic record script rejects duplicate payment events.
      await record(id,{type:"purchase",at:new Date().toISOString(),order:orderId,amount,currency},true);
      return new Response(null,{status:204,headers});
    }
    const input = JSON.parse(bytes.toString("utf8"));
    const id = parseId(input.id);
    if (!id || input.consent !== true || !events.has(input.type)) return new Response(null,{status:400,headers});
    const event: Event = {type:input.type,at:new Date().toISOString()};
    if (input.type === "page_view" && sources.has(input.source)) event.source = input.source;
    if (input.type === "chat_question" && topics.has(input.topic)) event.topic = input.topic;
    if (input.type === "add_to_cart" && ["chat","quiz","storefront"].includes(input.via)) event.via = input.via;
    if (typeof input.product === "string" && /^[a-z0-9-]{1,100}$/.test(input.product)) event.product = input.product;
    await record(id,event);
    return new Response(null,{status:204,headers});
  } catch { return new Response(null,{status:503,headers}); }
}
function authorized(req: Request) {
  const password = process.env.JOURNEY_ADMIN_PASSWORD;
  if (!password || password.length < 24) return false;
  const header = req.headers.get("authorization") || "";
  if (!header.startsWith("Basic ")) return false;
  return equal(Buffer.from(header.slice(6),"base64").toString("utf8"),"sovah:"+password);
}
export async function GET(req: Request) {
  const headers = {"Cache-Control":"no-store", "X-Robots-Tag":"noindex, nofollow", "X-Content-Type-Options":"nosniff", "Referrer-Policy":"no-referrer", "Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'", "Content-Type":"text/html; charset=utf-8"};
  if (!authorized(req)) return new Response("Login required",{status:401,headers:{...headers,"WWW-Authenticate":'Basic realm="SOVAH analytics", charset="UTF-8"'}});
  if (!configured()) return new Response("Tracking configuration incomplete.",{status:503,headers});
  try {
    const now = Date.now();
    const result = await redis([["ZREMRANGEBYSCORE",INDEX,"-inf",now-TTL*1000],["ZREVRANGE",INDEX,0,99],["ZCARD",INDEX]]);
    const ids = (Array.isArray(result[1]) ? result[1] : []).map(parseId).filter((x):x is string=>x!==null);
    const rows = ids.length ? await redis(ids.map(id=>["LRANGE",key(id),0,79])) : [];
    const journeys = ids.map((id,i)=>{
      const list = (Array.isArray(rows[i]) ? rows[i] as unknown[] : []).flatMap(x=>{try{return [JSON.parse(String(x)) as Event]}catch{return []}});
      return {id,list:list.reverse()};
    }).filter(j=>j.list.length);
    const orders = new Map<string,Event>();
    for(const j of journeys) for(const e of j.list) if(e.type==="purchase"&&e.order) orders.set(e.order,e);
    const chat = journeys.filter(j=>j.list.some(e=>e.type==="chat_question")).length;
    const quiz = journeys.filter(j=>j.list.some(e=>e.type==="quiz_complete")).length;
    const cart = journeys.filter(j=>j.list.some(e=>e.type==="add_to_cart")).length;
    const checkout = journeys.filter(j=>j.list.some(e=>e.type==="checkout_click")).length;
    const converted = journeys.filter(j=>j.list.some(e=>e.type==="purchase")).length;
    const chatConverted = journeys.filter(j=>j.list.some(e=>e.type==="chat_question")&&j.list.some(e=>e.type==="purchase")).length;
    const quizConverted = journeys.filter(j=>j.list.some(e=>e.type==="quiz_complete")&&j.list.some(e=>e.type==="purchase")).length;
    const totals = new Map<string,number>();
    for(const e of orders.values()) if(e.currency&&typeof e.amount==="number") totals.set(e.currency,(totals.get(e.currency)||0)+e.amount);
    const money=[...totals].map(([c,a])=>esc(c)+" "+a.toFixed(2)).join(" / ")||"—";
    const label: Record<string,string> = {page_view:"Pagina bezocht",product_view:"Product bekeken",chat_open:"Chat geopend",chat_question:"Chatvraag",chat_recommendation:"Chatadvies",quiz_start:"Quiz gestart",quiz_complete:"Quiz afgerond",add_to_cart:"In winkelwagen",checkout_click:"Klik op afrekenen",purchase:"Betaalde bestelling"};
    const stats=[["Klantreizen",journeys.length],["Chat gebruikt",chat],["Quiz afgerond",quiz],["In winkelwagen",cart],["Klik op afrekenen",checkout],["Betaalde klantreizen",converted],["Chat + aankoop",chatConverted],["Quiz + aankoop",quizConverted],["Unieke orders",orders.size],["Orderwaarde",money]];
    const cards=stats.map(([a,b])=>'<div class="stat"><span>'+esc(a)+'</span><strong>'+esc(b)+'</strong></div>').join("");
    const list=journeys.map(j=>'<details><summary>'+esc(j.id.slice(0,8))+' · '+esc(j.list.find(e=>e.source)?.source||"onbekend")+' · '+j.list.length+' events'+(j.list.some(e=>e.type==="purchase")?' · betaald':'')+'</summary><ol>'+j.list.map(e=>'<li><time>'+esc(e.at)+'</time> <b>'+esc(label[e.type]||e.type)+'</b> '+esc([e.source,e.topic,e.via,e.product,e.order?"Order "+e.order:"",e.currency&&typeof e.amount==="number"?e.currency+" "+e.amount.toFixed(2):""].filter(Boolean).join(" · "))+'</li>').join("")+'</ol></details>').join("");
    return new Response('<!doctype html><html lang="nl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SOVAH | Klantreizen</title><style>body{font:15px system-ui;background:#f6f7f5;color:#333;margin:0}main{max-width:1100px;margin:auto;padding:28px}h1{font-size:30px}small,p,time{color:#59615e}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:12px}.stat,details{background:white;border:1px solid #dfe5e0;border-radius:12px;padding:16px}.stat span{display:block;color:#59615e}.stat strong{display:block;margin-top:8px;font-size:25px;color:#245e5b}details{margin:10px 0}summary{cursor:pointer}li{margin:10px 0;overflow-wrap:anywhere}time{font-size:12px}</style><main><small>SOVAH / PRIVATE ANALYTICS</small><h1>Klantreizen</h1><p>Maximaal 100 meest recente klantreizen met toestemming, bewaartermijn 30 dagen. Tijden in UTC. Niet alle bezoekers zijn meetbaar. Chat + aankoop betekent samenhang, geen causaal bewijs.</p><div class="grid">'+cards+'</div><h2>Tijdlijnen</h2><p>'+esc(result[2])+' reizen in de index; maximaal 100 weergegeven.</p>'+(list||'<p>Nog geen geregistreerde reizen.</p>')+'</main></html>',{headers});
  } catch { return new Response("Dashboard temporarily unavailable.",{status:503,headers}); }
}
