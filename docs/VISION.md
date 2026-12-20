# Product vision

## What SDR is

Sent Data Reverse (SDR) is an embeddable, provider-neutral data management and synchronization engine for existing websites and applications. It provides a controlled path for sending approved data changes from an authorized management panel back to the application that consumes those values.

SDR is not tied to e-commerce, websites, or a particular content category. The managed data may represent page content, product records, application settings, service descriptions, schedules, announcements, feature flags, or other structured values, provided the developer defines an appropriate schema and integration.

The developer integrates SDR and explicitly registers the values that may be managed, including their types and validation rules. An authorized owner or operator edits only those registered values. The application's source code, layout, and business logic remain under developer control.

## Core interaction

1. The application reads managed values through the SDR runtime or client integration.
2. The developer defines which values can be edited and which values may be exposed publicly.
3. An authorized operator changes a value in the management panel.
4. SDR validates the change on the server and persists it through the configured storage adapter.
5. SDR notifies connected consumers through the configured event/transport mechanism, or makes the new value available on the next read or refresh.
6. The application updates the relevant content or behavior according to its own integration.

"Live" synchronization depends on the deployment and adapter. A local file adapter provides local persistence and in-process notifications; cross-process or multi-machine propagation requires a shared storage and event transport. Transient transports may require reconciliation against authoritative storage after reconnecting.

## What SDR is not

- Not a visual website builder.
- Not an unrestricted code editor or remote code execution system.
- Not limited to e-commerce or any single application category.
- Not a replacement for every application's database, backend, or business logic.
- Not a promise that deployment files on every host can be modified in place.
- Not a hosting provider or a guarantee of unlimited free infrastructure.

## Product rules

1. A value is not editable unless the developer registers it.
2. Every managed value has a declared type and validation policy.
3. Defaults remain part of the developer-authored integration.
4. Storage and publishing/propagation are separate concerns.
5. Adapters must describe their durability, consistency, and delivery limitations.
6. Secrets and private configuration must never be exposed as public application data.
7. The admin interface is not trusted; validation and authorization happen server-side.
8. SDR must remain useful across different application domains and provider environments.
9. The project remains provider-neutral and MIT licensed.

## Example use cases

- Update headings, paragraphs, navigation labels, and call-to-action content.
- Change application settings, display preferences, or selected theme tokens.
- Manage structured products, articles, events, schedules, or service records.
- Update announcements, operational messages, or feature availability flags.
- Maintain other application-specific data explicitly registered by the developer.

These are examples, not built-in assumptions. The developer defines the schema and connects the values to the host application's rendering and behavior.

## Deployment reality

A persistent writable server can use a local file adapter when the data directory is private and backed up. Immutable or ephemeral serverless platforms need an external durable store or a Git-backed publishing workflow. SDR must make this distinction clear rather than silently relying on temporary local files.

A successful storage write does not automatically redeploy source code or rewrite static deployment artifacts. The integration must choose a publishing or runtime-read strategy that matches the target platform.
