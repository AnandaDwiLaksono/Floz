# ADR-004: Vercel Web and Oracle ARM64 backend

Status: Accepted topology; Gate B not accepted.

Vercel hosts Web with default Next.js output. The owner-approved exception to Phase 12 §§10 and 17 allows standalone output only for the optional Docker artifact. Both builds require build-time `NEXT_PUBLIC_API_URL`. Oracle A1 ARM64 hosts Caddy, API, Worker and the one-shot migrator; no Web service. Caddy forwards only `/api/v1/*`, including the existing health endpoints. Only Caddy publishes ports.

Backend releases use reviewed immutable GHCR digests and [the migration startup gate](../runbooks/migration-startup-gate.md). Worker and migrator use direct/session-affine PostgreSQL endpoints on the same logical DB. The separate [backup/recovery workflow](../runbooks/backup-recovery.md) uses a dedicated R2 bucket and split credentials.

ADR-001 cookie transport is unchanged. Use HTTPS Web/API origins on the same site (e.g. `app.example.com` and `api.example.com`), exact origin approval, and the existing host-only `Secure`, `HttpOnly`, `SameSite=Lax`, `/api/v1` cookie. A different registrable domain (including a default Vercel deployment URL) is not a replacement for same-site proof. R07 OPEN and Web production HOLD stand; no risk acceptance, public deployment or provider validation is implied.
