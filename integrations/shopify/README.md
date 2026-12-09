# SOVAH customer journey analytics — draft, not enabled

## Deployment gates
- Do not merge or publish until the code has passed TypeScript/build tests and the consent, checkout, security, and retention tests below. Vercel Hobby is restricted to non-commercial personal use; confirm appropriate commercial hosting before deploying production analytics. Do not incur charges without merchant approval.
- Configure a private EU-region Redis REST database supporting pipeline and multi-exec; Use the marketplace-provided KV_REST_API_URL/KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN, or an explicit matching JOURNEY_REDIS_URL/JOURNEY_REDIS_TOKEN pair). Set server-only JOURNEY_ADMIN_PASSWORD (random >=24 characters), and JOURNEY_SHOPIFY_WEBHOOK_SECRET through Vercel. JOURNEY_ENABLED must remain unset/false until launch checks pass. No secrets in this public repository.
- Configure Shopify's signed orders/paid webhook to the production /api/journey endpoint, verifying the source shop and matching the webhook signing secret. Do not send customer records to any extra analytics services.
- Review analytics consent and privacy policy in every target market. This is pseudonymous tracking, not anonymous. Do not store free-text chat questions, skin conditions, answers, emails, addresses, IPs, raw search terms or URL parameters. Ensure infrastructure logs and backups do not retain request bodies. Restrict dashboard access, rate-limit public ingestion and admin login at the edge, and check the processor agreements and deletion process before launch.
- The API currently refuses events until all required configuration exists. Dashboard: /api/journey, HTTP Basic username sovah and the environment password. Use HTTPS only.

## Shopify integration (not yet installed)
1. Add integrations/shopify/sovah-journey.js as a theme asset, load deferred before sovah-chat.js in snippets/sovah-chat-loader.liquid; keep window.SOVAH_JOURNEY_ENABLED = false until launch gates are satisfied. Do not create a session or send analytics without Shopify analytics consent. Verify behavior on reload, consent withdrawal including across tabs, localized routes, cart updates and accelerated checkout. Reconcile stale cart attributes and test failed network requests; ensure no checkout delay. Review session duration and retention with privacy owner.
2. In sovah-chat.js use window.SovahJourney?.track("chat_open") when the user actually opens the chat, not on automatic display. Call window.SovahJourney?.question(message) on the user-send paths; classification is local and only the allowlisted broad topic is transmitted, never raw text. Call window.SovahJourney?.recommendation(url) for rendered product and routine cards; only a same-origin product handle is transmitted. Record add_to_cart only after the actual Shopify cart request succeeds; the helper listens to the existing cart:update event only for successful product-form-component, sovah-chat, and sovah-routine-quiz sources.
3. In the routine quiz record quiz_start on first user interaction and quiz_complete on successful result. Never send answers. Track product handle on successful cart add. Instrument ordinary cart additions using the existing theme cart success event, avoiding duplicate events. The helper records checkout_click on the actual cart checkout button, not verified checkout start; accelerated checkout and new-tab session continuity must be tested separately.
4. Confirm the journey ID reaches paid order note attributes. Check paid webhook HMAC, retries, duplicate order IDs, partial/refunded orders and differing currencies. The order total is gross order value, not net revenue. Do not infer causation from a chat and purchase in the same journey.
5. The public endpoint accepts only fixed event shapes, but origin and UUID checks are not proof of authenticity. Add edge abuse protection and test ingestion flooding, authentication, and authorization. Ensure purchase events are accepted only from verified Shopify webhooks.

## Acceptance checks
- No analytics requests/storage on denied consent.
- With consent, page/product, chat, quiz, cart and checkout appear under the same ID; after successful payment, signed webhook adds a paid order. Denied consent never blocks buying.
- Withdrawal deletes associated data and removes cart marker; test reopening, multi-tab, signed webhook races and retry behavior.
- Anonymous admin request returns 401; missing secrets prevent recording; test wrong password and HTML escaping.
- Redis expires data within policy; current design uses 30 days since last activity and keeps at most 80 events per session. Review data TTL including backups and automated cleanup. Dashboard only summarizes up to 100 newest sessions.
- Test invalid webhook, malformed payloads, duplicate delivery, retry and abuse limits. Confirm browser does not send chat message or quiz answer strings. 
- Test in preview before releasing the Shopify theme. Nothing here reconstructs historical order #1006.

## Status
Draft backend and storefront helper only. Storage, secrets, webhook, actual Shopify hooks, build and end-to-end testing still required. No live tracking enabled.

## 2026-12-09 implementation update
Marketplace credential aliases and a separate backend enable gate are implemented. Google referrers without explicit attribution tags are classified as google_search_unknown, not automatically organic. Browser tracking is opt-in and disabled by default; local question-category classifier, product handle extraction, successful cart source and checkout-click hooks are implemented in the helper. Confirmed production database credentials and payment webhook are still missing. A rate-limited Shopify theme edit may have left uncommitted changes to assets/sovah-chat.js and assets/sovah-journey.js; inspect before resuming, do not publish partial edits. Review Vercel plan eligibility before release. End-to-end tests have not run.
