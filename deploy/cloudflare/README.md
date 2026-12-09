# SOVAH Analytics — Cloudflare Workers Free (draft)

This adapter reuses the already tested analytics route and existing Upstash Redis database. It does not move or alter the existing chatbot deployment. No live tracking is authorized merely by deploying this Worker.

## Create the Worker
1. Sign in at https://dash.cloudflare.com/ and select Workers & Pages > Create application > Import a Git repository.
2. Connect only the GitHub repository lucvrielink/sovah-ai-bot. Select branch feature/customer-journey-analytics, not main. Worker name sovah-analytics. Keep Workers Free; do not activate paid services.
3. Build root: repository root. Deployment command: npx wrangler@4 deploy --config deploy/cloudflare/wrangler.jsonc. Wrangler must be >=4.36.0 to support the rate limit bindings. No custom domain or DNS changes are required.
4. The Worker serves /api/journey on its assigned workers.dev hostname. Keep JOURNEY_ENABLED=false and the Shopify theme flag false during installation.

## Secret configuration
Set secrets directly in the Cloudflare dashboard, never in the repository or chat:
- JOURNEY_REDIS_URL and JOURNEY_REDIS_TOKEN: the matching REST URL and read/write token from the existing Upstash database. The Vercel Marketplace integration's environment variables are not automatically copied to Cloudflare. Do not copy the read-only token or redis:// connection string.
- JOURNEY_ADMIN_PASSWORD: unique randomly generated password of at least 24 characters, held by the merchant.
- JOURNEY_SHOPIFY_WEBHOOK_SECRET: the actual Shopify webhook signing secret for the intended subscription, not a random substitute. Use Shopify admin to set up a minimal-field orders/paid subscription only after matching signing credentials and the receiving endpoint are available.

## Release gate
Confirm the Upstash region, processor agreements, international transfer safeguards and the store privacy disclosures. Cloudflare Workers runs globally by default; do not claim EU-only processing. Check that logs and backups do not retain personal information unnecessarily. Rate-limit bindings are approximate per Cloudflare location; the Redis script also enforces an aggregate daily budget. Test the actual Cloudflare runtime on the free tier (10ms CPU per invocation), including dashboard auth, Redis EVAL, signed test order, duplicate delivery, denied consent and withdrawal. Reject invalid HMAC, test expired sessions, checkout races and real storefront behavior.

After a successful dry run, switch the Shopify tracker endpoint to the assigned Worker HTTPS URL; verify changes in the theme before explicitly enabling the Worker and theme flags. Do not publish unrelated pending Shopify edits without reviewing them. The original chatbot and its API still need a separate commercially suitable hosting decision. No customer data should be collected in this draft installation. The existing Redis database may be used for synthetic testing only until release checks pass.
