# SDR E-commerce Starter

A small existing-style storefront wired to SDR's public content endpoint and schema-driven admin UI.

## What it demonstrates

- The developer registers a strict list of editable store values in `schema.js`.
- The storefront reads only values explicitly marked `public: true`.
- Product catalog changes are validated server-side before storage.
- The admin SDK and SDR bearer token stay on the server.
- The browser admin UI talks to a same-origin application bridge.

## Run locally

Requires Node.js 20+.

1. From the repository root, install workspace dependencies:

   ```sh
   npm install
   ```

2. Create a strong local secret (at least 32 characters) and export it:

   ```sh
   # macOS/Linux
   export SDR_ADMIN_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
   ```

   PowerShell:

   ```powershell
   $env:SDR_ADMIN_TOKEN = (node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")
   ```

3. Start the server:

   ```sh
   npm start --workspace @sdr/example-ecommerce-starter
   ```

4. Open `http://localhost:3000` for the storefront.

The data directory defaults to `examples/ecommerce-starter/var/sdr-data`. It is intentionally outside the public static files. Set `SDR_DATA_DIR` to a persistent private directory in deployment.

## Finish the admin authentication integration

The server example deliberately denies admin access unless the host application attaches a verified `request.session.user.canManageStore === true`. This is a clear integration seam, not a production login system.

Before enabling the admin page:

- Add your framework's real login/session middleware before the SDR bridge.
- Make the session permission check authoritative for every bridge request.
- Enforce CSRF protection on cookie-authenticated PUT and DELETE requests; pass the matching CSRF header through the dashboard `headers()` callback.
- Add rate limiting, audit logging, secure cookie settings, and HTTPS at the host application.
- Bundle `admin-entry.js` with your frontend build and serve its output at the path used by `admin.html`. Serve the admin UI stylesheet from the `@sdr/admin-ui` package as `/admin-ui.css` or adjust the link.
- Do not expose `SDR_ADMIN_TOKEN` to browser code or public environment variables.

The admin bridge uses `SDR_API_URL` if set; otherwise it targets the local server. If the SDR API is hosted separately, configure the URL and network access accordingly.

## Deployment note

The included JSON file adapter requires a persistent writable filesystem. Do not use it as-is on ephemeral serverless storage or assume it can rewrite immutable deployment files. For Vercel, Cloudflare, and similar platforms, configure a durable external storage adapter or a Git-backed publishing adapter appropriate to the deployment model.

This is an integration example, not a complete checkout/payment system, inventory engine, authentication provider, or production-ready store.
