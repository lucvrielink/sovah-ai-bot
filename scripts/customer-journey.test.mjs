import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const code = readFileSync(new URL("../integrations/shopify/sovah-journey.js", import.meta.url), "utf8");
function fixture(flag, allowed, choice, search = "", referrer = "https://www.google.com/") {
  let permit = allowed, consent = choice;
  const requests = [], stored = new Map(), handlers = {};
  class Element { closest() { return true; } }
  const window = {
    SOVAH_JOURNEY_ENABLED: flag,
    Shopify: {
      customerPrivacy: {
        analyticsProcessingAllowed: () => permit,
        currentVisitorConsent: () => ({analytics: consent})
      },
      routes: {root: "/"}
    }
  };
  const document = {referrer, addEventListener: (name, fn) => {handlers[name] = fn;}};
  const location = new URL("https://sovahcare.com/nl/products/oil-free-hydrating-gel" + search);
  const sessionStorage = {getItem: k => stored.get(k) || null, setItem: (k,v) => stored.set(k,v), removeItem: k => stored.delete(k)};
  vm.runInNewContext(code, {
    window, document, location, sessionStorage, URL, URLSearchParams, Element,
    crypto: {randomUUID: () => "11111111-1111-4111-8111-111111111111"},
    fetch: async (url, opts) => {requests.push({url, method: opts.method, data: JSON.parse(opts.body)}); return {ok:true};}
  });
  return {requests, stored, handlers, window, Element,
    withdraw() {permit = false; consent = "no"; handlers.visitorConsentCollected();},
    grant() {permit = true; consent = "yes"; handlers.visitorConsentCollected();}
  };
}
test("disabled tracking causes no request or identifier", () => {
  const x = fixture(false, true, "yes");
  assert.equal(x.requests.length, 0); assert.equal(x.stored.size, 0); assert.equal(x.window.SovahJourney, undefined);
});
test("denied consent causes no request or identifier", () => {
  const x = fixture(true, false, "no");
  x.window.SovahJourney.question("fictional");
  assert.equal(x.requests.length, 0); assert.equal(x.stored.size, 0);
});
test("processing allowed is not explicit consent; consent event activates tracking", () => {
  const x = fixture(true, true, "");
  assert.equal(x.requests.length, 0); assert.equal(x.stored.size, 0);
  x.grant(); assert(x.requests.some(r => r.data.type === "page_view"));
});
test("unmarked Google is unknown; explicit ad click is paid; no click ID sent", () => {
  const x = fixture(true,true,"yes"), y = fixture(true,true,"yes","?gclid=fictional");
  assert(x.requests.some(r => r.data.source === "google_search_unknown"));
  assert(y.requests.some(r => r.data.source === "google_paid"));
  assert(!JSON.stringify(y.requests).includes("fictional"));
});
test("local question categorization never sends raw message", () => {
  const x = fixture(true,true,"yes");
  x.window.SovahJourney.question("Welke ingrediënten? fictief@example.invalid");
  assert(x.requests.some(r => r.data.type === "chat_question" && r.data.topic === "ingredients"));
  assert(!JSON.stringify(x.requests).includes("fictief"));
});
test("only same-origin product handles recorded", () => {
  const x = fixture(true,true,"yes");
  x.window.SovahJourney.recommendation("/products/oil-free-hydrating-gel");
  x.window.SovahJourney.recommendation("https://external.invalid/products/bad");
  assert.equal(x.requests.filter(r => r.data.type === "chat_recommendation").length, 1);
});
test("successful cart events are labeled by source; checkout is a click", () => {
  const x = fixture(true,true,"yes");
  x.handlers["cart:update"]({detail:{data:{source:"product-form-component",didError:true}}});
  x.handlers["cart:update"]({detail:{data:{source:"sovah-chat"}}});
  x.handlers.click({target:new x.Element()});
  assert.equal(x.requests.filter(r=>r.data.type==="add_to_cart").length,1);
  assert(x.requests.some(r=>r.data.via==="chat"));
  assert(x.requests.some(r=>r.data.type==="checkout_click"));
});
test("withdrawal removes identifier, requests deletion and stops new analytics", async () => {
  const x = fixture(true,true,"yes");
  x.window.SovahJourney.question("first");
  x.withdraw(); await Promise.resolve(); await Promise.resolve();
  x.window.SovahJourney.question("later");
  assert.equal(x.stored.size,0);
  assert(x.requests.some(r=>r.method==="DELETE"));
  assert.equal(x.requests.filter(r=>r.data.type==="chat_question").length,1);
});
