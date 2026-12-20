# SDR E-commerce Starter

A runnable local demonstration connecting a storefront, public SDR values, validated product catalog, secure server-side admin SDK, and schema-driven browser dashboard.

## Health probes

The starter exposes two unauthenticated, non-sensitive probes for hosting platforms:

- `GET /health/live` returns `200 { "status": "ok" }` when the Node.js process can serve requests.
- `GET /health/ready` checks that the SDR value store and image-storage directory are accessible. It returns `200 { "status": "ready" }` when both checks pass, or `503 { "status": "not_ready" }` when a dependency check fails.

Use liveness to detect a stuck or stopped process and readiness to keep an instance out of traffic while its local storage is unavailable. Both endpoints accept only GET, return minimal JSON, and send `Cache-Control: no-store` so intermediaries do not reuse stale health state. They do not verify external databases, Redis, backups, or a deployment provider; configure provider-specific checks for those dependencies.

## Run locally

Requires Node.js 20+.

1. From the repository root, install workspace dependencies:

   ```sh
   npm install
   ```

2. Set three independent secrets (each at least 32 characters, except the demo password which must be at least 16):

   macOS/Linux:
   ```sh
   export SDR_ADMIN_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
   export SDR_SESSION_SECRET="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
   export SDR_DEMO_PASSWORD="$(node -e 'console.log(require("node:crypto").randomBytes(24).toString("base64url"))')"
   ```

   PowerShell:
   ```powershell
   $env:SDR_ADMIN_TOKEN = (node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")
   $env:SDR_SESSION_SECRET = (node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")
   $env:SDR_DEMO_PASSWORD = (node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))")
   ```

3. Start the server:
   ```sh
   npm start --workspace @sdr/example-ecommerce-starter
   ```

4. Open `http://localhost:3000` for the storefront and `http://localhost:3000/admin` for the admin login. Use the password held in `SDR_DEMO_PASSWORD`.

The demo uses strictly shaped signed, HttpOnly, SameSite=Strict cookies (duplicate session-cookie names are rejected, with exactly one separator and canonical 43-character base64url session ID and signature), an in-memory rolling eight-hour session refreshed on authenticated requests, clears malformed, invalid, or expired cookies on the next request, and uses a per-session CSRF token required for admin writes. The session store is capped at 10,000 active sessions and expired sessions are purged when a new login is created; when full, new logins are temporarily denied with `503` and `Retry-After` until a session expires. Login is limited to five failed attempts per remote address in a 15-minute window. Login and logout forms reject duplicate credential fields and unexpected parameter names to avoid ambiguous form parsing. The in-memory limiter tracks at most 10,000 address buckets; while full, new untracked addresses are temporarily denied until a bucket expires. For integration testing or constrained demos, `SDR_LOGIN_MAX_TRACKED_ADDRESSES` and `SDR_LOGIN_WINDOW_MS` can override the bucket cap and window; both must be positive safe integers. Responses also include a restrictive Content Security Policy, clickjacking protection, MIME-sniffing protection, and a referrer policy. HSTS and Secure cookies are enabled when `NODE_ENV=production`. Sessions and rate-limit state are cleared on restart. For integration testing or constrained demos, `SDR_SESSION_MAX_ACTIVE` and `SDR_SESSION_TTL_MS` can override the session cap and lifetime; both must be positive safe integers.

## What it demonstrates

- The developer defines editable keys and validation in `schema.js`.
- Only values explicitly marked `public: true` are returned to the storefront.
- Product catalog values are validated server-side, including a strict field allowlist, unique safe IDs, non-blank names, bounded descriptions and finite numeric prices, plus optional trimmed HTTPS or canonical local-media image URLs. Unknown product properties are rejected rather than silently published.
- The product editor accepts an HTTPS image URL or a canonical UUID-based local media path; upload responses are checked against the same strict local-path format before assignment, and the storefront renders images without requiring a storage provider. The structured product editor shows live per-product validation for IDs (including duplicates), names, descriptions, prices, and image URLs, marks invalid fields accessibly, and retains server-side validation as the authority. It also shows a live accessible per-product image status and a catalog-wide summary of missing and invalid image URLs; it validates the same safe HTTPS/local-media URL rules used by image previews, and updates as image assignments and product rows change. Validation feedback also refreshes immediately when an image is removed, selected from the library, or uploaded, so accessibility errors never remain stale after a valid replacement. Admins can remove an image assignment from a product without deleting the underlying stored file, which avoids breaking other references to the same image.
- The starter exposes an authenticated `POST /sdr/images` upload endpoint and serves uploaded files from `/media/:id`. The admin dashboard includes a media library backed by authenticated `GET /admin/images`, showing each stored image's URL, verified MIME type, size, modification time, and the product names and IDs that currently use it. The library search matches product names and IDs, making it easier to find assets by their assigned products. The library also includes an independent usage filter for all images, images assigned to products, or unused images; it can be combined with text search. Admins can permanently delete an uploaded file from the library with `DELETE /admin/images/:id`; this route requires the admin session and CSRF token. Deletion returns `409 SDR_IMAGE_IN_USE` with the affected product IDs while any product still references that local media URL; remove or update those references before retrying. The authenticated `/admin/image-usage` endpoint reports current image count and bytes, plus used/unused local image counts and local product assignments, valid external image assignments, invalid image assignments, and products without images to the admin dashboard; it is not public. The library and usage totals refresh after successful uploads and deletions; the admin view shows aggregate storage quota progress and remaining image/byte capacity, and ignores stale usage responses when refreshes overlap. The local image adapter accepts JPEG, PNG, GIF, and WebP, verifies file signatures, and enforces a 5 MiB per-image default limit, a 1,000-image count limit, and a 500 MiB aggregate storage limit. Uploads that exceed the configured count or aggregate quota return HTTP `507 Insufficient Storage`; deleting an unused image makes its quota available again. It also refuses to serve symbolic links from the media directory, revalidates stored file size and MIME signatures on every read and media-library listing, skips entries concurrently removed or replaced by symlinks, and uses bounded reads that cannot allocate beyond the configured per-image limit, omits oversized or signature-mismatched files from the library, and excludes symlinks from usage totals. Media responses include `nosniff` and `Cross-Origin-Resource-Policy: same-origin` headers, and use an inline filename derived only from the generated media ID. Uploads are written to private temporary files and atomically renamed into their public media IDs only after the complete write succeeds. Quota checks are serialized across adapter instances in the same Node.js process when they target the same resolved directory; separate processes or hosts still require a shared storage adapter with atomic quota enforcement.
- Set `SDR_IMAGE_DIR` to a persistent directory, `SDR_IMAGE_MAX_BYTES` to a positive per-image byte limit, `SDR_IMAGE_MAX_COUNT` to a positive image-count limit, and `SDR_IMAGE_MAX_TOTAL_BYTES` to a positive aggregate byte limit. These quotas are enforced by the included local adapter; a multi-instance or external object-storage adapter must enforce shared quotas atomically across instances. Replace the local adapter with an object-storage implementation of `put`, `get`, and `delete` for production/serverless deployments. Image storage is separate from SDR value storage and publishing.
- The browser dashboard uses a same-origin bridge; the SDR bearer token never reaches browser code.
- Login, permission check, and CSRF validation are demonstrated in the sample server.

## Store backups

The authenticated admin dashboard can download a JSON backup of every managed store value and restore a compatible backup. Backups use the `sdr-store-backup` format, version 1, include a creation timestamp, and must contain exactly the keys defined by the current store schema. The backup envelope itself also rejects unknown top-level fields. Download and restore both enforce a 1 MiB UTF-8 JSON size limit, so every generated backup fits the restore endpoint. Restore accepts the exact `application/json` media type (with optional parameters), rejects lookalike media types, and requires valid UTF-8 rather than silently replacing malformed byte sequences. Restore requires the admin session and CSRF token, requires plain JSON-shaped backup objects without accessors, symbols, hidden properties, or inherited properties, snapshots own data descriptors before reading values to avoid invoking Proxy get traps, validates every value against the current schema before writing, and attempts to roll back already-written keys if a storage write fails. Invalid backup data returns HTTP 400; storage failures return HTTP 500, and an incomplete rollback is explicitly treated as a server-side failure rather than a client error. Because the generic adapter contract does not provide multi-key transactions, restore is not crash-atomic; keep an independent copy of important data and use a transactional storage adapter when strict atomic restore is required. These backups contain SDR-managed values only: uploaded image files in the separate image-storage directory, demo credentials, sessions, and other server configuration are not included. Back up the image directory and deployment secrets separately if you need a complete operational recovery. Treat downloaded backups as sensitive store data and keep them outside public web roots.

## Production integration checklist

This local demonstration is intentionally small. Before production use:

- Replace the in-memory demo session store and single demo password with your application's established identity provider and durable session system.
- Add account management, password hashing, MFA where appropriate, session revocation, rate limiting and audit logs.
- Configure HTTPS, secure cookies, trusted proxy handling and CSRF/origin checks for your deployment.
- Use a durable private storage adapter. The included JSON file adapter requires a persistent writable filesystem and is not durable on ephemeral serverless storage.
- Never expose `SDR_ADMIN_TOKEN` or `SDR_SESSION_SECRET` in browser code or public environment variables.

For Vercel, Cloudflare, and other immutable/serverless deployments, use a durable external storage adapter or Git-backed publishing adapter; SDR does not directly rewrite deployed static files. Product image URLs must point to an HTTPS image host that permits browser delivery.

This is an integration starter, not a complete checkout, payment, inventory, or production authentication product.


## HTTP server limits

The starter sets explicit HTTP timeouts to reduce exposure to slow or stalled clients: the default header timeout is 60 seconds, the full request timeout is 120 seconds, and keep-alive idle time is 5 seconds. Override them with positive safe-integer millisecond values using `SDR_HTTP_HEADERS_TIMEOUT_MS`, `SDR_HTTP_REQUEST_TIMEOUT_MS`, and `SDR_HTTP_KEEP_ALIVE_TIMEOUT_MS`. The header timeout cannot exceed the request timeout, and `PORT` must be an integer from 1 through 65535. Invalid values cause startup to fail immediately instead of silently selecting an unintended port. The server also limits each socket to 1,000 requests before closing it. Choose values that match expected upload sizes, client latency, and the hosting platform's own limits.

## Graceful shutdown

The starter handles `SIGTERM` and `SIGINT` by stopping the HTTP listener, closing idle keep-alive connections, and allowing active requests to finish. After 10 seconds, remaining server connections are closed so container and process supervisors can complete shutdown. Deployments should still configure a termination grace period longer than the application's expected in-flight request duration.

The graceful shutdown handlers are covered for both `SIGTERM` and `SIGINT` by the starter integration tests.
