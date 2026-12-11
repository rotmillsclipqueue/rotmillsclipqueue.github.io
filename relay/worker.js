// RotmillsClipQueue token relay (Cloudflare Worker).
// TikTok's token endpoint needs the app's client secret, and TikTok forbids shipping that
// secret inside an open-source app. The desktop app sends its sign-in code or refresh token
// here, the relay adds the client key and secret and passes TikTok's answer back unchanged.
// It stores nothing and logs nothing.
// Secrets (set with `npx wrangler secret put NAME`, never in this file):
//   TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET

const TIKTOK = "https://open.tiktokapis.com/v2/oauth/";
// The desktop app's redirect: loopback only, as TikTok requires for desktop apps
const REDIRECT = /^http:\/\/127\.0\.0\.1:\d{2,5}\/oauth\/tiktok\/$/;

const ROUTES = {
  "/tiktok/token": { api: "token/", fields: ["code", "code_verifier", "redirect_uri"], grant: "authorization_code" },
  "/tiktok/refresh": { api: "token/", fields: ["refresh_token"], grant: "refresh_token" },
  "/tiktok/revoke": { api: "revoke/", fields: ["token"], grant: "" },
};

function reply(body, status) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=UTF-8", "Cache-Control": "no-store" },
  });
}

export default {
  async fetch(request, env) {
    const route = ROUTES[new URL(request.url).pathname];
    if (!route) return reply({ error: "not_found" }, 404);
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
    if (!env.TIKTOK_CLIENT_KEY || !env.TIKTOK_CLIENT_SECRET) return reply({ error: "relay_not_configured" }, 500);

    const text = await request.text();
    if (text.length > 8192) return reply({ error: "too_large" }, 413);
    const input = new URLSearchParams(text);
    const form = new URLSearchParams();
    for (const f of route.fields) {
      const v = input.get(f);
      if (!v) return reply({ error: "invalid_request", error_description: "missing " + f }, 400);
      form.set(f, v);
    }
    if (form.has("redirect_uri") && !REDIRECT.test(form.get("redirect_uri"))) {
      return reply({ error: "invalid_request", error_description: "redirect_uri not allowed" }, 400);
    }
    if (route.grant) form.set("grant_type", route.grant);
    form.set("client_key", env.TIKTOK_CLIENT_KEY);
    form.set("client_secret", env.TIKTOK_CLIENT_SECRET);

    let r;
    try {
      r = await fetch(TIKTOK + route.api, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "Cache-Control": "no-cache" },
        body: form.toString(),
      });
    } catch (e) {
      return reply({ error: "tiktok_unreachable" }, 502);
    }
    return reply(await r.text(), r.status);
  },
};
