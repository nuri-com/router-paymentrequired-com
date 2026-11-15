# Orb image: one isolated, memoryless goose CLI run per container.
FROM python:3.12-slim

ENV HOME=/home/orb \
    GOOSE_TELEMETRY_ENABLED=false

RUN useradd -m -u 10001 orb && \
    apt-get update && apt-get install -y --no-install-recommends \
      git curl ca-certificates nodejs npm ripgrep jq tini bash bzip2 && \
    rm -rf /var/lib/apt/lists/*

# Pin the harness version so Orb releases are reproducible and rollback-friendly.
RUN curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh \
      -o /tmp/goose-install.sh && \
    GOOSE_BIN_DIR=/usr/local/bin GOOSE_VERSION=v1.59.0 CONFIGURE=false \
      bash /tmp/goose-install.sh && \
    rm -f /tmp/goose-install.sh

# Baked in because the root filesystem is read-only at runtime.
COPY orb-run.sh /usr/local/bin/orb-run.sh
RUN chmod 755 /usr/local/bin/orb-run.sh

USER orb
WORKDIR /work

ENTRYPOINT ["/usr/local/bin/orb-run.sh"]
