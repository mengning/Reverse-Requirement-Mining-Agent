FROM docker:29.3.0-cli@sha256:067c301efe497cd5d174d468b7b3422a485ae4aca8f7ec1ffd4655c9fa383af2 AS docker-cli
FROM node:24-bookworm-slim

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
RUN apt-get -o APT::Update::Error-Mode=any update && apt-get install -y --no-install-recommends ca-certificates git python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
COPY mining/requirements-baseline.txt /tmp/mining-requirements.txt
# Bookworm's bundled pip cannot resume an interrupted wheel download.
RUN python3 -m venv /opt/programbench && /opt/programbench/bin/pip install --no-cache-dir --timeout 180 --retries 3 pip==26.0.1
# A truncated package index can fail resolution before wheel retries apply.
RUN --mount=type=cache,id=devstar-mining-pip,target=/root/.cache/pip,sharing=locked \
    for attempt in 1 2; do \
      /opt/programbench/bin/pip install -r /tmp/mining-requirements.txt --timeout 180 --retries 3 --resume-retries 5 && exit 0; \
      [ "$attempt" = 1 ] || exit 1; \
      sleep 5; \
    done
ENV MINING_PYTHON=/opt/programbench/bin/python
COPY . .

ENTRYPOINT ["sh", ".devstar/entrypoint.sh"]
