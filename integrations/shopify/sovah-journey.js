/* SOVAH journey tracker: install as a Shopify theme asset only after review.
 * No free text, search terms, health answers, full URLs, or customer details.
 * No tracking before Shopify's analytics consent is granted. */
(function () {
  "use strict";
  if (window.SOVAH_JOURNEY_ENABLED !== true || window.SovahJourney || window.Shopify?.designMode) return;
  const endpoint = "https://sovah-ai-bot.vercel.app/api/journey";
  const storageKey = "sovah_journey_v1";
  const cartKey = "sovah_journey_id";
  const events = new Set(["page_view","product_view","chat_open","chat_question","chat_recommendation","quiz_start","quiz_complete","add_to_cart","checkout_click"]);
  const topics = new Set(["product_advice","ingredients","usage","price","shipping","returns","routine","other"]);
  let id = null, enabled = false, started = false, cartQueue = Promise.resolve();
  function consent() {
    try { const privacy = window.Shopify?.customerPrivacy;
      return privacy?.analyticsProcessingAllowed() === true && privacy.currentVisitorConsent()?.analytics === "yes"; }
    catch { return false; }
  }
  function source() {
    const p = new URLSearchParams(location.search);
    const medium = (p.get("utm_medium") || "").toLowerCase();
    const src = (p.get("utm_source") || "").toLowerCase();
    const paid = /^(cpc|ppc|paid|paid_social|paidsearch)$/.test(medium);
    let host = "";
    try { host = new URL(document.referrer).hostname.toLowerCase(); } catch {}
    if (p.has("gclid") || p.has("gbraid") || p.has("wbraid") || (src === "google" && paid)) return "google_paid";
    if (/^(facebook|instagram|meta|fb|ig)$/.test(src) && paid) return "meta_paid";
    if (src === "google" && medium === "organic") return "google_organic";
    if (/^(www\.)?google\.[a-z.]+$/.test(host)) return "google_search_unknown";
    if (/(^|\.)bing\.com$/.test(host)) return "bing";
    if (/(^|\.)(facebook|instagram)\.com$/.test(host)) return "meta";
    if (host && host !== location.hostname) return "referral";
    return document.referrer ? "unknown" : "direct";
  }
  function persistCart(value) {
    // Serialize writes so consent withdrawal cannot be overwritten by a queued opt-in.
    cartQueue = cartQueue.catch(()=>{}).then(async()=>{
      if (value && (!enabled || !consent() || value !== id)) return;
      const root = window.Shopify?.routes?.root || "/";
      await fetch(root+"cart/update.js",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({attributes:{[cartKey]:value}}),credentials:"same-origin",keepalive:true});
    }).catch(()=>{});
    return cartQueue;
  }
  function track(type, detail = {}) {
    if (!enabled || !consent() || !id || !events.has(type)) return Promise.resolve();
    const data = {id,consent:true,type};
    if (type === "page_view") {
      try {
        if (!sessionStorage.getItem(storageKey + "_source")) {
          data.source = source();
          sessionStorage.setItem(storageKey + "_source", "1");
        }
      } catch {}
    }
    if (topics.has(detail.topic)) data.topic = detail.topic;
    if (type === "add_to_cart" && ["chat","quiz","storefront"].includes(detail.via)) data.via = detail.via;
    if (typeof detail.product === "string" && /^[a-z0-9-]{1,100}$/.test(detail.product)) data.product = detail.product;
    return fetch(endpoint,{method:"POST",mode:"cors",headers:{"Content-Type":"application/json"},body:JSON.stringify(data),keepalive:true}).catch(()=>{});
  }
  function refresh() {
    if (!consent()) {
      let previous = id;
      try { previous = previous || sessionStorage.getItem(storageKey); } catch {}
      if (previous) {
        enabled=false;id=null;started=false;
        try { sessionStorage.removeItem(storageKey); sessionStorage.removeItem(storageKey + "_source"); } catch {}
        void persistCart("");
        void fetch(endpoint,{method:"DELETE",mode:"cors",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:previous}),keepalive:true}).catch(()=>{});
      }
      return;
    }
    if (started) return;
    try {
      id = sessionStorage.getItem(storageKey) || crypto.randomUUID();
      sessionStorage.setItem(storageKey,id);
    } catch { return; }
    enabled=true;started=true;
    void persistCart(id);
    void track("page_view");
    const match = location.pathname.match(/\/products\/([a-z0-9-]+)\/?$/);
    if (match) void track("product_view",{product:match[1]});
  }
  // Classification occurs only in the browser; never forward question text.
  function question(message) {
    if (!enabled || !consent()) return;
    const value = typeof message === "string" ? message.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "") : "";
    let topic = "other";
    if (/ingredien|inhaltsstoff|composition|samenstelling/.test(value)) topic = "ingredients";
    else if (/shipping|delivery|verzend|levering|versand|lieferung/.test(value)) topic = "shipping";
    else if (/refund|return|retour|ruckgabe|widerruf/.test(value)) topic = "returns";
    else if (/price|cost|prijs|kosten|preis|how much/.test(value)) topic = "price";
    else if (/how (to|do i) use|gebruik|anwend|auftragen/.test(value)) topic = "usage";
    else if (/routine|pflegeplan/.test(value)) topic = "routine";
    else if (/recommend|advise|advies|aanrad|empfehl|welk product|which product/.test(value)) topic = "product_advice";
    void track("chat_question", {topic});
  }
  function recommendation(value) {
    if (!enabled || !consent()) return;
    try {
      const url = new URL(value, location.origin);
      if (url.origin !== location.origin) return;
      const match = url.pathname.match(/\/products\/([a-z0-9-]+)\/?$/);
      if (match) void track("chat_recommendation", {product:match[1]});
    } catch {}
  }
  window.SovahJourney = Object.freeze({track, question, recommendation});
  // Record only explicitly identified successful additions from existing theme events.
  document.addEventListener("cart:update", (e) => {
    const data = e.detail?.data || {};
    if (data.didError || !["sovah-chat", "sovah-routine-quiz", "product-form-component"].includes(data.source)) return;
    void track("add_to_cart", {via: data.source === "sovah-chat" ? "chat" : data.source === "sovah-routine-quiz" ? "quiz" : "storefront"});
  });
  document.addEventListener("click", (e) => {
    if (e.target instanceof Element && e.target.closest('button[name="checkout"], input[name="checkout"]')) void track("checkout_click");
  }, true);
  document.addEventListener("visitorConsentCollected",refresh);
  if (window.Shopify?.loadFeatures) {
    window.Shopify.loadFeatures([{name:"consent-tracking-api",version:"0.1"}],function(error){if(!error)refresh();});
  } else refresh();
})();
