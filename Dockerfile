FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY src ./src
COPY public ./public
RUN mkdir -p /data && chown bun:bun /data
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
USER bun
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["bun", "src/main.ts"]

# Release identity last, so it never invalidates the cached layers above.
ARG VERSION=0.0.0-dev
ARG REVISION=unknown
ENV PIPELINE_VERSION=$VERSION
LABEL org.opencontainers.image.title="pipeline" \
      org.opencontainers.image.description="Schedules, follows and releases GitHub Actions workflows" \
      org.opencontainers.image.source="https://github.com/MaudeCode/pipeline" \
      org.opencontainers.image.url="https://github.com/MaudeCode/pipeline" \
      org.opencontainers.image.version=$VERSION \
      org.opencontainers.image.revision=$REVISION
