# Security

## Supported deployment model

This project is an early self-hosted control panel for a trusted administrator. It is not ready for public multi-tenant hosting. Native installs provision separate PHP-FPM pools and Linux accounts for PHP, Node.js, and Next.js sites, but those host integrations have not yet been verified on a supported Linux machine. Do not use it to run code from untrusted users. Container deployments do not provide per-site application isolation, and the included container disables PHP-FPM and managed Node.js runtimes.

Run the panel behind a trusted reverse proxy or bind it to localhost. Use HTTPS for browser access, enable secure cookies, and set trusted proxy addresses explicitly. Do not forward the panel port to the public internet without HTTPS and proxy configuration.

The application includes password hashing, single-administrator setup, session cookies, CSRF checks for mutations, login rate limits, file path containment, symlink rejection, bounded upload sizes, and guarded archive extraction. Those controls do not replace OS-level isolation for hosted programs.

## Reporting a vulnerability

Please do not open a public issue containing an exploitable vulnerability. Contact the project maintainer privately with reproduction steps, affected versions, and impact. Allow time for a fix before public disclosure. A private security contact address will be added when the project has a maintainer mailbox.

## Operational safeguards

- Keep `PANEL_DATA_DIR` writable only by the panel service account.
- Do not run the panel as root.
- Use a dedicated service account and persistent storage.
- Do not allow untrusted users to upload or edit website files.
- Keep Nginx configuration and the panel data directory protected from other local users.
- Back up the panel data directory while the process is stopped.
