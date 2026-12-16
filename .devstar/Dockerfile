FROM docker:29.3.0-cli@sha256:067c301efe497cd5d174d468b7b3422a485ae4aca8f7ec1ffd4655c9fa383af2 AS docker-cli
FROM node:24-bookworm-slim

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
RUN apt-get -o APT::Update::Error-Mode=any update && apt-get install -y --no-install-recommends ca-certificates git python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
COPY .devstar/install-deps.sh /tmp/install-deps.sh
ARG MINING_INDEX_URL=https://mirrors.cloud.tencent.com/pypi/simple
RUN --mount=type=cache,id=devstar-mining-pip-cn,target=/root/.cache/pip,sharing=locked \
    python3 -m venv /opt/programbench && \
    sh /tmp/install-deps.sh /opt/programbench/bin/pip pip==26.0.1
ENV PYTHONDONTWRITEBYTECODE=1 LITELLM_LOCAL_MODEL_COST_MAP=True
COPY mining/requirements-mining.txt /tmp/mining-requirements.txt
RUN --mount=type=cache,id=devstar-mining-pip-cn,target=/root/.cache/pip,sharing=locked \
    sh /tmp/install-deps.sh /opt/programbench/bin/pip -r /tmp/mining-requirements.txt --resume-retries 5 --no-compile && \
    /opt/programbench/bin/pip check && \
    sh /tmp/install-deps.sh /opt/programbench/bin/pip --no-deps --no-compile mini-swe-agent==2.4.6 && \
    /opt/programbench/bin/python -m minisweagent.run.benchmarks.programbench --help >/dev/null && \
    /opt/programbench/bin/python -c "from programbench.utils.load_data import load_all_instances; assert {'chmln__sd.87d1ba5','tomnomnom__gron.88a6234'} <= {x['instance_id'] for x in load_all_instances(include_tests=False)}"
ENV MINING_PYTHON=/opt/programbench/bin/python
COPY . .

ENTRYPOINT ["sh", ".devstar/entrypoint.sh"]
