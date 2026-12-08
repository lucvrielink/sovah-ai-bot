# SOVAH customer journey analytics — draft, not enabled

## Deployment gates
- Do not merge or publish until the code has passed TypeScript/build tests and the consent, checkout, security, and retention tests below.
- Configure a private EU-region Redis REST database supporting pipeline and multi-exec; set server-only JOURNEY_REDIS_URL, JOURNEY_REDIS_TOKEN, JOURNEY_ADMIN_PASSWORD (random >=24 characters), and JOURNEY_SHOPIFY_WEBHOOK_SECRET through Vercel. No secrets in this public repository.
- Configure Shopify's signed orders/paid webhook to the production /api/journey endpoint, verifying the source shop and matching the webhook signing secret. Do not send customer records to any extra analytics services.
- Review analytics consent and privacy policy in every target market. This is pseudonymous tracking, not anonymous. Do not store free-text chat questions, skin conditions, answers, emails, addresses, IPs, raw search terms or URL parameters. Ensure infrastructure logs and backups do not retain request bodies. Restrict dashboard access, rate-limit public ingestion and admin login at the edge, and check the processor agreements and deletion process before launch.
- The API currently refuses events until all required configuration exists. Dashboard: /api/journey, HTTP Basic username sovah and the environment password. Use HTTPS only.

## Shopify integration (not yet installed)
1. Add integrations/shopify/sovah-journey.js as a theme asset, load deferred in layout/theme.liquid. Do not create a session or send analytics without Shopify analytics consent. Verify behavior on reload, consent withdrawal including across tabs, localized routes, cart updates and accelerated checkout. Reconcile stale cart attributes and test failed network requests; ensure no checkout delay. Review session duration and retention with privacy owner.
2. In sovah-chat.js use window.SovahJourney?.track("chat_open") when the user actually opens the chat, not on automatic display. Use chat_question with an allowlisted broad topic only, never raw text. Use chat_recommendation with a valid catalog product handle where available. Record add_to_cart only after the actual Shopify cart request succeeds.
3. In the routine quiz record quiz_start on first user interaction and quiz_complete on successful result. Never send answers. Track product handle on successful cart add. Instrument ordinary cart additions using the existing theme cart success event, avoiding duplicate events. Use Shopify customer events or a verified checkout action for checkout_start (distinguish click from confirmed start).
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
