# syntax=docker/dockerfile:1

# ---- build stage: dev dependencies and the TypeScript compiler ----
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY scripts ./scripts
COPY src ./src
# Compiles src to dist and copies the SQL migrations next to the compiled runner.
RUN npm run build

# ---- runtime stage: production dependencies only, non-root user ----
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# Served by Swagger UI at /api/docs
COPY openapi.yaml ./
# The named volume mounted here keeps the ownership of this directory.
RUN mkdir -p /data/uploads && chown -R node:node /data /app
USER node
ENV UPLOAD_DIR=/data/uploads
EXPOSE 3000
# Migrations, then the idempotent seed, then the server. Hosts such as Render use this default,
# so no start command has to be typed into a dashboard.
CMD ["sh", "-c", "node dist/db/migrate.js && node dist/db/seed.js && exec node dist/server.js"]
