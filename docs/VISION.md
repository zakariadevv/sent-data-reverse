# Product vision

## What SDR is

Sent Data Reverse (SDR) is an embeddable, file-oriented content and configuration management layer for existing websites. It creates a controlled path for sending approved data changes from a management interface back to a running website.

The developer integrates SDR and explicitly registers the values that may be managed. The site owner edits only those registered values. The website's source code, layout, and application logic remain under developer control.

## What SDR is not

- Not a visual website builder.
- Not an unrestricted code editor.
- Not a replacement for every application's database or backend.
- Not a promise that deployment files on every host can be modified in place.
- Not a hosting provider or a guarantee of unlimited free infrastructure.

## Product rules

1. A value is not editable unless the developer registers it.
2. Every managed value has a declared type and validation policy.
3. Defaults remain part of the developer-authored integration.
4. Storage and publishing are separate concerns.
5. Adapters must describe their durability and consistency limitations.
6. Secrets and private configuration must never be exposed as public website data.
7. The admin interface is not trusted; all validation and authorization happen server-side.
8. The project remains provider-neutral and MIT licensed.

## Example use cases

- Update a hero heading, paragraph, or call-to-action link.
- Replace a banner image reference.
- Change selected theme tokens or display settings.
- Manage structured product or editorial data when the developer has explicitly registered a suitable schema.

## Deployment reality

A persistent writable server can use a local file adapter when the data directory is private and backed up. Immutable or ephemeral serverless platforms need an external durable store or a Git-backed publishing workflow. SDR must make this distinction clear rather than silently relying on temporary local files.
