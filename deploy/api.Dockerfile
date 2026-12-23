# API and job worker (same image). Build from the repository root:
#   docker build --target api -f deploy/api.Dockerfile -t mindos-api .
FROM node:24-bookworm-slim AS api
ENV NODE_ENV=production
WORKDIR /app
COPY apps/api/package.json apps/api/package-lock.json ./
# Production dependencies only: the embedded PostgreSQL, test and type tooling stay out of the image.
RUN npm ci --omit=dev && npm cache clean --force
COPY apps/api/tsconfig.json ./
COPY apps/api/src ./src
COPY apps/api/scripts ./scripts
COPY apps/api/migrations ./migrations
USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=4 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4000/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# node runs directly (not through npm) so that SIGTERM reaches it and running jobs finish first.
CMD ["node", "--import", "tsx", "src/server.ts"]

# Operator commands (first platform owner, backups). Full backups need the pg_dump of the server's own version.
FROM postgres:17-bookworm AS ops
COPY --from=api /usr/local/bin/node /usr/local/bin/node
COPY --from=api /app /app
WORKDIR /app
ENV NODE_ENV=production
USER postgres
ENTRYPOINT ["node", "--import", "tsx"]
