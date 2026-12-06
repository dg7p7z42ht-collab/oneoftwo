# Public listing photo signer

Public pages ask the Cloudflare Worker for short-lived URLs by listing ID. The Worker validates the request and reserves its budget in a SQLite Durable Object before contacting Supabase. Each environment uses one persistent object shared by all Worker locations. The object evaluates the client and global budgets in one transaction. If the limiter is unavailable or cannot verify a reservation, the Worker returns an error without querying Supabase.

The Worker uses the existing server-only `oneoftwo_published_listing_photo_paths(uuid[])` RPC and the private `listing-images` bucket. Clients cannot supply a path or a Supabase target. The authorizing RPC returns opaque paths for published listings only. Draft photo previews and the authenticated `listing-photo-verify-upload` function keep their separate authorization. The old `listing-photo-urls` Supabase Edge entry point is retired and returns `410`. Verify this behavior in any hosted environment that previously exposed it.

## Request budgets

| Scope | Requests | Requested distinct listing IDs |
| --- | ---: | ---: |
| Client IPv4 address or IPv6 `/64` | Burst of 12, refilling at 12/min | Burst of 120, refilling at 120/min |
| Whole environment | Burst of 120, refilling at 120/min | Burst of 1,200, refilling at 1,200/min |
| Whole environment per UTC day | 1,000 | 5,000 |

Each POST is limited to 4,096 body bytes and 50 IDs before deduplication. Charging distinct IDs before the RPC bounds the potential number of signatures and covers misses and draft IDs. Once admitted, the request consumes its budget even if Supabase returns no photo or an error. For a fully replenished client, two full 50-photo page loads fit within the initial ID allowance, with room for a smaller batch. A shared IPv4 address or IPv6 network shares a budget. A client with access to multiple networks still consumes the same global budget.

On exhaustion the Worker responds with `429` and `Retry-After` in seconds. The browser keeps the listing text available and stops requesting more batches for that load. The daily limits reset at midnight UTC. Malformed requests and CORS preflights do not reach Supabase. These budgets protect upstream work. Requests that are rejected can still consume Cloudflare quotas, and heavy distributed traffic can exhaust the global allowance for legitimate visitors.

## Local verification

Run the signer, quota, and frontend tests from the repository root with Node.js. Install the existing decoder dependencies first when running the full photo and editor regression suite.

```text
npm ci --prefix supabase/functions/_shared
node --test "supabase/tests/*.test.mjs"
npm ci --prefix supabase/photo-signer
npm test --prefix supabase/photo-signer
```

Use the isolated fixture or mocked Supabase HTTP responses for local tests. Set `window.OneOfTwoPhotoSignerUrl` in the trusted local web build before a page loads listings. The address must be HTTPS, use the exact `/listing-photo-urls` path, and contain no credentials, query or fragment. Serve the configuration and the frontend from the controlled web build. When the setting is absent, the opaque photo endpoint is unavailable to that build. The legacy photo flow and the owner-only editor remain separate.

## Worker configuration

The `supabase/photo-signer/wrangler.toml` template ships with signing disabled, no public route, and both `workers.dev` and version preview URLs disabled. Supply the following separately in each approved environment before testing a public route.

| Setting | Value |
| --- | --- |
| `PHOTO_SIGNING_ENABLED` | `false` until readiness checks pass, then `true` for the approved trial |
| `PHOTO_SIGNER_PUBLIC_ORIGIN` | Exact canonical signer origin using HTTPS, with no trailing slash, path or wildcard |
| `PHOTO_SITE_ORIGINS` | Comma-separated exact browser origins served by the approved web builds |
| `SUPABASE_PROJECT_REF` | `fhvevqvezbenxzjfgpwp` for OneOfTwo-Staging |
| `PHOTO_SUPABASE_KEY` | Dedicated Staging-only `sb_secret_` credential stored as a Worker secret |
| `PHOTO_CLIENT_HASH_KEY` | Separate Worker secret containing 32 random bytes, encoded as 43 unpadded base64url characters |

Set secrets through the secure Cloudflare prompt or dashboard. Keep the Durable Object binding and namespace stable across revisions. The limiter persists the HMAC-derived identifier for the short client budget, then prunes expired rows on later activity. Raw client addresses and this derived identifier are excluded from application logs.

### Recorded Staging deployment

The [Staging profile](photo-signer/wrangler.staging.toml) records the disabled deployment on 6 December 2026. Worker version `8097914c-3730-498d-97bd-e04b85994517` serves 100% of traffic for `oneoftwo-photo-signer-staging`. It keeps the code from commit `d2d380ec18107b9eae07bc690079eb646938fac7`, the existing `PHOTO_QUOTA` binding and `PhotoQuota` SQLite namespace, and both Staging secret bindings. The profile uses the Custom Domain `photos-staging.oneoftwo.com`, allows the local web build at `http://127.0.0.1:8080`, and disables the `workers.dev` and version-preview URLs.

Manage WAF separately from Wrangler. In the `oneoftwo.com` zone, keep the enabled `Block` rule `oneoftwo_photos_staging_block_worker_subrequests` at the start of the custom WAF rules. The expression limits the rule to the Staging photo host and uses Cloudflare's own Worker provenance field. Confirm a matching rule already exists before adding one. Keep the other zone rules and DNS records in place. [Cloudflare WAF for Worker subrequests](https://developers.cloudflare.com/waf/custom-rules/use-cases/block-worker-subrequests/)

```text
http.host eq "photos-staging.oneoftwo.com" and cf.worker.upstream_zone ne ""
```

For a rebuild or version change, confirm the approved Cloudflare account, script name and active version. Use the same `PhotoQuota` namespace and migration tag `v1`. Inherit the two secrets from the verified deployed version, or supply them through a secure Cloudflare prompt during an approved rebuild. Compare the candidate's code, bindings, disabled switch and route settings before moving traffic. Keep `8097914c-3730-498d-97bd-e04b85994517` as the disabled rollback point for this rollout. After rollback, verify `503 photos_unavailable`, zero upstream counters, the closed listing write gate and disabled alternate URLs. The WAF rule stays in place during a Worker version rollback. [Cloudflare versions and deployments](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/)

Direct IPv4 and IPv6 reached Cloudflare on this hostname and received the disabled `503` response. The disabled response occurs before the Worker's client classification and budget check. Before enabling signing, require separate evidence of cross-zone rejection at WAF and same-zone rejection in the receiving Worker, before quota admission. Require evidence that the trusted classifier handles direct IPv4 and IPv6 `/64` on this hostname. Review the rejection evidence with zero reservations, database reads and Storage calls. Cloudflare Custom Domains can skip the target WAF for same-zone Worker subrequests. [Cloudflare Custom Domain security evaluation](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#security-evaluation-of-same-zone-subrequests)

### Ingress acceptance record — 6 December 2026

| Control | Evidence | Result |
| --- | --- | --- |
| Disabled Staging endpoint and listing writes | The canonical HTTPS endpoint returned `503 photos_unavailable` at the final check. The Staging write-gate RPC returned `false`. Version `8097914c` stayed deployed throughout this check. | Confirmed |
| Cross-zone rejection | Cloudflare Security Events was filtered by the canonical host and the exact custom WAF rule. The Free plan's last-24-hours sample displayed no matching firewall events. The sample provides no positive execution evidence for this rule. | Pending live evidence |
| Same-zone rejection and client identity | The reviewed Worker rejects untrusted client identity before reserving quota. Its existing local fixtures cover that order and IPv6 `/64` grouping. The deployed disabled handler returns before classification. | Local evidence only |
| Quota and upstream side effects | Existing Cloudflare telemetry for the disabled Staging endpoint shows zero database reads, Storage calls and signatures. The disabled code returns before quota access. There is no sample of an ingress rejection correlated with the quota and upstream counters. | Confirmed for the disabled response only |

Keep signing disabled until there is affirmative evidence of cross-zone rejection at WAF and same-zone rejection in the receiving Worker, with no associated quota reservation or Supabase traffic. The runtime evidence must also establish that client classification ignores untrusted forwarding data and consistently groups IPv6 by `/64`. Keep the prior direct IPv4/IPv6 result as transport evidence. [Cloudflare Security Events sampling](https://developers.cloudflare.com/waf/analytics/security-events/)

## Staging rollout after separate approval

1. Confirm the approved commit, OneOfTwo-Staging project `fhvevqvezbenxzjfgpwp`, the private bucket, opaque read mode and the closed listing write gate. Record the current web build, Storage and announcement inventory, rollback artifacts, and the existing status of the old photo signer. Use a separate Cloudflare Worker, Durable Object namespace and secrets for Staging. This rollout uses the existing RPC and requires no new database grants or migrations.
2. Deploy the reviewed Worker with `PHOTO_SIGNING_ENABLED` false and the settings above. Keep both secrets out of the web build, command history and log exports. The Supabase server credential is privileged in that project. Limit operator access to the Worker configuration and runtime.
3. Use a direct Cloudflare-managed HTTPS ingress. Cloudflare sets `CF-Connecting-IP` on the direct request. The Worker rejects missing or invalid client identity and Worker-subrequest markers. Forwarded or application headers supplied by the caller are not a source of identity. Confirm that Pseudo IPv4 does not overwrite the original address. On the controlled hostname, block Worker subrequests with the Cloudflare rules field `cf.worker.upstream_zone` when the route supports it. The field is available to WAF rules before the `CF-Worker` header is added. Check equivalent protections on every active hostname for the Worker, including any preview address. Stop the rollout if a same-zone Worker can set a different client bucket. [Cloudflare HTTP headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/) · [Cloudflare `cf.worker.upstream_zone`](https://developers.cloudflare.com/ruleset-engine/rules-language/fields/reference/cf.worker.upstream_zone/)
4. Verify the old Supabase signing endpoint is absent or returns a rejection without signatures. If an earlier signer is deployed, replace it with the retired entry point or remove only that route under separate approval before exposing the new Worker. The authenticated upload function remains active. Verify a disabled Worker returns `503` without calling upstream, then enable signing for the approved Staging trial and use the explicit URL in the local web build.
5. From two test networks, compare normal and spoofed forwarding headers, IPv6 address changes within one `/64`, and simultaneous requests against the same and different budgets. Confirm no request reaches the RPC or Storage after `429`, a missing binding or the emergency stop. Confirm `Retry-After` is present and readable by the browser for its allowed origin. Verify unknown origins are denied and no alternate hostname bypasses the common quota. A preview or alternate ingress whose trusted client IP behavior is unverified must stay disabled.
6. With the listing gate closed, verify the existing published photo is available to a guest and matches its recorded SHA-256. Check that the public signer returns no URL for draft or nonexistent IDs for the owner, second test account, and guest. Confirm owner-only draft previews and the EN, PL and DE pages. Use a disposable fixture to test unpublishing as described below, or seek separate approval before changing any hosted fixture. Verify both the state of the write gate and the original data at the end of the trial.

## Unpublishing and cache behavior

The signer checks publication against the database for every admitted request and does not cache lookup results or signed URL JSON. If Storage issues signatures, the Worker rechecks each listing and path before sending them. A completed unpublish or photo replacement between the checks suppresses those URLs. A concurrent change can still occur after the final check. New public signatures are minted for 120 seconds. Older public signatures issued for 300 seconds keep their original validity. Storage URLs are bearer capabilities and an unpublish action does not revoke them by itself.

The signing JSON is `private, no-store`. Image responses have their own CDN and browser cache policy. Supabase documents that Smart CDN can serve an already cached signed response after the token expires until the cache TTL elapses. A CDN purge is independent of browser cache. Bytes a visitor already downloaded cannot be recalled. [Supabase Smart CDN](https://supabase.com/docs/guides/storage/cdn/smart-cdn) · [Supabase cache purge](https://supabase.com/docs/guides/storage/cdn/purge-cdn-cache)

In an authorized fixture trial, obtain separate signed links for an image and warm one exact link in a browser and at the CDN. Leave the other link unused. Unpublish the fixture and confirm a request for a new signature returns an empty result. Check both old links before and after the token expires, and after the observed image cache TTL, using a fresh browser session as well as the original one. Record status, timing, `Cache-Control`, CDN hit status and digest comparisons without saving the links. Local tests can verify issuance expiry and a rechecked publication state. They cannot establish real CDN eviction time. Record actual behavior for the target plan before sign-off. If the required policy is immediate revocation on every image fetch, require a separately designed read proxy that rechecks publication before each response.

## Monitoring, cost and incident response

- Review `photo_signer` events by `status` and `outcome`. Sum `requested`, `signed`, `delivered`, `dbReads` and `storageCalls`. An unpublish or photo replacement can make the delivered count lower than the signed count. In Cloudflare, compare allow/deny totals with Worker requests, Durable Object invocations, SQLite rows and observability ingestion. Enable sanitized numeric counters or structured summaries only. Disable request invocation logs, tracing and raw log exports for this Worker. Never log IPs, quota keys, listing IDs, request/response bodies, authorization headers, secrets, signed URLs or their tokens. Keep each environment's counters separate. [Cloudflare Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
- In hosted Staging, confirm with a disposable signed request that application logs and any configured provider exports redact the raw URL and token. Supabase's hosted log reference includes URL fields for its own API and Storage logs. Report only redaction success or failure, and do not export sample URLs. Stop before production if configured managed logging cannot meet the required redaction policy. [Supabase log field reference](https://supabase.com/docs/guides/observability/log-field-reference)
- Check daily budgets and Supabase cached and uncached egress in the provider dashboards. Starter warnings are 70% of a daily request or ID cap, 70% of a provider quota, and sustained growth in `429` or `5xx` rates. Review the numbers manually on Free where an alert is unavailable. Use the Worker emergency toggle when traffic threatens availability or expenditure. Avoid increasing limits or changing plan without approval.
- At 1,000 admitted batches and 5,000 IDs per day, the signer sends up to 60,000 lookup RPCs and 30,000 Storage signing batch calls in a 30-day month, with at most 150,000 image signatures. On Workers Free, the published quotas are 100,000 Worker requests/day and 100,000 Durable Object requests/day, 13,000 GB-s/day of Durable Object runtime, 5 million SQLite rows read/day and 100,000 rows written/day. The limiter only writes to accept or expire a counter. SQLite accounting also includes index updates and deletes. Observability Free includes 0.5 GB/day at the account level. This design targets $0 in additional Cloudflare fees within the Free quotas, which are shared across the account. Exhaustion can interrupt service or ingestion. No paid feature is required for the local test. [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Observability pricing](https://developers.cloudflare.com/observability/pricing/)
- The application cap limits issuance rather than image downloads. At 100 batches/day, five downloaded images per batch, and 100 kB per image, one download per URL is roughly 1.5 GB over 30 days. At the full daily signature cap, the same assumption gives roughly 15 GB per month. Reusing an issued link adds downloads. Supabase Free lists 5 GB uncached and 5 GB cached egress under separate allowances. Compare real traffic and plan limits before enabling public use. [Supabase pricing](https://supabase.com/pricing) · [Supabase Storage egress](https://supabase.com/docs/guides/storage/serving/bandwidth)
- For an incident, set `PHOTO_SIGNING_ENABLED` false or disable the public route. Confirm the disabled response from more than one network and monitor signed output as in-flight requests drain. Preserve the private bucket, uploads, earlier data, and limiter namespace. This switch stops new issuance; existing links are subject to the lifetimes above. A broader incident may warrant a separately authorized Storage signing-key rotation, revocation of the previous key, and a CDN purge. Rotation alone allows the previous key until revocation. These measures affect existing links beyond the public signer. [Supabase Storage signing keys](https://supabase.com/docs/guides/storage/security/signing-keys)
- For rollback, revert the frontend signer configuration or revert to the last reviewed, protected Worker version while preserving the same quota namespace. Verify disabled behavior if there is no protected version. Keep the legacy Supabase signer retired. No listing data, originals, backups or upload permissions need to change. Re-enable issuance only after repeating the readiness checks.
