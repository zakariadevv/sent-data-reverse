# Deployment readiness checklist

This checklist is intended for developers integrating SDR into an existing website. Work through it for each environment (development, staging, and production). A green CI run verifies the repository's automated checks in CI; it does not certify your hosting provider, account configuration, network, or operational procedures.

## Health checks and traffic routing

- Configure the host's liveness probe to call `GET /health/live`; it confirms the process can answer HTTP requests.
- Configure readiness to call `GET /health/ready`; the e-commerce starter checks the SDR value store and image-storage directory and returns HTTP 503 when either check fails.
- Do not treat a successful starter probe as proof that external Redis, a remote database, backups, or a publishing provider is healthy. Add provider-specific checks for every external dependency your deployment uses.
- Keep health responses public but minimal; never include secrets, filesystem paths, tokens, or internal exception messages.
- Require health responses to use `Cache-Control: no-store` so a proxy or browser cannot reuse stale readiness state.

## 1. Choose the correct persistence model

- [ ] Identify whether the application runs on a persistent server filesystem, ephemeral container filesystem, or immutable/serverless runtime.
- [ ] For the local file adapter, place the data directory outside the public web root and restrict filesystem permissions to the application account.
- [ ] Confirm that the directory survives process restarts, redeployments, and host replacement. If it does not, do not use it as the authoritative production store.
- [ ] For multiple instances or machines, use a genuinely shared durable storage implementation. Do not treat a local file adapter or a shared network path with uncertain locking semantics as distributed storage.
- [ ] If using Redis storage, configure Redis persistence, backups, ACLs, private networking, TLS where appropriate, and a connection lifecycle owned by the application.
- [ ] Keep storage and publishing separate. A successful storage write does not imply a source-code change or deployment.

## 2. Protect management access

- [ ] Terminate public traffic over HTTPS and configure trusted proxy handling correctly.
- [ ] Generate independent, high-entropy secrets for the SDR server credential and the host application's session signing/encryption needs.
- [ ] Store secrets in the host's secret manager or protected environment configuration. Never commit them or place the SDR bearer token in browser code.
- [ ] Put the admin page and same-origin bridge behind the application's real login and authorization system.
- [ ] Make the bridge authorization callback validate the current session and the user's permission on every request; deny by default on missing, expired, or invalid sessions.
- [ ] Enforce CSRF protection for cookie-authenticated state-changing requests. Use secure cookie settings appropriate to the deployment, including Secure over HTTPS.
- [ ] Configure rate limiting and abuse controls at the application, gateway, or edge layer. The optional SDR handlers do not replace a complete identity and abuse-prevention system.
- [ ] Decide how credentials are rotated and how access is revoked after staff or service changes.
- [ ] Keep private values out of the public schema. Only set `public: true` for values intended to be readable by every website visitor.

## 3. Validate publishing and runtime behavior

- [ ] Confirm which component reads the updated values after a write: the same process, other application instances, a build pipeline, or an external publishing adapter.
- [ ] For multiple instances, test that every instance reads from the same authoritative storage.
- [ ] If using Redis Pub/Sub, account for transient delivery: disconnected subscribers can miss events. Implement reconciliation/reload from authoritative storage or use a durable event mechanism when required.
- [ ] Test the behavior when storage succeeds but event publication fails. Do not assume the committed write was rolled back.
- [ ] For immutable/serverless hosting, use an external durable store or a deliberate Git-backed/remote publishing integration. Do not rely on temporary local files.
- [ ] Document propagation delay, consistency expectations, rollback behavior, and what happens when the publishing destination is unavailable.

## 4. Protect uploaded media separately

- [ ] Configure the image directory or external object-storage adapter independently from SDR value storage.
- [ ] On persistent servers, confirm uploaded files survive redeployments and are included in backup/recovery procedures.
- [ ] On multi-instance or serverless deployments, use shared object storage or another shared durable media service; local media directories are not automatically shared.
- [ ] Enforce authentication and CSRF controls on upload and delete operations through the host application.
- [ ] Set per-image, image-count, and aggregate-byte quotas appropriate to available capacity.
- [ ] Ensure shared media adapters enforce quotas atomically across all writers, not only within one process.
- [ ] Test deletion behavior when a product or other record still references an image. Remove or update references before deleting the asset.

## 5. Backups and recovery

- [ ] Identify every persistent data class: SDR overrides, product/catalog data, uploaded media, and any external storage or publishing metadata.
- [ ] Back up each data class using a mechanism appropriate to its storage provider; backing up SDR JSON values alone does not back up uploaded media.
- [ ] Protect backups with access controls and encryption appropriate to the data they contain.
- [ ] Define retention, recovery point, and recovery time objectives.
- [ ] Perform a restore drill in a non-production environment and verify restored values, media references, and application behavior.
- [ ] Document who can initiate a restore and how conflicting or stale data is handled.

## 6. Observe and test operations

- [ ] Monitor application errors, failed authorization, rate-limit events, storage failures, Redis connection/reconnect errors, and publishing failures.
- [ ] Avoid logging bearer tokens, session secrets, passwords, CSRF tokens, or private managed values.
- [ ] Test startup with missing/invalid configuration and verify that the application fails safely.
- [ ] Test storage outages, Redis disconnections, process restarts, and deployment rollbacks.
- [ ] Verify health checks reflect dependencies that are actually required for serving traffic.
- [ ] Keep Node.js and dependencies updated; review security advisories and rerun the full test suite before releases.

## 7. Release gate

Do not mark an environment production-ready until the applicable items above are verified and the owner of each operational responsibility is known. Record the tested host, adapter, configuration version, backup date, and restore-test result alongside the deployment record.

A completed checklist is evidence of a reviewed deployment configuration, not a guarantee that failures or security incidents are impossible.


## HTTP request limits

- Configure header, request, and keep-alive timeouts that fit expected payload sizes and client latency; avoid unlimited or excessively long request windows.
- Confirm `PORT` is a valid TCP port (1–65535) and the hosting platform passes the intended value.
- Confirm the hosting proxy/load balancer timeouts are compatible with the application timeouts and upload limits.
- Keep a finite per-socket request limit and monitor unexpected connection churn after changing it.

## Process termination

- Configure the process manager or container to send `SIGTERM` (or `SIGINT` for an interactive stop) and allow the starter's graceful shutdown handler to run.
- Set the platform termination grace period to exceed the application's expected in-flight request duration; the starter force-closes remaining HTTP connections after 10 seconds.
- Verify that deployments stop routing new traffic before termination and that long-running requests have an explicit timeout compatible with the platform grace period.
