# cloud-mail production update control

This repository is the automation/control repository for the production `ainima-mail` Worker. It does **not** merge the upstream application tree into the fork. Each run checks out an immutable commit from `maillab/cloud-mail` directly.

## Automatic checks

`.github/workflows/auto-update-production.yml` checks the latest stable upstream release every day at 02:17 UTC. It also supports manual dispatch:

- `check`: resolve, classify, build, and dry-run the selected release; never contacts Cloudflare.
- `deploy`: deploy an explicitly reviewed stable tag/SHA from `main`, after the `production` environment approval.

The initial lock is `v3.0.0` at commit `e68099edb3dc59c4064ccdcab663f79a6e0ededc`, which is the version currently deployed to `ainima.de`.

The schedule is intentionally **automatic review/build/report**, not unattended production code execution. Arbitrary Worker JavaScript can alter authentication, mail handling, or D1 data even when Wrangler configuration is unchanged.

## Safety gates

A release is automatically classified as `hard_blocked` and reported as a GitHub issue if it changes any of the following:

- Wrangler configuration, routes, cron triggers, compatibility settings, D1/KV/AI/assets/R2 bindings;
- package manifests or lockfiles;
- database initialization, migrations, SQL, or schema-related code.

Other upstream source changes are classified as `requires_review`. The schedule builds them without Cloudflare credentials, runs syntax checks and a Wrangler dry-run, and creates a review issue. It never deploys them. A reviewer must manually dispatch `deploy` from `main` with the exact release tag and full commit SHA, then approve the `production` environment.

The deploy job captures the active 100%-traffic deployment and D1 Time Travel bookmark before deployment. It never streams Wrangler output into GitHub logs. After deployment it verifies that the active deployment is the candidate version, then checks bindings, custom domain, schedules, D1 required columns, `PRAGMA quick_check`, public settings API, frontend feature marker, and unauthenticated rejection. A failed smoke test promotes the exact previous active version back to production.

The lock file advances through the GitHub Contents API only after verification succeeds. A failed deployment therefore remains retryable and cannot silently mark an unverified release as deployed.

## GitHub configuration

Configure these on the `production` environment:

- Secret: `CLOUDFLARE_API_TOKEN`
- Variable: `CLOUDFLARE_ACCOUNT_ID`
- Required reviewer: the production operator account

The token must be able to deploy the Worker and query/update the bound D1/KV/AI resources. Do **not** add `JWT_SECRET`: the existing Dashboard-managed binding is preserved through `keep_vars = true`, and the value must not enter GitHub Actions logs or repository files.

The production configuration is `ops/production/wrangler.toml`. It is copied next to the checked-out upstream `mail-worker` source before Wrangler runs. It pins the existing Worker, domain, D1, KV, AI, assets, and cron configuration.

## Review issues and recovery

When a release needs review, the workflow creates one deduplicated issue containing the exact candidate SHA and changed filenames. No Cloudflare deployment is attempted by the scheduled run.

Worker rollback uses `wrangler versions deploy <previous-active-version-id>`, which promotes the previous immutable version without mutating it. The workflow uploads only sanitized recovery metadata: the D1 Time Travel bookmark, active deployment allocation, and verification result. It never uploads the private mail database export or raw credential-bearing logs.
