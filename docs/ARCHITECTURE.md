# SDR architecture

## Product scope

SDR is a general-purpose data management and synchronization layer, not an e-commerce engine. The core does not assume what a key represents or which kind of application consumes it. A schema may describe content, configuration, records, or other JSON-compatible application data.

The developer owns the application integration: which keys exist, which are editable, which are public, how values are validated, and how the application reacts to updates. The management panel edits registered data; it does not edit application source code or replace application business logic.


## High-level flow

```text
Existing website or application
    |
    | developer registers editable values
    v
SDR core registry <----> storage adapter
    ^
    |
Protected management API
    ^
    |
Admin panel (untrusted client)
    |
Authorized site owner
```

## Components

### Core runtime
Owns the schema registry, defaults, validation, effective values, and change notifications within the current process.

### Storage adapter
Persists overrides. The core depends on a small adapter contract rather than a specific database or hosting provider.

### Management API
Authenticates management requests, exposes only safe schema metadata, and delegates validation and persistence to the core.

### Admin panel
Reads the schema and current values, renders appropriate controls, and sends edits to the API. It is never an authorization boundary.

### Publishing adapter
Makes committed changes available to the website in the target deployment model. This is distinct from storage and must define atomicity, durability, and propagation behavior.

## Data model

Each registered key should define:
- stable key
- type
- default value
- validation constraints
- optional editor metadata (label, description, group, order)

Persisted values are overrides. If no override exists, the core returns the registered default. During registry creation, defaults are checked against their declared types and custom validators. The core snapshots each definition and deep-clones its default so later mutation of the caller's schema object cannot change the active registry's schema or public/private access policy.

## Security boundaries

- Public website reads must not expose admin credentials or private values.
- Management endpoints require authentication and server-side authorization.
- Unknown keys are rejected.
- Inputs are validated on every write.
- File adapters must prevent path traversal and use private storage locations.
- CORS is an additional browser policy, not authentication.
- Production deployments need documented rate limiting, auditability, secret rotation, and operational backup practices.

## Deployment verification

Deployment readiness is environment-specific. Use [the deployment checklist](DEPLOYMENT_CHECKLIST.md) when integrating SDR into a host. In particular, verify persistence for both managed values and uploaded media, ensure the host's identity layer authorizes every management request, and test recovery from a backup. CI validates repository behavior in its configured environment; it cannot prove that a target host has persistent disks, correct proxy/TLS settings, durable Redis configuration, or working external credentials.

## Consistency

An adapter must state whether it supports atomic single-key writes, cross-process notifications, transactions, and durable persistence. The core must not imply guarantees that the adapter does not provide.

## Local JSON file adapter

The first storage implementation is available from `@sdr/core/file-adapter`.

- Each managed key maps to a base64url-encoded JSON filename; raw keys are never used as filesystem paths.
- Writes use a unique temporary file, restrictive file mode, file sync, and rename to replace one value atomically on filesystems that support atomic rename.
- The configured directory must be private and outside the public web root.
- This adapter is intended for a persistent local server filesystem. Ephemeral serverless filesystems are not durable storage.
- It currently provides no cross-process change notifications, distributed locking, multi-key transactions, or remote replication.

## Shared adapter event propagation

The core storage adapter may optionally implement both `publish(event)` and `subscribe(listener)` to propagate committed changes across registry instances. The event shape is `{ key, value, reset?, source }`; `source` is an instance identifier used to ignore a broker's echo back to the writer. The core validates every received key and value against its local schema before notifying local subscribers. Remote events notify listeners but do not write back to storage or republish, preventing event loops.

A shared adapter is responsible for delivering events to the other instances that share the same data source, and should preserve event ordering for each key where its transport supports that guarantee. Publishing happens after the local storage operation and local notification; a publish failure therefore means the local write may already be committed and must be handled as a propagation failure, not assumed to be a rollback. Applications should use a durable shared storage implementation alongside a compatible pub/sub transport when running multiple processes or machines.

The built-in JSON file adapter remains local-process/local-filesystem storage and does not gain cross-process notifications from this optional contract. Supplying a shared adapter is an integration responsibility; SDR does not require or bundle Redis, a hosted database, or a particular message broker.

## Management API security boundary

The optional Node HTTP handler is a server-side management interface. It requires a bearer secret of at least 32 characters, compares tokens with a timing-safe comparison, disables caching, limits JSON request bodies, and exposes only schema-registered keys through the core registry. It does not implement multi-user identity, role-based access control, token rotation, rate limiting, audit history, or CORS. Deploy behind HTTPS and keep the token out of browser bundles. A production multi-user admin panel needs an identity and authorization layer in front of this handler.


## Public website read path and browser SDK

The core schema supports an explicit `public: true` flag. The default is private. `publicValues()` returns only opted-in keys; the Node HTTP handler exposes these through read-only `GET /sdr/public/values`. This route is intentionally separate from the authenticated management API and must never contain secrets or personal/internal data.

The `@sdr/client` browser package fetches this public subset and applies `data-sdr="key"` bindings. Text bindings use `textContent`; attribute bindings are limited to a small allowlist and reject event/URL attributes. The client accepts no admin token and cannot write values. Optional polling provides bounded refresh behavior. The client can call an application `onUpdate(values)` callback initially and only when the public-value snapshot changes. Requests are coalesced to avoid overlapping fetches. The Node HTTP handler additionally exposes `GET /sdr/public/events` using Server-Sent Events, with an initial snapshot and later public snapshots after registry notifications. This is an in-process notification path, not distributed pub/sub: the local file adapter does not notify other processes or machines, so multi-instance deployments need a shared event adapter or external propagation layer.


## Server-side Admin SDK

`@sdr/admin` is a convenience client for the authenticated management endpoints. It carries the bearer token only in server-side requests and offers schema/value reads, validated writes, and resets. It does not implement end-user authentication, sessions, roles, or an admin UI. Applications must enforce their own login and authorization before exposing management actions. The package must not be shipped to browser bundles.


## Application-owned admin bridge

The `@sdr/admin/http-handler` package export creates a same-origin server-side bridge from an admin frontend to the server-side Admin SDK. The bridge invokes the host application's `authorize(request)` callback on every matching request and only proceeds when it returns `true`. It never sends the SDR bearer token to the browser.

The host application must implement real session validation and permission checks in that callback. Cookie-authenticated write routes also need CSRF protection supplied by the host framework/application. The bridge has a bounded JSON body parser, no-store responses, no CORS enablement, and no built-in identity provider, session store, RBAC, CSRF mechanism, or rate limiter. The callback is a security-critical integration point, not a substitute for the application's identity system.


## Schema-driven admin dashboard

The optional `@sdr/admin-ui` browser package reads schema and current values from the host application's authenticated bridge. It creates text, number, boolean, and JSON editors with save/reset actions. It uses DOM text nodes and element properties rather than injecting HTML, and sends same-origin requests with same-origin credentials. It has no knowledge of the SDR server bearer token.

The dashboard is a frontend component, not an authentication boundary. The host app must protect the page, validate sessions and permissions in the bridge's authorization callback, and provide CSRF protection for cookie-authenticated mutations. Its optional stylesheet is deliberately small and can be replaced by the host application's design system.


## Optional Redis Pub/Sub transport

The separate `@sdr/redis-transport` package adapts node-redis v4+ clients to the shared adapter's publish/subscribe interface. It is not part of the core runtime and does not implement storage. Applications provide connected publisher and subscriber clients and own their lifecycle.

Redis Pub/Sub messages are transient; subscribers may miss messages while disconnected. The shared storage remains authoritative. Deployments that require guaranteed event replay need a durable messaging mechanism or a reconciliation strategy that reloads values from storage.


## Optional Redis storage adapter

The separate `@sdr/redis-storage` package implements the storage contract over a connected node-redis v4+ client. It JSON-serializes values, uses a configurable key prefix with URL-encoded SDR keys, returns `undefined` for missing keys, and supports deletion. It is composed with `createSharedAdapter` and a transport such as `@sdr/redis-transport`; storage and notifications remain separate concerns.

The adapter does not create or manage Redis clients, configure Redis persistence, provide distributed transactions/locking, or make Pub/Sub durable. Applications own connection lifecycle, Redis ACL/network security, persistence and backups. Use a dedicated subscriber connection for Redis Pub/Sub.
