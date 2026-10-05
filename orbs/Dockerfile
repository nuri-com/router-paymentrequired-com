# Orb image: one isolated, memoryless Hermes CLI session per container.
FROM python:3.12-slim

ENV HERMES_HOME=/home/orb/.hermes \
    HOME=/home/orb \
    PYTHONUNBUFFERED=1 \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    HERMES_CONTAINER=1 \
    HERMES_SKIP_CHMOD=1 \
    HERMES_NO_BUNDLED_SKILLS=1

RUN useradd -m -u 10001 orb && \
    apt-get update && apt-get install -y --no-install-recommends \
      git curl ca-certificates nodejs npm ripgrep jq tini bash && \
    rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir hermes-agent==0.15.2

# The orb entry script: writes its own minimal config into the writable
# HERMES_HOME tmpfs, then runs one bounded turn. Baked in because the
# rootfs is read-only at runtime.
COPY orb-run.sh /usr/local/bin/orb-run.sh
RUN chmod 755 /usr/local/bin/orb-run.sh

USER orb
WORKDIR /work

ENTRYPOINT ["/usr/local/bin/orb-run.sh"]
