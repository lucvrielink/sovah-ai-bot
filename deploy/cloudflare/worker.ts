import { GET, POST, DELETE, OPTIONS } from "../../app/api/journey/route";

type RateLimiter = { limit(input: { key: string }): Promise<{ success: boolean }> };
type Bindings = { INGEST_LIMIT: RateLimiter; ADMIN_LIMIT: RateLimiter };

export default {
  async fetch(request: Request, env: Bindings): Promise<Response> {
    const url = new URL(request.url);
    const headers = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" };
    if (url.pathname !== "/api/journey") return new Response("Not found", { status: 404, headers });
    if (request.method === "OPTIONS") return OPTIONS(request);
    // IP is used transiently by Cloudflare's rate limiter; not written into Redis or dashboard.
    const client = request.headers.get("CF-Connecting-IP") || "unknown";
    try {
      const admin = request.method === "GET";
      const limit = await (admin ? env.ADMIN_LIMIT : env.INGEST_LIMIT).limit({key: client});
      if (!limit.success) return new Response("Too many requests", { status: 429, headers });
      switch (request.method) {
        case "GET": return GET(request);
        case "POST": return POST(request);
        case "DELETE": return DELETE(request);
        default: return new Response("Method not allowed", {status:405,headers});
      }
    } catch { return new Response("Service unavailable",{status:503,headers}); }
  }
};
