# Contributing

Contributions are welcome. Please open an issue for a substantial behavior or architecture change before sending a large patch.

## Development setup

- Node.js 22.13 or later
- pnpm 11.25 or later
- Docker with BuildKit only when changing container packaging

```sh
pnpm install
pnpm dev
pnpm dev:web
```

The API runs on `127.0.0.1:8080`; Vite runs on port 5173 and proxies API requests. Storage defaults to `./data`.

## Checks

Run these before opening a pull request:

```sh
pnpm typecheck
pnpm test
pnpm lint
pnpm build
pnpm exec playwright install chromium
pnpm test:e2e
```

Container changes should also pass the GitHub Actions rootless container smoke check. Native Linux behavior must be tested on a supported Debian or Ubuntu host; macOS checks do not prove Linux service compatibility.

## Changes

- Keep the panel and hosted application code unprivileged.
- Validate request data at the API boundary and use the website-scoped filesystem helpers for file operations.
- Add tests for security-sensitive behavior and visible controls.
- Keep docs accurate about what runs, what is optional, and what has not been verified.
- Do not add dependencies, generated screenshots, or unrelated infrastructure without a concrete need.
- Do not claim a workflow, runtime, or architecture is supported based only on typechecking.

The panel supports static, PHP, Node.js, and Next.js websites when the corresponding native host integration is enabled. Docker mode supports the panel and static sites; see README.md for runtime limits and verified deployment paths.
