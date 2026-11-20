# Floz Phase 0

## Local setup

Requirements: Node.js 22+, Corepack.

```bash
corepack enable
pnpm install
pnpm --filter @floz/database migrate
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

Run services:

```bash
pnpm --filter @floz/web dev
pnpm --filter @floz/api start
pnpm --filter @floz/worker start
```

API health: `GET http://localhost:3001/api/v1/health`.

Environment contract, production template, and deferred deployment gates:
[Production environment](docs/runbooks/production-environment.md).

Release/startup ordering: [Migration startup gate](docs/runbooks/migration-startup-gate.md).
Local commands above are development tools, not deployment entrypoints.
