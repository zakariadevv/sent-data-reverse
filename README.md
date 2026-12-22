# Sent Data Reverse (SDR)

**Manage approved data in any website or application through a control panel, without editing its original source code.**

Sent Data Reverse (SDR) is an open-source, embeddable data-management engine for websites and applications of many kinds. A developer exposes selected, validated values to an authorized management interface. An authorized owner or operator can update those values while the developer retains control of the application's source code, layout, and business logic.

> **Core idea:** Change approved application data from the control panel, not by editing the original code.

## Project status

SDR has a working implementation beyond the initial foundation stage. The repository currently includes a schema-driven core runtime, local file and shared-storage adapter contracts, authenticated HTTP APIs, a browser client SDK, a server-side admin SDK and bridge, a browser admin dashboard, optional Redis storage and Pub/Sub packages, and an integrated e-commerce starter with product, media, backup, and session-security workflows.

The project is still evolving and is **not a blanket production-readiness guarantee**. Before deploying, review the security and hosting boundaries documented below, connect the host application's real identity/authorization and CSRF controls, configure durable backups, and validate the chosen storage and publishing strategy in the target environment. Deployment-specific publishing adapters for immutable/serverless platforms remain environment-dependent; changing stored SDR data does not itself modify source code or trigger a deployment.

## Design principles

- **Developer-controlled:** only values explicitly registered by the developer can be changed.
- **Schema-driven:** registered values have types, defaults, and validation rules. `maxLength` is string-only. The product catalog editor validates product fields and prevents saving, adding, removing, or reordering products while an image upload is in progress, and visibly disables conflicting controls, including image URL editing and any already-open media picker, until the upload finishes. The editor restores each control to its prior enabled or disabled state afterward. Admin presentation metadata is validated too: `editor: "textarea"` is for string values and accepts an optional `rows` integer from 2 to 20; `editor: "products"` is for array values. String fields with `maxLength` also show an accessible live character count in the admin dashboard. Custom `validate` constraints must be functions that return `true` to accept a value (or a message to reject it). The core checks each default against its custom validator when the registry is created and snapshots schema definitions/defaults, so later mutations to the original schema object cannot silently change the registry's types, public visibility, or defaults.
- **File-oriented:** human-readable project configuration and portable data formats are preferred where practical.
- **Provider-neutral:** no mandatory database, cloud host, or vendor.
- **Safe by default:** authentication, validation, access boundaries, and durable storage are core requirements.
- **Deployment-aware:** immutable/serverless hosts require a suitable remote or Git-backed publishing adapter; SDR will not pretend their local files are writable.
- **Open source:** MIT licensed.

## Deployment readiness

Before exposing an SDR integration to real users, follow the [deployment checklist](docs/DEPLOYMENT_CHECKLIST.md). It covers the host's storage model, secrets and HTTPS, application-owned authentication and CSRF, media persistence, Redis delivery limits, backups, restore drills, and operational monitoring. A successful local demo or CI run does not validate the configuration of a particular hosting provider.

## Intended workflow

1. A developer integrates SDR into an existing website, web app, or other application.
2. The developer registers the data keys that are safe and meaningful to manage.
3. SDR exposes those keys through a protected management API and schema-driven admin interface.
4. An authorized owner or operator edits values in the admin panel.
5. The configured storage and propagation adapters make committed values available to connected application instances.

The exact publishing behavior depends on the host and adapter. A change to stored data is not automatically a source-code deployment.

## Repository structure

```text
sent-data-reverse/
├── docs/                         # Product vision and architecture
├── packages/
│   ├── core/                     # Schema registry, file/shared adapters, HTTP API
│   ├── client/                   # Public browser bindings and live updates
│   ├── admin/                    # Server-side SDK and authenticated bridge
│   ├── admin-ui/                 # Schema-driven browser dashboard
│   ├── redis-storage/            # Optional Redis-backed storage
│   └── redis-transport/          # Optional Redis Pub/Sub transport
├── examples/
│   └── ecommerce-starter/        # Integrated storefront, admin, media and backup demo
├── .github/workflows/            # CI checks and tests
├── package.json                  # npm workspaces and root scripts
├── LICENSE
└── README.md
```

## Current core usage

The core registry validates object and array values as recursively JSON-safe data before persistence; sparse arrays, accessors, cycles, non-finite numbers, and values JSON would silently omit or rewrite are rejected. The core registry can use the local JSON file adapter:

```js
import { createSdr } from "@sdr/core";
import { createFileAdapter } from "@sdr/core/file-adapter";

const sdr = createSdr({
  schema: {
    "store.title": { type: "string", default: "My store", maxLength: 80 }
  },
  adapter: createFileAdapter({
    // Keep this directory private and outside the public web root.
    directory: "./var/sdr-data"
  })
});

await sdr.setValue("store.title", "Summer collection");
console.log(await sdr.value("store.title"));
```

The file adapter stores JSON values in safely encoded filenames, uses private file permissions, and atomically replaces individual files. Per-key exclusive lock directories coordinate ordinary writes/deletes and conditional compare-and-set/compare-and-delete operations across processes sharing the same local filesystem. If a process crashes while holding a lock, the adapter fails safely with `SDR_FILE_LOCK_TIMEOUT` after the configured `lockTimeoutMs` (default 10 seconds); inspect and remove the stale `.lock` directory only after confirming no writer is active. This is local-filesystem coordination, not distributed locking: do not rely on it across machines, network filesystems with uncertain locking semantics, or ephemeral serverless filesystems. It does not provide cross-process notifications or multi-key transactions. Back up the data directory using your host's normal backup process.

## Shared storage and pub/sub adapter

For multi-instance deployments, compose a shared storage implementation with any pub/sub transport using `@sdr/core/shared-adapter`. The storage backend is responsible for durable reads/writes; the transport is responsible for delivering change events to the other instances.

```js
import { createSdr } from "@sdr/core";
import { createSharedAdapter } from "@sdr/core/shared-adapter";

// Implement these two interfaces with your chosen database and message broker.
const storage = createYourSharedStorage();
const transport = createYourPubSubTransport();

const sdr = createSdr({
  schema,
  adapter: createSharedAdapter({ storage, transport })
});
```

The storage object must provide `get(key)` and `set(key, value)`; `delete(key)` is optional. The transport must provide `publish(event)` and `subscribe(listener)`. SDR sends validated change events with a per-instance source identifier and ignores its own broker echo. Remote events are schema-validated before local subscribers are notified.

This helper is provider-neutral and does not bundle a broker or database. It does not make local file storage distributed, guarantee broker delivery/order, or turn a publish failure into a rollback: the storage write may already be committed. Use durable shared storage and a transport whose delivery guarantees match your deployment needs.

## Release preparation

The [release process](docs/RELEASE_PROCESS.md) describes synchronized package versioning and the GitHub Actions release-validation workflow. The workflow runs the full checks and produces inspectable npm package archives; it intentionally does not publish packages automatically.

## Development approach

The current implementation already covers the core runtime, local file persistence, shared adapter contracts, authenticated management endpoints, browser bindings, the server-side admin bridge, the admin dashboard, optional Redis adapters, and an integrated e-commerce starter. These components are covered by the repository's automated checks and tests.

The main remaining work is to strengthen the release and deployment story:

1. Add and validate deployment-specific publishing adapters where a host requires Git-backed or remote persistence.
2. Exercise supported adapters against real target environments, including failure, reconnect, backup, and restore scenarios.
3. Improve integration guides and operational documentation for hosting, secrets, identity, authorization, CSRF, observability, and recovery.
4. Define release/versioning guarantees and publish a stable package/release workflow.

Treat each deployment integration as a separate capability with explicit guarantees; do not assume local filesystem semantics, durable messaging, or automatic source-code deployment on every host.

## License

MIT. See [LICENSE](LICENSE).


## Authenticated management HTTP API

The optional Node.js handler is exported from `@sdr/core/http-handler`. It exposes the schema and registered values, and accepts validated updates or resets.

```js
import { createServer } from "node:http";
import { createSdr } from "@sdr/core";
import { createFileAdapter } from "@sdr/core/file-adapter";
import { createSdrHandler } from "@sdr/core/http-handler";

const sdr = createSdr({
  schema: {
    "site.title": { type: "string", default: "My website", maxLength: 80 }
  },
  adapter: createFileAdapter({ directory: "./var/sdr-data" })
});

const server = createServer(createSdrHandler({
  sdr,
  // Load this from a secret manager or environment variable.
  token: process.env.SDR_ADMIN_TOKEN
}));
server.listen(3000);
```

All routes require an `Authorization: Bearer <token>` header. The token must contain at least 32 characters. Routes include `GET /sdr/schema`, `GET /sdr/values`, `GET /sdr/stored-values` (raw override state, including whether each key has an override), `GET /sdr/values/:key`, `PUT /sdr/values/:key`, and `DELETE /sdr/values/:key` to restore the schema default. The default request-body limit is 64 KiB. Both the core API and the authenticated admin bridge reject malformed UTF-8 request bodies before JSON parsing or writing; invalid byte sequences return HTTP 400. A conditional PUT can include `expectedStoredValueExists` and, when true, `expectedStoredValue`; conditional DELETE (reset) accepts the same expectation fields in its JSON body. Stale updates or resets return HTTP 409 with code `SDR_CONFLICT`. Conditional writes require atomic `compareAndSet`, and conditional resets require atomic `compareAndDelete`; unsupported adapters return HTTP 501.

Deploy behind HTTPS, keep the token server-side, and never embed it in browser JavaScript. The handler does not enable CORS or provide user accounts, roles, token rotation, rate limiting, or audit logs. Those are deployment/application responsibilities before exposing an admin panel to multiple users.


## Browser SDK: public website bindings

The `@sdr/client` package connects existing DOM elements to values that the developer has explicitly marked public. Public visibility is **opt-in**; every schema key is private unless `public: true` is set.

```js
import { connectSdr } from "@sdr/client";

// HTML: <h1 data-sdr="site.title">Fallback title</h1>
const sdrClient = connectSdr({
  transport: "sse", // instant updates through Server-Sent Events
  // Or omit transport and use pollInterval: 5_000 for polling
  onUpdate: (publicValues) => renderYourDynamicContent(publicValues)
});

// Optional: stop polling when the page/app is torn down.
sdrClient.stop();
```

Register the key on the server:

```js
schema: {
  "site.title": {
    type: "string",
    default: "My website",
    maxLength: 80,
    public: true
  },
  "admin.contactEmail": {
    type: "string",
    default: "owner@example.test"
    // private by default
  }
}
```

The read-only `GET /sdr/public/values` route returns only opted-in values and requires no admin credential. The browser SDK sends no bearer token, writes text using `textContent`, and restricts attribute bindings to a safe allowlist. Use `data-sdr-attr="title"` or `aria-label` for supported attributes. It deliberately does not support arbitrary HTML, event handlers, or URL attributes.

The client can call `onUpdate(values)` on the first fetch and whenever the public values change. Polling is sequential (no overlapping fetches) and defaults to disabled. Set `transport: "sse"` to use the native `EventSource` API with `GET /sdr/public/events`; the client applies the initial public snapshot and subsequent snapshots, and closes the stream when `stop()` is called. EventSource automatically retries interrupted connections. The default `transport: "poll"` preserves the fetch-based behavior. The endpoint contains public website content: never mark secrets, personal data, internal settings, or authorization data as public. The authenticated management API remains server-side only. The local file adapter does not broadcast changes between processes or machines, so SSE is immediate only for changes observed by the same running registry instance; multi-instance deployments need a shared pub/sub-capable adapter or another propagation layer.


## Server-side Admin SDK

Use `@sdr/admin` only in trusted server-side code. It wraps the authenticated management API and supports reading schema/current values/raw override metadata, updating a key (optionally with an expected stored value), and resetting a key to its default.

```js
import { createSdrAdmin } from "@sdr/admin";

const admin = createSdrAdmin({
  baseUrl: process.env.SDR_API_URL,
  token: process.env.SDR_ADMIN_TOKEN
});

const schema = await admin.getSchema();
const values = await admin.getValues();
await admin.setValue("site.title", "New title");
await admin.resetValue("site.title");
```

Keep `SDR_ADMIN_TOKEN` in server environment variables or a secrets manager. Never bundle this package or its token into browser JavaScript, public configuration, or client-side environment variables. Put the admin interface behind your application's own login/session and authorization layer; this SDK is an API client, not a user identity or role-management system.


## Authenticated application bridge for an admin UI

The `@sdr/admin/http-handler` export lets an application expose a same-origin JSON API to its admin frontend without placing the SDR bearer token in the browser. The host application remains responsible for login, sessions, CSRF protection where cookie authentication is used, and role/permission checks.

```js
import { createServer } from "node:http";
import { createSdrAdmin } from "@sdr/admin";
import { createSdrAdminHandler } from "@sdr/admin/http-handler";

const admin = createSdrAdmin({
  baseUrl: process.env.SDR_API_URL,
  token: process.env.SDR_ADMIN_TOKEN
});

const server = createServer(createSdrAdminHandler({
  admin,
  // Replace with your framework's real session + permission check.
  authorize: async (request) => {
    const session = await getYourApplicationSession(request);
    return Boolean(session?.user?.canManageSite);
  }
}));

server.listen(3000);
```

The bridge provides `GET /sdr/admin-api/schema`, `GET /sdr/admin-api/values`, `GET /sdr/admin-api/stored-values`, and per-key GET/PUT/DELETE routes. Unsupported methods on known collection routes return HTTP 405 with an `Allow: GET` header, and unsupported per-key methods return HTTP 405 with `Allow: GET, PUT, DELETE`. Request bodies on unsupported methods and unknown routes are drained without buffering before the response. Per-key routes enforce the same 1–128 character key format as the core schema, and malformed or unsupported keys are rejected; unknown paths return HTTP 404. Conditional PUT and DELETE requests forward the expected raw stored value; stale saves or resets are returned as HTTP 409 so the UI can reload instead of silently overwriting another editor's change. Its authorization callback is called for every matching request. It does not create users, sessions, roles, CSRF defenses, or rate limits. Do not use a placeholder authorization callback in production; connect it to the application's established identity system and protect cookie-authenticated writes against CSRF. The bridge does not enable CORS.

Every bridge response also includes `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, and a restrictive JSON-only Content Security Policy. PUT requests and DELETE requests with a body must use `Content-Type: application/json` (or an `application/*+json` media type); unsupported body media types receive HTTP 415. The optional `maxBodyBytes` setting must be a positive safe integer and defaults to 64 KiB; oversized bodies are drained without buffering excess bytes before HTTP 413 is returned. These headers are defense-in-depth, not a replacement for the host application's session, CSRF, authorization, and HTTPS controls.


## Browser admin dashboard

The `@sdr/admin-ui` package provides a small schema-driven browser interface. It renders string, number, boolean, object, and array fields from the registered schema, and supports saving or resetting each value through the authenticated application bridge.

Install/use the package in your frontend bundle and mount it only on a page already protected by your application's login and authorization:

```js
import { mountSdrAdminUI } from "@sdr/admin-ui";
import "@sdr/admin-ui/styles.css";

const dashboard = mountSdrAdminUI({
  root: document.querySelector("#sdr-dashboard"),
  apiBase: "/sdr/admin-api",
  // Supply your framework's CSRF header when cookie-authenticated writes require it.
  headers: () => ({ "x-csrf-token": readCsrfToken() })
});

// When leaving the page/component:
// dashboard.destroy();
```

The dashboard uses same-origin credentials and never accepts or stores an SDR bearer token. Schema field descriptions, live character counters, and JSON validation feedback are linked to their corresponding controls with `aria-describedby`, so assistive technologies can announce relevant guidance and validation context when a field receives focus. Invalid product fields also use `aria-errormessage` to point directly to their live product-validation message; the relationship is removed again when the field becomes valid. Product IDs and names are marked required, IDs expose a matching native pattern and guidance, and prices expose required numeric bounds plus a decimal input hint for mobile keyboards. The product editor also lets an owner duplicate a product as a starting point for a similar item; the copy receives a blank ID so the owner must assign a unique ID before saving, and duplication is disabled at the 100-product limit or during uploads. It also exposes labelled product regions, contextual labels for product removal, image-file selection, image upload, image-library filtering, image selection and applying a selected image, contextual image-removal controls, and polite upload feedback. Image-library controls reference that live status with `aria-describedby`, and the local filter is capped at 128 characters. These labels stay synchronized when a product name changes. The dashboard test suite verifies these associations for text, JSON, and product controls. Product descriptions use a multiline textarea (four visible rows) with the existing 500-character limit. The product editor also announces the current catalog size (out of its 100-product limit) through a polite live status. At the 100-product limit, the status explains that a product must be removed before another can be added, and the disabled Add product control exposes the same reason as its accessible name while referencing the live status. Object and array fields include live JSON shape/syntax feedback and a formatter; save, reset, and JSON-format actions expose field-specific accessible names; malformed JSON or a mismatched root type is flagged before saving. It loads raw override metadata and sends conditional saves and resets, so if another editor changes a value first, it receives the conflict and reloads the latest state for review. This protection requires an atomic compare-and-set storage adapter; the local file adapter does not currently provide cross-process compare-and-set. The application bridge must be mounted on the server and its `authorize` callback must check the real user session and permissions on every request. The host application must also enforce CSRF protection for cookie-authenticated writes. Object and array values are edited as JSON. This is a functional starter UI, not a complete identity provider, multi-user role system, audit log, or production visual design system.


## Try the integrated e-commerce starter

A runnable example that connects a storefront, public SDR values, product catalog validation, the server-side Admin SDK, and the schema-driven admin dashboard is available in [examples/ecommerce-starter](examples/ecommerce-starter/README.md). It demonstrates the authentication integration boundary explicitly; connect your own session and CSRF middleware before enabling admin writes.


## Optional Redis Pub/Sub transport

The separate `@sdr/redis-transport` package adapts connected node-redis v4+ publisher/subscriber clients to the shared transport contract. It is optional and does not add Redis as a core dependency or provide persistent storage.

Install `@sdr/redis-transport` and `redis` in the server application, create two connected Redis clients (typically a publisher and a duplicated subscriber), and pass them to `createRedisTransport({ publisher, subscriber })`. Compose that transport with `createSharedAdapter({ storage, transport })`, where `storage` is still a durable shared storage implementation. See [the Redis transport guide](packages/redis-transport/README.md) for a complete example.

Redis Pub/Sub is transient: disconnected subscribers can miss messages. Treat shared storage as the source of truth and add reconciliation or a durable messaging system if your application cannot tolerate missed notifications. The application owns Redis client connection and shutdown.


## Optional Redis storage adapter

The separate `@sdr/redis-storage` package implements the shared storage contract with a connected node-redis v4+ client. Install it alongside `redis` in your server application. It stores JSON values under a configurable key prefix and supports `get`, `set`, and `delete`.

```js
import { createSdr } from "@sdr/core";
import { createSharedAdapter } from "@sdr/core/shared-adapter";
import { createRedisStorage } from "@sdr/redis-storage";
import { createRedisTransport } from "@sdr/redis-transport";

const storage = createRedisStorage({ client: redisClient, prefix: "my-site:sdr:" });
const transport = createRedisTransport({
  publisher: redisPublisher,
  subscriber: redisSubscriber
});

const sdr = createSdr({
  schema,
  adapter: createSharedAdapter({ storage, transport })
});
```

Use a connected Redis client for storage and a dedicated duplicated subscriber connection for Pub/Sub. The application owns all connections and their shutdown. Configure Redis persistence, backups, access control, and network security to meet your durability and security requirements; this adapter alone does not configure them. Redis Pub/Sub remains transient and is not a durable event log.


## Conditional updates and concurrent editors

For storage adapters that implement atomic `compareAndSet(key, expectedStoredValue, nextValue)`, the core supports optimistic concurrency checks. Read the raw stored override with `getStoredValue(key)`, then pass that exact value as `expectedStoredValue` when saving. If another writer changed it first, SDR rejects the write with an error whose `code` is `SDR_CONFLICT`.

```js
const previous = await sdr.getStoredValue("store.title");

try {
  await sdr.setValue("store.title", "Updated title", {
    expectedStoredValue: previous
  });
} catch (error) {
  if (error.code === "SDR_CONFLICT") {
    // Reload the latest value and ask the editor to review the conflict.
  } else {
    throw error;
  }
}
```

The Redis storage adapter implements this operation atomically with a Redis Lua script. The local file adapter implements compare-and-set and compare-and-delete using per-key exclusive lock directories shared by processes on the same local filesystem. A crashed writer may leave a lock behind; after the lock timeout, operations fail safely and require an operator to verify and remove the stale lock. This is not a distributed lock and is not suitable for multi-machine or ephemeral serverless storage. Existing unconditional writes still use last-write-wins semantics when they are not issued with an expected stored value. The authenticated HTTP API exposes raw override metadata at `GET /sdr/stored-values`; the Admin SDK and same-origin bridge forward conditional updates, and the Admin UI reloads the latest state after an HTTP 409 conflict.
