# Public listing photo signer

Public pages ask the Cloudflare Worker for short-lived URLs by listing ID. The Worker validates the request and reserves the shared budget in a SQLite Durable Object before contacting Supabase. Each environment uses one persistent object shared by all Worker locations. The object checks the global burst and daily budgets in one transaction. If the limiter is unavailable or cannot verify a reservation, the Worker returns an error before querying Supabase.

The Worker uses the existing server-only `oneoftwo_published_listing_photo_paths(uuid[])` RPC and the private `listing-images` bucket. Clients cannot supply a path or a Supabase target. The authorizing RPC returns opaque paths for published listings only. Draft photo previews and the authenticated `listing-photo-verify-upload` function keep their separate authorization. The old `listing-photo-urls` Supabase Edge entry point is retired and returns `410`. Verify this behavior in any hosted environment that previously exposed it.

## Request budgets

| Scope | Requests | Requested distinct listing IDs |
| --- | ---: | ---: |
| Whole environment | Burst of 120, refilling at 120/min | Burst of 1,200, refilling at 1,200/min |
| Whole environment per UTC day | 1,000 | 5,000 |

Each POST is limited to 4,096 body bytes and 50 IDs before deduplication. Charging distinct IDs before the RPC bounds the potential number of signatures and covers misses and draft IDs. Once admitted, the request consumes budget even if Supabase returns no photo or an error. The reservation contains only the number of requested IDs. All accepted requests for the environment draw from the same object, independent of client address, headers, or request provenance.

On exhaustion the Worker responds with `429` and `Retry-After` in seconds. The browser keeps the listing text available and stops requesting more batches for that load. The daily limits reset at midnight UTC. Malformed requests and CORS preflights do not reach Supabase. These budgets protect upstream work. A single source can consume the shared allowance and make photos temporarily unavailable to other visitors. Rejected requests can still consume Cloudflare quotas.

## Local verification

Run the signer, quota, and frontend tests from the repository root with Node.js. Install the existing decoder dependencies first when running the full photo and editor regression suite.

```text
npm ci --prefix supabase/functions/_shared
node --test "supabase/tests/*.test.mjs"
npm ci --prefix supabase/photo-signer
npm test --prefix supabase/photo-signer
```

Use the isolated fixture or mocked Supabase HTTP responses for local tests. Set `window.OneOfTwoPhotoSignerUrl` in the trusted local web build before a page loads listings. The address must be HTTPS, use the exact `/listing-photo-urls` path, and contain no credentials, query or fragment. Serve the configuration and the frontend from the controlled web build. When the setting is absent, the opaque photo endpoint is unavailable to that build. The legacy photo flow and the owner-only editor remain separate.

For timed-trial acceptance, verify missing and invalid timestamps, a window longer or shorter than three minutes, the instant before opening, the opening instant, and the closing instant. Require `503 photos_unavailable` and zero budget or upstream calls outside a valid window. Delay the quota response, first publication lookup, signing response and final publication recheck across the deadline in tests. Require no subsequent budget or upstream calls and no signed response to the client after the deadline. The fixtures use a controlled clock or local Worker runtime and mock Supabase responses.

## Worker configuration

The `supabase/photo-signer/wrangler.toml` template ships with signing disabled, no public route, and both `workers.dev` and version preview URLs disabled. Supply the following separately in each approved environment before testing a public route.

| Setting | Value |
| --- | --- |
| `PHOTO_SIGNING_ENABLED` | `false` until readiness checks pass, then `true` for the approved trial |
| `PHOTO_SIGNING_TRIAL_START_UTC` | Approved opening time in exact whole-second UTC format `YYYY-MM-DDTHH:mm:ssZ` |
| `PHOTO_SIGNING_TRIAL_END_UTC` | Approved closing time in the same format, exactly 180 seconds after opening |
| `PHOTO_SIGNER_PUBLIC_ORIGIN` | Exact canonical signer origin using HTTPS, with no trailing slash, path or wildcard |
| `PHOTO_SITE_ORIGINS` | Comma-separated exact browser origins served by the approved web builds |
| `SUPABASE_PROJECT_REF` | `fhvevqvezbenxzjfgpwp` for OneOfTwo-Staging |
| `PHOTO_SUPABASE_KEY` | Dedicated Staging-only `sb_secret_` credential stored as a Worker secret |

Set the Supabase secret through the secure Cloudflare prompt or dashboard. Retain the `PHOTO_QUOTA` binding, `PhotoQuota` SQLite namespace, migration tag `v1`, and the singleton object named `photo-signing-budget`. The `global_quota` table keeps the current counters through rollout and rollback. Preserve the legacy `client_quota` table and the old rollback version's `PHOTO_CLIENT_HASH_KEY` binding during the rollback window. The shared limiter uses only `global_quota`. Keep client identifiers out of application logs.

The Worker checks the trial window using its own UTC clock. It accepts a request at the opening instant and closes at the ending instant. With `PHOTO_SIGNING_ENABLED=true`, absent, malformed or inconsistent timestamps cause `503 photos_unavailable` before reading the secret, reserving quota or contacting Supabase. Requests before opening or from the closing instant onward receive the same response. Closing works independently of the operator's computer, network and session.

The Worker checks the deadline before starting each budget or upstream call and before issuing the final response. A call forwarded to Supabase before the deadline can still finish on its server despite the Worker's timeout or abort. The Worker initiates no further upstream calls or issues a signed response after the deadline. Requests already admitted can still consume budget. URLs issued before closing retain their 120-second lifetime and remain subject to the cache behavior described below.

Local acceptance covered 32 Node tests with network access blocked. The deadline cases cover invalid configuration, both UTC boundaries, a slow request body and expiration during quota admission, lookup, signing and publication recheck. The local `workerd` run also admitted 24 of 30 simultaneous batches within the existing 1,200-ID burst and denied six with `429`. A Storage response delayed beyond cutoff yielded `503` with zero delivered signatures. A new request after cutoff yielded `503` with no additional mock lookup or Storage calls. Cloudflare's deployed clock can advance only across I/O, so the hosted trial must confirm the automatic cutoff on the real endpoint. [Cloudflare Worker timers](https://developers.cloudflare.com/workers/runtime-apis/performance/)

### Recorded Staging deployment

The [Staging profile](photo-signer/wrangler.staging.toml) records the disabled setup on 6 December 2026. The current disabled version `a4a2513c-adfb-44c5-964f-3eae4b4f0dc0` serves 100% of traffic for `oneoftwo-photo-signer-staging` and runs the global-budget code from commit `4aa51f831ab518d6d70bdb1961236a1c1e206096`. Its checks recorded `503 photos_unavailable`, no calls to the existing `PhotoQuota` Durable Object, database or Storage, no signatures and a closed listing write gate. Version `8097914c-3730-498d-97bd-e04b85994517` is the earlier disabled version from commit `d2d380ec18107b9eae07bc690079eb646938fac7`. The profile uses the Custom Domain `photos-staging.oneoftwo.com`, allows the local web build at `http://127.0.0.1:8080`, and disables the `workers.dev` and version-preview URLs.

Manage WAF separately from Wrangler. In the `oneoftwo.com` zone, keep the enabled `Block` rule `oneoftwo_photos_staging_block_worker_subrequests` at the start of the custom WAF rules. The expression limits the rule to the Staging photo host and uses Cloudflare's own Worker provenance field. Confirm a matching rule already exists before adding one. Keep the other zone rules and DNS records in place. [Cloudflare WAF for Worker subrequests](https://developers.cloudflare.com/waf/custom-rules/use-cases/block-worker-subrequests/)

```text
http.host eq "photos-staging.oneoftwo.com" and cf.worker.upstream_zone ne ""
```

For a version change, confirm the approved Cloudflare account, script name and active version. Inherit the Supabase secret and Durable Object binding from the verified deployed version. Compare the candidate's code, bindings, disabled switch and route settings before moving traffic. Keep `a4a2513c-adfb-44c5-964f-3eae4b4f0dc0` as the primary disabled rollback point and `8097914c-3730-498d-97bd-e04b85994517` as the secondary point. After rollback, verify `503 photos_unavailable`, zero new budget and upstream calls, the closed listing write gate and disabled alternate URLs. The WAF rule stays in place during a Worker version rollback. [Cloudflare versions and deployments](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/)

Direct IPv4 and IPv6 reached Cloudflare on this hostname and received the disabled `503` response of the legacy version. The host-scoped WAF continues to reject matching traffic at the edge. Cloudflare Custom Domains can skip the target WAF for same-zone Worker subrequests. The candidate must reserve the same global budget for any valid request that reaches it. [Cloudflare Custom Domain security evaluation](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#security-evaluation-of-same-zone-subrequests)

### Historical ingress acceptance record — 6 December 2026

| Control | Evidence | Result |
| --- | --- | --- |
| Disabled Staging endpoint and listing writes | The canonical HTTPS endpoint returned `503 photos_unavailable` at the final check. The Staging write-gate RPC returned `false`. Version `8097914c` stayed deployed throughout this check. | Confirmed |
| Cross-zone rejection | Cloudflare Security Events was filtered by the canonical host and the exact custom WAF rule. The Free plan's last-24-hours sample displayed no matching firewall events. The sample provides no positive execution evidence for this rule. | Pending live evidence |
| Same-zone rejection and client identity | The legacy Worker rejected untrusted client identity before reserving quota. Its local fixtures covered that order and IPv6 `/64` grouping. The disabled handler returned before classification. | Local evidence only |
| Quota and upstream side effects | Existing Cloudflare telemetry for the disabled Staging endpoint shows zero database reads, Storage calls and signatures. The disabled code returns before quota access. There is no sample of an ingress rejection correlated with the quota and upstream counters. | Confirmed for the disabled response only |

The identity and address classification rows describe the legacy limiter. Readiness for the shared-budget candidate depends on the budget invariant and data authorization below. The sampled WAF record remains useful for monitoring the edge rule. [Cloudflare Security Events sampling](https://developers.cloudflare.com/waf/analytics/security-events/)

## Staging rollout after separate approval

1. Confirm the approved commit, OneOfTwo-Staging project `fhvevqvezbenxzjfgpwp`, private bucket, opaque read mode and closed listing write gate. Record the current web build, Storage and listing inventory, and disabled rollback version. Reuse the existing Staging Worker, Durable Object namespace, singleton object and RPC. The rollout requires no database grant or migration changes.
2. Verify the old Supabase signing endpoint is absent or returns a rejection without signatures. If it issues signatures, stop and arrange its retirement under separate approval. Confirm the authenticated upload function is available. Keep the canonical HTTPS origin, exact browser origin allowlist, host-scoped WAF and disabled alternate hostnames.
3. Prepare the approved candidate with `PHOTO_SIGNING_ENABLED=false`. Preserve the existing Durable Object storage and global budget. Review the diff for unexpected route, binding or namespace changes. Move all Staging traffic to the disabled version only after approval. Verify `503 photos_unavailable`, zero budget and upstream calls and the closed write gate before requesting separate approval for an active trial.
4. For the separately approved trial, record the exact three-minute UTC window in the version configuration and set a small operator request budget. Activate the approved trial version before the opening instant and verify the early `503` without a budget call. Once the window opens, use a local site build with the canonical signer URL. Check one published photo's SHA-256, absence of signatures for draft and nonexistent IDs, owner-only draft previews and EN, PL and DE rendering. Any hosted fixture write or unpublish action requires separate approval. Verify saturation and fail-closed behavior with the isolated runtime tests so the hosted allowance remains available.
5. Monitor Worker outcomes, quota usage and Supabase counters. A response of `429` or a missing reservation must have zero lookup and Storage calls. Stop on unexpected issuance, upstream activity without an admission, route exposure, a write-gate change, sensitive log data or exhaustion of the agreed trial budget. On cutoff, first verify automatic `503 photos_unavailable` and zero new budget calls, database reads, Storage calls and signatures. Finish by restoring disabled version `a4a2513c`. On failure, restore that version immediately or use `8097914c` if the primary rollback is unavailable. Verify `503`, zero new upstream calls, disabled alternate URLs and the original Staging inventory with writes closed.

## Unpublishing and cache behavior

The signer checks publication against the database for every admitted request and does not cache lookup results or signed URL JSON. If Storage issues signatures, the Worker rechecks each listing and path before sending them. A completed unpublish or photo replacement between the checks suppresses those URLs. A concurrent change can still occur after the final check. New public signatures are minted for 120 seconds. Older public signatures issued for 300 seconds keep their original validity. Storage URLs are bearer capabilities and an unpublish action does not revoke them by itself.

The signing JSON is `private, no-store`. Image responses have their own CDN and browser cache policy. Supabase documents that Smart CDN can serve an already cached signed response after the token expires until the cache TTL elapses. A CDN purge is independent of browser cache. Bytes a visitor already downloaded cannot be recalled. [Supabase Smart CDN](https://supabase.com/docs/guides/storage/cdn/smart-cdn) · [Supabase cache purge](https://supabase.com/docs/guides/storage/cdn/purge-cdn-cache)

In an authorized fixture trial, obtain separate signed links for an image and warm one exact link in a browser and at the CDN. Leave the other link unused. Unpublish the fixture and confirm a request for a new signature returns an empty result. Check both old links before and after the token expires, and after the observed image cache TTL, using a fresh browser session as well as the original one. Record status, timing, `Cache-Control`, CDN hit status and digest comparisons without saving the links. Local tests can verify issuance expiry and a rechecked publication state. They cannot establish real CDN eviction time. Record actual behavior for the target plan before sign-off. If the required policy is immediate revocation on every image fetch, require a separately designed read proxy that rechecks publication before each response.

## Monitoring, cost and incident response

- Review `photo_signer` events by `status` and `outcome`. Sum `requested`, `signed`, `delivered`, `dbReads` and `storageCalls`. An unpublish or photo replacement can make the delivered count lower than the signed count. In Cloudflare, compare allow/deny totals with Worker requests, Durable Object invocations, SQLite rows and observability ingestion. Enable sanitized numeric counters or structured summaries only. Disable request invocation logs, tracing and raw log exports for this Worker. Never log IPs, quota keys, listing IDs, request/response bodies, authorization headers, secrets, signed URLs or their tokens. Keep each environment's counters separate. [Cloudflare Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
- In hosted Staging, confirm with a disposable signed request that application logs and any configured provider exports redact the raw URL and token. Supabase's hosted log reference includes URL fields for its own API and Storage logs. Report only redaction success or failure, and do not export sample URLs. Stop before production if configured managed logging cannot meet the required redaction policy. [Supabase log field reference](https://supabase.com/docs/guides/observability/log-field-reference)
- Check daily budgets and Supabase cached and uncached egress in the provider dashboards. Starter warnings are 70% of a daily request or ID cap, 70% of a provider quota, and sustained growth in `429` or `5xx` rates. Review the numbers manually on Free where an alert is unavailable. Use the Worker emergency toggle when traffic threatens availability or expenditure. Avoid increasing limits or changing plan without approval.
- At 1,000 admitted batches and 5,000 IDs per day, the signer sends up to 60,000 lookup RPCs and 30,000 Storage signing batch calls in a 30-day month, with at most 150,000 image signatures. The shared limiter makes one logical counter update per accepted reservation. Rejected requests can still consume Worker and Durable Object usage. Account-level Free quotas apply to invocations, duration, SQLite activity and logs. Verify available headroom before the trial. Quota exhaustion can interrupt service or ingestion. [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Observability pricing](https://developers.cloudflare.com/observability/pricing/)
- The application cap limits issuance rather than image downloads. At 100 batches/day, five downloaded images per batch, and 100 kB per image, one download per URL is roughly 1.5 GB over 30 days. At the full daily signature cap, the same assumption gives roughly 15 GB per month. Reusing an issued link adds downloads. Supabase Free lists 5 GB uncached and 5 GB cached egress under separate allowances. Compare real traffic and plan limits before enabling public use. [Supabase pricing](https://supabase.com/pricing) · [Supabase Storage egress](https://supabase.com/docs/guides/storage/serving/bandwidth)
- For an incident, set `PHOTO_SIGNING_ENABLED` false or disable the public route. Confirm the disabled response from more than one network and monitor signed output as in-flight requests drain. Preserve the private bucket, uploads, earlier data, and limiter namespace. This switch stops new issuance; existing links are subject to the lifetimes above. A broader incident may warrant a separately authorized Storage signing-key rotation, revocation of the previous key, and a CDN purge. Rotation alone allows the previous key until revocation. These measures affect existing links beyond the public signer. [Supabase Storage signing keys](https://supabase.com/docs/guides/storage/security/signing-keys)
- For rollback, revert the frontend signer configuration or revert to the last reviewed, protected Worker version while preserving the same quota namespace. Verify disabled behavior if there is no protected version. Keep the legacy Supabase signer retired. No listing data, originals, backups or upload permissions need to change. Re-enable issuance only after repeating the readiness checks.
