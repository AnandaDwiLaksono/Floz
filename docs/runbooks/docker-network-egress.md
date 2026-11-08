# Docker network egress — R08

Scope: Phase 13.4 B2 only; no deployment approval. The B1/R10 environment contract is unchanged. R09 Web build-time configuration, R11 migration ordering and other findings are not remediated here. See [production environment](production-environment.md) for runtime injection and TLS requirements.

## Network matrix

| Service | Before | After | Intended inbound | Required outbound |
|---|---|---|---|---|
| Caddy | ingress + private | unchanged | Published TCP 80/443; reverse proxy to API:3001 and Web:3000 | DNS/ACME/HTTPS using ingress |
| API | private | private + egress | Caddy through private; no published port; expose 3001 is metadata | Managed PostgreSQL with verified TLS; Resend HTTPS |
| Web | private | unchanged | Caddy through private; no published port; expose 3000 is metadata | No current external runtime server-side dependency; browser uses public HTTPS API |
| Worker | private | private + egress | No published/exposed listener | Managed PostgreSQL and Redis protocol with verified TLS |
| Migrator | private | private + egress | No published/exposed listener | Direct/session-affine PostgreSQL with verified TLS |

`private` remains `internal: true`, subnet `172.30.0.0/24`. Caddy stays `172.30.0.2`; both trusted-proxy settings remain exactly that IP. `egress` is a separate ordinary non-internal bridge, not the ingress network. Docker supplies its default route and embedded DNS; no host networking, privileges, custom DNS, forwarding container or TLS bypass is needed. Caddy is not an outbound proxy.

The private IPAM `ip_range: 172.30.0.128/25` restricts dynamic allocations to the upper half of the subnet, outside Caddy's fixed address. Docker selects and reserves the gateway (`172.30.0.128` on Engine 29.8.2; verify on the target Engine), so no container receives it. Budget 126 dynamic addresses for the four dynamic services. Check existing Docker/host/VPN routes for overlap. Existing networks do not acquire changed IPAM in place: recreate the private network during an approved maintenance window after removing its endpoints; do not delete unrelated networks or use startup order as a reservation mechanism. This runbook is not approval to deploy or recreate production resources.

A bridge is not a destination allowlist, a one-way network or a per-service firewall. Existing private peers can already initiate connections to listeners on that shared network; this change neither promises Caddy-only lateral access nor adds new application peer pairs. The Docker host/daemon remains trusted and can access container networks. On the ordinary Docker bridge deployment, external clients use Caddy's published ports, not unpublished application ports. Operators must separately enforce host/provider firewall policy, prevent untrusted container attachment, and review direct routing/IPv6/firewall settings on their actual host. Do not enable direct container routing or publish application ports to fix egress.

Use operator-approved provider destinations and least-privilege credentials; preserve certificate and hostname verification. Host/provider controls are required if destination restrictions are mandated. Do not weaken `private`, proxy trust, TLS or ingress to satisfy such a policy. Check subnet overlap before deployment. Do not assume the Docker Desktop QA backend certifies another host's firewall or DNS.

## Verification and operational boundary

The regression test `infra/test/docker-network.test.ts` protects memberships, internal isolation, sole published ingress and fixed proxy trust. Run `pnpm --filter @floz/infra test`. Render Compose only with explicitly selected synthetic values and an empty env file during QA; never print real secrets with `docker compose config`.

Runtime QA must use ownership-labelled disposable resources, prove ownership before destructive cleanup, and read back remaining containers/networks/volumes. Exercise the rendered network memberships with controlled off-network PostgreSQL/Redis/HTTPS fixtures, DNS/default routes, positive verified TLS plus untrusted-CA/wrong-host negatives, private-only denied egress, proxy-to-API and no unintended published ports. Substitute QA-only endpoints/CA without changing production TLS defaults. A surrogate Web listener tests proxy networking only, not the Web artifact or R09.

Controlled fixture success is not proof of Neon, Upstash, Resend delivery, public ACME trust or production reachability. Real provider DNS/TLS/ACLs, approved sender/domain, host firewall and release execution require separate authorized operator checks without logging credentials. Migrator connectivity does not close R11 or authorize a production migration. Vercel remains the primary Web hosting design; the existing Compose Web compatibility topology is retained.
