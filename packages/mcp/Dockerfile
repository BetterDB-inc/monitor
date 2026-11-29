FROM node:26-alpine AS build
WORKDIR /app

# Copy only what's needed — no monorepo context required
COPY package.json tsconfig.json ./
COPY src ./src

RUN npm install --ignore-scripts && npm run build

# ---- Production image ----
FROM node:26-alpine

# Apply the latest Alpine security patches (the base image lags behind fixed
# openssl/zlib/busybox releases).
RUN apk upgrade --no-cache

WORKDIR /app

COPY --from=build /app/package.json ./
COPY --from=build /app/dist ./dist

# Keep npm: start_monitor and --autostart launch the monitor with
# `npx @betterdb/monitor`, so unlike the monitor and agent images npm is needed at
# runtime here. Upgrade past the npm bundled in the base image, whose vendored
# dependencies (undici, brace-expansion, ip-address, ...) carry known CVEs.
RUN npm install -g npm@11.21.2 \
    && npm install --omit=dev --ignore-scripts \
    && npm cache clean --force

# Run as non-root
RUN addgroup -S mcp && adduser -S mcp -G mcp
USER mcp

CMD ["node", "dist/index.js"]
