# Changelog

## 0.2.0 (unreleased)

- Rebuilt the web interface with Bootstrap 5.3.9 components and removed Mantine.
- Added username and password sign-in. Existing installations receive the username `admin` during the SQLite schema migration.
- Added `.hosting-panel/data` as a persistent per-website directory and expose `PANEL_WEBSITE_DATA_DIR` to Node.js build and runtime commands.
- Improved stale panel lock detection so a reused PID belonging to an unrelated process does not block startup.
- Made MariaDB setup report local socket-authentication failures in the panel logs.
- Renamed the user-facing app to Morrow Panel and added a new logo.

## Unreleased

- Fixed production UI asset URLs so JavaScript, stylesheets, and the panel logo are served from their built locations. Added folder upload with nested paths preserved.
- Replaced the TypeScript-only `lint` alias with ESLint flat configuration for API and UI source. CI and release workflows now run linting. Updated the contributor guide to match the implemented native PHP and Node.js runtimes and raised the Node.js minimum to 22.13, required by current ESLint.
- Updated `@fastify/static` to 10.1.12 after the dependency audit reported a high-severity path traversal advisory. Added regression coverage that serves an allowed asset and checks traversal variants cannot disclose files outside the UI root. The latest full audit reports no known vulnerabilities. API tests now pass 19 cases.
- Added coverage for HttpOnly, Secure, SameSite=Strict session cookies and login rate limiting. That test found rate-limit responses were incorrectly mapped to HTTP 500; the API now returns the intended 429 with a retry message.
- Added axe-core WCAG 2.2 AA scans to the browser flow across setup, panel views, and dark mode. Fixed low-contrast theme colors and gave notification dismiss buttons an accessible name. Added an installer-rendered systemd unit syntax check and a native systemd service smoke job to CI; the live job has not run in this checkout.
- Expanded the Playwright flow to fail on browser console errors, uncaught page errors, and failed network requests. It passes at desktop and 390px mobile width; the mobile page screenshot was inspected for overflow and layout issues.
- Rebuilt the packaged release with the patched static server and passed the Debian 12 ARM64 no-systemd smoke with optional MariaDB, Node and PHP Composer deployments, rollback, direct HTTPS, persistence, and shutdown. The Playwright browser flow also passes with the patched package.
- Changed the container build and runtime stages to Alpine Node.js 24. The ARM64 image measured 404,555,068 bytes, down from 521,219,102 bytes for the Debian-based image; ARM64 and emulated AMD64 builds passed the restricted rootless hostname-routing smoke.
- Fixed native site-account traversal so website users and Nginx can reach per-site paths without listing the panel data directory. The PHP helper now reuses package-started FPM on systems without systemd, and its Debian smoke test covers PHP execution, reload, isolation, logs, and cleanup. The packaged Node installer smoke test also passes on Debian 12 ARM64, including static hostname routing and persistence after panel restart. Release tarballs omit extended attributes for Linux portability.
- Fixed two native Node deployment failures found by the expanded Debian smoke test: Nginx needed a larger variables hash bucket, and deployment staging needed write access for the unprivileged site account. The complete Debian 12 ARM64 and emulated AMD64 install, Node build, activation, rollback, restart, and static routing flows now pass. Fixed PHP-FPM master detection for AMD64 emulation; no-systemd pool creation, execution, reload, Composer deployment from a local path package, and cleanup pass on both architectures. Added a local API integration test using a host-operations shim; TypeScript, 19 API tests, 5 UI tests, ESLint, and production build checks pass using the bundled Node runtime.
- Expanded container, PHP-FPM, and native Node CI smoke jobs to cover both AMD64 and ARM64.
- The packaged native installer, Node deployment/rollback, PHP Composer deployment, PHP-FPM execution, direct HTTPS, and HTTP redirects pass in Ubuntu 24.04 ARM64 and AMD64-emulated containers.
- MariaDB host operations now start MariaDB with `mariadbd-safe` when systemd is absent. Debian 12 ARM64 and AMD64-emulated install smokes verify database creation, site credential SQL access, cross-site isolation, and deletion.
- Fixed rootless container Nginx validation by using its `stderr` log target. ARM64 and AMD64-emulated images pass restricted container smoke tests with a read-only filesystem, no Linux capabilities, persistent administrator/site state, and static hostname routing. CI waits for Docker's scheduled health probe before checking the healthy state.
- Fixed website type selection so the required Static option cannot be cleared, kept file editor saves stable across deferred React state updates, and reset navigation to Websites after sign-out. The expanded Playwright browser flow passes, including theme persistence and password change/re-login.
- Added global Websites, optional Databases, and Settings sections. Administrators can change the panel password; other sessions are invalidated and the current session is renewed. Expanded the Playwright flow to cover password change, sign out, and sign in.
- Added a tag-triggered release workflow that validates SemVer tags on the default branch, packages a native installer archive, and publishes multi-architecture GHCR images and GitHub Releases. Third-party actions are pinned to full commit SHAs.
- Added a pnpm vulnerability audit to CI that fails on high or critical dependency advisories.
- Expanded Cloudflare Tunnel guidance with wildcard ingress and DNS examples, apex-domain routing, foreground operation without systemd, Access policy setup, and connectivity diagnostics.
- Added ongoing TCP health checks for Node.js and Next.js runtimes. Three failed checks mark the site unhealthy and trigger bounded restart recovery.
- ZIP Slip rejection now returns an actionable client error, with an API regression test confirming that extracted files cannot escape the website directory.
- Added a Debian Node 24 CI smoke test that installs the packaged native release without systemd, then checks per-site identity and secret isolation, foreground panel startup, static hostname routing, persistence after restart, and shutdown.
- Added a Mantine color-scheme control in Settings with system-default behavior and persisted Light/Dark selection. Replaced custom fixed light surfaces with Mantine theme variables and extended the browser flow to check persistence across reload.
- Added cleanup for stale orphaned chunk and partial-upload files, while preserving temporary files for unexpired upload sessions.
- Website rows now open with Enter or Space when focused. The browser flow checks keyboard activation and horizontal overflow at a 390px viewport.
- Fixed native install without systemd so it does not write a unit file unconditionally. Added a foreground launcher that loads the installed environment as the dedicated service user and documented its Nginx start and shutdown commands.
- Isolated the release `pnpm deploy` operation in a temporary API workspace and reused the workspace's recorded pnpm store. A 19 MB native release archive was created successfully without changing the active dependency directories.
- Added a credential-free `.env.example` for local development and made the documented setup copy it before starting the API.
- PHP-FPM pools now use private per-site temporary directories for uploads and runtime temp files instead of sharing system `/tmp`; pool removal cleans those directories and ACLs. Expanded the no-systemd PHP smoke test to check cross-site access denial and cleanup.

- Added administrator setup, login, CSRF-protected sessions, persistent website metadata, domain validation, and generated Nginx configuration.
- Added static website file browsing, upload, download, text editing, rename, delete, directory creation, and guarded ZIP extraction.
- Added a rootless single-port Docker image definition, Compose example, container health check, and CI build and smoke checks.
- Added a Debian/Ubuntu native installer, optional systemd unit, restricted Nginx and per-site account helper, and PHP-FPM pool integration.
- Added native Node.js/Next.js process controls, per-site runtime logs, saved environment and command settings, and startup port-readiness checks.
- Added background upload deployments with package-manager lockfile detection, configurable build commands, job history, bounded build concurrency and timeouts, release retention, activation rollback, and manual rollback controls.
- Added an offline backup and restore CLI for the SQLite database, website files, generated Nginx configuration, and logs, with a pre-restore safety snapshot and configurable snapshot retention.
- Added native direct HTTPS listeners with administrator-provided certificate and key paths, optional HTTP redirects, and forwarded-protocol handling restricted to Nginx peers listed in `PANEL_TRUST_PROXY`.
- Added opt-in native MariaDB installation and website-scoped database/user creation and removal. Generated credentials are shown once, and the panel stores no database password.
- Added bounded automatic restart attempts for unexpectedly exited Node.js and Next.js processes, with increasing delays and a visible restarting state.
- Added per-site index file ordering and custom 404 page settings, with one-hour public caching for common static assets.
- Added staged PHP Composer installs using the site account, atomic vendor and lockfile activation, and rollback to retained dependency snapshots.
- Added validated per-site PHP upload and execution limits in Settings. Reordered PHP Nginx deny rules ahead of the general script handler for protected files, directories, and unsupported script extensions. The native helper starts and reloads PHP-FPM without systemd when needed, and startup reconciles configured PHP pools.
- Added a native uninstaller that stops the panel, removes its Nginx entry point and service integration, restores the Nginx default site saved at install time, and preserves website data and credentials.
- Added a Debian 12 CI smoke test for the native PHP-FPM no-systemd startup and reload path.
- Added website-scoped PHP error logs in the Overview, stored with per-site filesystem access and capped at 10 MiB with one prior snapshot retained.
- Bounded runtime and deployment output logs and pruned old deployment records and their logs.
- Remaining integration gaps include PHP/MariaDB systemd behavior, MariaDB on Ubuntu, and native AMD64 hardware testing. Certificate issuance and renewal and Cloudflare Tunnel software management remain outside the implemented scope.
