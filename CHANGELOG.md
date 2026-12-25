# Changelog

## Unreleased

- Update Vite to 8.4.5 for fixes to CSS hot reload and build license-file discovery.

- Schedule weekly dependency updates with the existing two-day npm cooldown and a seven-day cooldown for Docker images and GitHub Actions.

- Reject blank pairing accounts, deployment targets and policy canaries instead of silently dropping the selection. Check GitHub import scopes in the simulator too.
- Show help for every offline FakeCo command and reject missing or blank option values before reading inputs or writing output.
- Keep fleet rows, policies, placement metrics and activity inside narrow console windows. Show navigation labels on phones.
- Move from the TypeScript native preview to stable 7.1.2, use pnpm 12.30.1 throughout and pin the AWS control-plane image to Node.js 22.24.0.

- Stop policy rollout when the canary still reports readiness for an earlier generation or a concurrent edit supersedes the applied policy.

- Update the AWS and WebSocket clients and the Worker test toolchain. The new Miniflare dependency pins pull in the patched semver 7.8.6 through sharp.
- Bound automatic pong replies from stalled authenticated AWS runtime peers with ws 8.23.2; verify that flooding closes the peer while the listener remains available. Refresh compatible dependencies and CI actions while retaining Worker security overrides. Thanks @SebTardif (#46).
- Require active workspace lifecycle evidence before child readiness and clear stale stored readiness when a workspace becomes inactive. Thanks @valkyriweb.
- Patch the remaining Undici and Zod tooling vulnerabilities and refresh compatible AWS, Worker, authentication, validation, and WebSocket dependencies within the release cooldown.

- Preserve the native GitHub Actions job budget for CodeQL scans.

- Batch main CodeQL analysis weekly while preserving PR and manual scans.

- Patch the Worker test toolchain with Vite 8.2.4 and Vitest 4.1.12 to prevent editor command injection and unauthenticated mock-server code injection.
- Update compatible AWS SDK, Worker tooling, Node.js types, and TypeBox dependencies while retaining patched transitive dependency overrides.
- Retry malformed or unarchived Cloudflare audit messages individually, acknowledge only successful archive writes, and share validation and stable archive formatting with the AWS consumer.

- Preserve successful GitHub invocation outcomes when bookkeeping or audit export fails, and return bounded warnings without retrying the action or replacing its original failure.

- Bound Cloudflare state-capacity scans to 128-entry pages and select the oldest entry without sorting the entire namespace; keep insertion atomic while preserving existing limits and eviction policy. Reads remain linear, so qualify the additional list-call latency before deployment.

- Refresh compatible AWS SDK, Worker, database, validation, development, pnpm, and GitHub Actions dependencies; patch Miniflare's Sharp/Undici dependencies and source-map-js to clear the tooling audit.
- Refresh stale runtime credentials before claiming work and stop every outstanding agent process group when a connection ticket is rejected, including delayed or overlapping shutdowns. Thanks @SebTardif.
- Resume and buffer early AWS runtime WebSocket messages without letting closed or overflowing reconnects evict a healthy runtime. Thanks @SebTardif.
- Keep deletion-time workspace inspection from relaunching the appliance installer. Thanks @SebTardif.
- Report capped GitHub member imports as truncated even when the final page is short. Thanks @SebTardif.
- Fix duplicate Slack replies when Cloudflare cleanup overlaps a replayed runtime completion, while preserving failed-delivery retries.
- Refresh AWS SDK and development dependencies, pin pnpm to 11.25.0, update the AWS control-plane container to Node.js 22.23.2, and apply the AWS credentials Action's account-ID handling and retry fixes.
- Pin pnpm to 11.13.1 so fresh installs do not select the broken 11.13.0 executable release.
- Abort hung Cloudflare terminal WebSocket upgrades after 15 seconds, matching the AWS handshake budget. Thanks @SebTardif.
- Pin the reviewed Crabbox appliance to OpenClaw, Slack, and `diagnostics-otel` `2026.7.1` with upstream managed-ClawRouter and SQLite plugin-metadata migration backports plus provider-compatible route probes.
- Harden AWS FakeCo admission with explicit verified-email handling for Cognito UserInfo, a locked Slack-off first-canary path without placeholder secrets or ingress, and ALB cookie-shard logout to an unauthenticated landing page.
- Add a protected-main FakeCo Crabhelm control-plane image publisher with a dedicated OIDC identity, landed-source fencing, native Linux/AMD64 BuildKit SBOM/provenance output, exact immutable ECR binding, canonical digest/platform proof, fail-closed vulnerability threshold, and non-secret handoff artifact.
- Add a locked disposable FakeCo AWS foundation with exact GitHub OIDC deploy/teardown identities, external digest-pinned ECR and Linux/AMD64 manifest proof, bounded workload and CloudFormation roles, capped retention/cost settings, offline render/verify/teardown planning, and manual standard-only workflows that never read secret values.
- Add AWS as an alternative per-installation control-plane backend with a singleton ECS/Fargate service, ALB OIDC and WebSockets, PostgreSQL RDS, private S3 stores, and SQS audit delivery; Cloudflare remains the reference backend, and active-active shared-fleet operation is unsupported.
- Separate public example configuration from private deployment values, use documented public model identifiers, and keep live validation identifiers out of source.
- Harden the public Worker boundary with exact HTTPS console/runtime origin isolation, cross-site mutation rejection, minimum-strength bootstrap HMAC admission, and non-cacheable OAuth redirects.
- Isolate the OpenClaw runtime under a dedicated unprivileged service account and lock agent-workspace egress to loopback, DNS, NTP, DHCP, and TCP 443 with instance-metadata endpoints denied before credentials land. Root-owned boot policy and live-rule readiness checks fail closed by default; `CRABHELM_EGRESS_LOCKDOWN=off` is the explicit escape hatch.
- Add managed, metadata-only OpenTelemetry trace and metric export through the pinned offline `diagnostics-otel` plugin plus an optional bearer-authenticated Prometheus-compatible aggregate fleet endpoint.
- Add first-class ClawRouter inference: explicit full-model-to-canonical-provider mapping, per-fleet routing policy and per-claw model/provider/budget state, stable project attribution, hash-only epoch-scoped child credential registration and rotation, exact-router live inference readiness proof, desired/observed health and bounded usage visibility, AWS parameters/secrets, and removal of the duplicate Crabhelm-owned edge model proxy.
- Add per-claw appliance manifest, archive, and bootstrap-Node digest overrides so one allocated claw can canary a reviewed release before the fleet default changes.
- Add per-claw credential rotation: bumping the credential epoch (console button, `POST /api/claws/<id>/rotate-credentials`, or admin RPC) drives one release-pinned in-place reinstall that re-fetches rotated Worker secrets before the claw reports ready again.
- Allow OpenClaw GitHub organization members through Cloudflare Access and recognize configured administrator identities.
- Add Cloudflare Access identity, signed central Slack ingress, encrypted per-claw HTTPS runtime dispatch, GitHub OAuth with governed tools, confirmation controls, runtime replacement, and live integration status; remove operator-token and raw-credential setup from the console.
- Cancel governed GitHub confirmation polling, grant requests, and execution requests when the OpenClaw tool is cancelled. Thanks @SebTardif.
