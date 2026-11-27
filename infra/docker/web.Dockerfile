FROM node:22-bookworm-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5 AS build
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
ARG NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
RUN FLOZ_NEXT_STANDALONE=1 pnpm --filter @floz/web build

FROM node:22-bookworm-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5
WORKDIR /app
ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* && groupadd --system floz && useradd --system --gid floz --create-home --home-dir /home/floz floz
COPY --from=build --chown=floz:floz /app/apps/web/.next/standalone /app/
COPY --from=build --chown=floz:floz /app/apps/web/public /app/apps/web/public
COPY --from=build --chown=floz:floz /app/apps/web/.next/static /app/apps/web/.next/static
USER floz
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
