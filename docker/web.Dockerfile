FROM node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS build
WORKDIR /web
COPY web/package.json web/package-lock.json web/.npmrc ./
RUN npm ci --no-audit --no-fund
COPY web ./
RUN npm run build

FROM caddy:2.11-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
# Security fixes newer than the base image (libssl3, libcrypto3: CVE-2026-107494,
# CVE-2026-124709; busybox: CVE-2026-140044), pinned by exact version like the Debian
# packages of the Python image. Remove once the pinned digest includes them.
RUN apk add --no-cache libssl3=3.5.10-r0 libcrypto3=3.5.10-r0 busybox=1.37.0-r32 \
        busybox-binsh=1.37.0-r32 ssl_client=1.37.0-r32
COPY docker/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /web/dist /srv
