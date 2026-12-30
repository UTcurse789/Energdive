# SES / Listmonk authentication release gate

Base: latest merged main (SES migration and prior dashboard no-cache changes). No production changes were made.

## Local safety changes
- Remove broad public HTML CDN cache header; private auth, dashboard and API routes use no-store. Authenticated responses also receive no-store middleware headers.
- Profile reads use Clerk ID; cached UI, saved articles and account deletion cannot cross an identity by email.
- SES email login and onboarding OTPs use the existing otp_codes table with five-minute expiry, attempt/request limits, isolated purposes and atomic consumption. Existing pre-release in-memory codes must be re-requested.
- Magic login verifies the DB row and Clerk email match the verified address before any account mutation or ticket creation. The legacy email-only ticket route fails closed. Standard Clerk verification remains required.

## Before production deployment (no separate staging environment)
- Confirm the database has migrations/009_production_optin_system.sql otp_codes table (do not run migrations blindly).
- Check server env: EMAIL_PROVIDER=ses, AWS_REGION, SES_CONFIGURATION_SET, correct verified SES_FROM_EMAIL or FROM_EMAIL, valid AWS IAM credential chain; MARKETING_EMAIL_PROVIDER=listmonk and all approved Listmonk URL/list credentials. Never put secrets in Git. `LISTMONK_TX_TEMPLATE_ID` must be unset or set to the verified compatible template #8 (energdive-marketing-html-v3); older #5 and #7 render failures on Listmonk v6.0.0. Direct SES and Listmonk preview were independently delivered to an approved private Gmail inbox, with SPF/DKIM/DMARC pass.
- Old application-side Brevo contact writes now route through Listmonk compatibility functions. Legacy webhook URLs remain; verify Zoho callback response consumers. Registered marketing requires database verification and preferences; partial/holding are private create-only lists (6/7). Existing suppressed/unowned records are not changed. Historical Brevo batch importer is retired; do not run bulk migration scripts without separate approval.
- Check Cloudflare cache rules and reverse proxy: bypass caches for /api/*, /dashboard*, /energclub/dashboard*, /onboarding*, /auth*, /verify-access*, /membership-access*, all authenticated requests and auth cookies. No forced Cache Everything or edge TTL ignoring origin no-store. Once approved, purge stale private route responses in the affected environment.
- Use the isolated local database and development Clerk accounts before any production release. Run node --test scripts/test-ses-auth-isolation.mjs and auth redirect tests. Use two test accounts in separate browser contexts then repeat switching in the same browser. Verify /api/user/profile, dashboard, saved articles and private route cache headers per identity; reject anonymous and mismatched OTP. Check no edge cache HIT on private requests. Check Google and Clerk email sign-up including CAPTCHA.
- Send a single SES smoke-test OTP to a verified authorized test address, then log in. Verify receipt and sender. No bulk marketing sends.
- Review unrelated legacy migration/transactional workflow test failures separately before launch. Do not silently change list eligibility or notification recipients to make tests pass.
- Obtain explicit production approval, preserve rollback build and environment, and verify the two-account smoke test again. If prior cross-account exposure occurred, preserve relevant logs, review affected sessions and cache rules, and handle any incident response through the authorized team.
