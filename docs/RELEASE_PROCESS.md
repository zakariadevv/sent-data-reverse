# Release process

SDR packages are versioned together for the initial release line. The release workflow validates that the root workspace and all six publishable packages use the same version, runs syntax checks and the full test suite (including the Redis integration tests), then creates and uploads one npm tarball per package.

## Prepare a release

1. Update the root and all publishable workspace package versions together.
2. Review package exports, changelog/release notes, license files, and the exact files included in each package archive.
3. Merge the release commit to `main`.
4. Push a version tag such as `v0.1.0`, or manually run **Release validation** with the matching version input.
5. Wait for the workflow to complete successfully. Download and inspect the `sdr-packages-<version>` artifact before publishing.

The workflow deliberately builds and validates archives but does not publish to npm. Publishing credentials, npm trusted-publishing configuration, package ownership, and the final publication approval must be configured and reviewed separately. A successful release-validation run is not proof that package names are available on npm or that a publication account is configured.

Do not create a release tag until every publishable package has the intended version and the release notes describe compatibility changes. Keep the generated archives as the exact artifacts reviewed for publication rather than rebuilding them from a different commit.
