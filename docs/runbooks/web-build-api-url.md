# Web build-time API URL — R09

`NEXT_PUBLIC_API_URL` is public, not a secret. Next.js embeds it in the browser bundle during `next build`. Changing a running container's environment cannot retarget that bundle.

## Production contract

- Set an exact canonical public HTTPS origin, for example `https://api.example.com` or `https://api.example.com:8443`.
- No credentials, trailing slash, path, query, fragment, localhost, private/reserved address, or internal hostname. Reuse the shared production-origin policy; DNS ownership, reachability and target TLS remain operator checks.
- Missing/invalid production input fails the Next build without echoing the supplied value. The production API client never silently falls back to localhost.
- Compose passes this single public value through `web.build.args`; the Docker build stage defines `ARG`/`ENV` immediately before the Web build. The final image does not need the runtime variable.
- Never pass `BETTER_AUTH_SECRET`, `DATABASE_URL`, `REDIS_URL`, provider keys, passwords, or tokens as build arguments or `NEXT_PUBLIC_*` values. Server secrets remain service-specific runtime input.

## Building

Native workspace build: set `NEXT_PUBLIC_API_URL=https://api.example.com` in the build process environment before `pnpm build`.

Docker: `docker build --build-arg NEXT_PUBLIC_API_URL=https://api.example.com -f infra/docker/web.Dockerfile -t floz-web:candidate .`

Compose: select the operator-owned production env file as described in [production environment](production-environment.md), then build Web. The required interpolation fails before build when unset. Do not print resolved Compose configuration containing real server credentials.

CI uses the reserved documentation origin `https://api.example.com` for compile-only artifacts; it is not a deployable target. The multiarch helper accepts `-WebApiUrl` and passes it only to the Web image. Set the approved target explicitly for a deployment candidate.

When the API target changes, rebuild the Web image/artifact with the new origin, then follow the separately approved release process. Do not attempt a runtime-only env override. R09 does not approve deployment or alter API contract, auth, RBAC, R08 networks, or migration orchestration.

## Development and disposable QA

Development/test retains the explicit loopback HTTP URL and localhost default. The existing isolated E2E runner proves container ownership, tmpfs databases and distinct loopback ports before building its test-only artifact with `NODE_ENV=test`. Such an artifact is not a production image. Production Docker builds still use the production build gate.

## Production image packaging

Web uses Next.js `output: 'standalone'` with the repository root as `outputFileTracingRoot`. The generated runtime preserves the pnpm dependency graph; do not flatten or manually copy individual dependencies. The image copies `.next/standalone` to `/app`, then `public` and `.next/static` to `/app/apps/web/`. Start the generated entrypoint with `node apps/web/server.js`, binding `HOSTNAME=0.0.0.0`. No TypeScript config loader, workspace install, or development tooling is needed at runtime. Isolated custom-dist QA retains the existing `next start` harness rather than producing a deployable standalone artifact.

Next.js 15's server trace conservatively includes the TypeScript compiler through its config-loader path. Exclude only `node_modules/typescript` using `outputFileTracingExcludes`: the generated server embeds the resolved configuration and does not compile TypeScript. Verify compiler absence and real startup/routes/image optimization on the resulting image, not just successful tracing.

## Runtime verification

Run config, client and infrastructure regression tests. Render Compose only with synthetic values and an explicit empty env file. Build the actual Docker image with a non-local HTTPS origin; verify missing/invalid production builds reject input. Serve the compiled artifact in a real browser, observe API request origin, then restart the same image with a conflicting runtime URL and verify requests still use its build origin. Include real disposable API/session checks; bundle string checks alone are supplementary evidence.
