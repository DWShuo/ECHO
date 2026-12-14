FROM oven/bun:1.3.11 AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates gosu \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY LICENSE server.ts ./
COPY src/ ./src/
COPY web/ ./web/
FROM base AS test
COPY cli.ts ./
COPY tests/ ./tests/
USER bun
RUN bun build server.ts cli.ts --target=bun --outdir=/tmp/echo-check \
 && bun build web/app.js --target=browser --outdir=/tmp/echo-check \
 && bun tests/integration.ts \
 && bun test --timeout 30000 tests/*.test.ts

FROM base AS runtime
LABEL org.opencontainers.image.licenses="AGPL-3.0-only"
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/echo-entrypoint
ENV MIRROR_HOST=0.0.0.0 MIRROR_PORT=4321 MIRROR_DATA_DIR=/data ECHO_CACHE_DIR=/cache HOME=/home/bun
EXPOSE 4321
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "if (!(await fetch('http://127.0.0.1:'+process.env.MIRROR_PORT+'/healthz')).ok) process.exit(1)"
ENTRYPOINT ["/usr/local/bin/echo-entrypoint"]
CMD ["bun", "run", "server.ts"]
