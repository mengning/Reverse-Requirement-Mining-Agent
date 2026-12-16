import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";

const entrypointPath = fileURLToPath(new URL("../.devstar/entrypoint.sh", import.meta.url));
const workflowPath = fileURLToPath(new URL("../.devstar/workflows/ci.yaml", import.meta.url));
const gitmodulesPath = fileURLToPath(new URL("../.gitmodules", import.meta.url));

test("Runtime checkout keeps Git credentials separate from the event-bus token", async () => {
  const entrypoint = await readFile(entrypointPath, "utf8");

  assert.match(
    entrypoint,
    /runtime_token="\$\{DEVSTAR_RUNTIME_GIT_TOKEN:-\$\{DEVSTAR_SERVICE_ACCOUNT_TOKEN:-\}\}"/,
  );
  assert.doesNotMatch(entrypoint, /runtime_token=.*DEVSTAR_TOKEN/);
  assert.doesNotMatch(entrypoint, /runtime_token=.*GITEA_TOKEN/);
  assert.doesNotMatch(entrypoint, /runtime_token=.*GITHUB_TOKEN/);
});

test("project layout separates business source from hidden Runtime", async () => {
  const [entrypoint, gitmodules] = await Promise.all([
    readFile(entrypointPath, "utf8"),
    readFile(gitmodulesPath, "utf8"),
  ]);

  assert.match(entrypoint, /runtime_rel="\.devstar\/agent-runtime"/);
  assert.match(entrypoint, /ADAPTER_CMD="\$\{ADAPTER_CMD:-node src\/adapter\.mjs\}"/);
  assert.match(gitmodules, /path = \.devstar\/agent-runtime/);
});

test("container startup uses the bundled Runtime without repository metadata", async () => {
  const entrypoint = await readFile(entrypointPath, "utf8");

  assert.match(entrypoint, /elif \[ -f "\$runtime_path\/bootstrap\/entrypoint\.sh" \]; then/);
  assert.match(entrypoint, /Using bundled Agent Runtime/);
  assert.match(entrypoint, /DEVSTAR_AGENT_RUNTIME_COMMIT:-bundled/);
});

test("CI passes its Git token through the dedicated Runtime credential", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.match(workflow, /DEVSTAR_RUNTIME_GIT_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.match(workflow, /-e DEVSTAR_RUNTIME_GIT_TOKEN/);
  assert.doesNotMatch(workflow, /DEVSTAR_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
});

test("the DevStar template builds the same official runner as the CLI and CI", async () => {
  const config = JSON.parse(await readFile(new URL("../.devstar/devcontainer.json", import.meta.url), "utf8"));
  const dockerfile = await readFile(new URL("../.devstar/Dockerfile", import.meta.url), "utf8");
  assert.deepEqual(config.build, {dockerfile: "Dockerfile", context: ".."});
  assert.match(dockerfile, /^FROM docker:.*-cli@sha256:[a-f0-9]{64} AS docker-cli/m);
  assert.match(dockerfile, /COPY --from=docker-cli \/usr\/local\/bin\/docker \/usr\/local\/bin\/docker/);
  assert.doesNotMatch(dockerfile, /apt-get install.*docker\.io/);
  assert.match(dockerfile, /COPY mining\/requirements-mining\.txt/);
  assert.match(dockerfile, /--no-deps --no-compile mini-swe-agent==2\.4\.6[\s\S]*load_all_instances/);
  assert.match(dockerfile, /pip==26\.0\.1[\s\S]*pip -r \/tmp\/mining-requirements\.txt --resume-retries 5[\s\S]*pip check[\s\S]*COPY \. \./);
  assert.equal(dockerfile.match(/id=devstar-mining-pip-cn,/g)?.length, 2);
  assert.match(dockerfile, /ENV MINING_PYTHON=\/opt\/programbench\/bin\/python/);
  assert.match(dockerfile, /ENTRYPOINT.*\.devstar\/entrypoint\.sh/);
});

test("build uses a single mirror per attempt and fails closed after PyPI", async () => {
  const sh = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "sh";
  const script = await readFile(new URL("../.devstar/install-deps.sh", import.meta.url), "utf8");
  const docker = await readFile(new URL("../.devstar/Dockerfile", import.meta.url), "utf8");
  const primary = docker.match(/^ARG MINING_INDEX_URL=(\S+)/m)[1];
  const indexes = [primary, "https://mirrors.aliyun.com/pypi/simple", "https://pypi.org/simple"];
  for (const hit of [0, 1, 2, 3]) {
    const stub = 'mockpip() { echo "$@"; [ "$5" = "$HIT" ]; }\n';
    const result = spawnSync(sh, ["-c", stub + script.replaceAll("\r", ""), "test", "mockpip", "pip==26.0.1"],
      {encoding: "utf8", env: {...process.env, MINING_INDEX_URL: primary, HIT: indexes[hit] ?? "none"}});
    assert.equal(result.status, hit === 3 ? 1 : 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), indexes.slice(0, hit + 1).map(index =>
      "--isolated --disable-pip-version-check install --index-url " + index + " --timeout 30 --retries 2 pip==26.0.1"));
  }
});

test("initializing an empty runtime checkout preserves the template origin", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mining-checkout-"));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const git = (...args) => execFileSync("git", args, {cwd: dir, encoding: "utf8", windowsHide: true}).trim();
  git("init", "-q");
  git("remote", "add", "origin", "https://example.org/mining.git");
  git("init", "-q", "-b", "main", "runtime");
  await mkdir(join(dir, "runtime/bootstrap"));
  await writeFile(join(dir, "runtime/bootstrap/entrypoint.sh"), "echo runtime-started\n");
  git("-C", "runtime", "add", "bootstrap");
  git("-C", "runtime", "-c", "user.name=test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const ref = git("-C", "runtime", "rev-parse", "HEAD");
  await mkdir(join(dir, ".devstar/agent-runtime"), {recursive: true});
  await writeFile(join(dir, ".gitmodules"), '[submodule ".devstar/agent-runtime"]\npath = .devstar/agent-runtime\nurl = ./runtime\n');
  git("add", ".gitmodules");
  git("update-index", "--add", "--cacheinfo", "160000", ref, ".devstar/agent-runtime");
  const sh = process.platform === "win32" ? join(process.env.ProgramFiles, "Git/bin/sh.exe") : "sh";
  const source = (await readFile(entrypointPath, "utf8")).replaceAll("\r", "");
  const output = execFileSync(sh, ["-c", 'export DEVSTAR_AGENT_RUNTIME_URL="$PWD/runtime"\n' + source],
    {cwd: dir, encoding: "utf8", windowsHide: true, env: {...process.env, GIT_ALLOW_PROTOCOL: "file",
      AGENT_REPO_PATH: ".", DEVSTAR_AGENT_RUNTIME_BRANCH: "main", DEVSTAR_AGENT_RUNTIME_PATH: ".devstar/agent-runtime"}});
  assert.match(output, /runtime-started/);
  assert.equal(git("-C", ".devstar/agent-runtime", "rev-parse", "HEAD"), ref);
  assert.equal(git("remote", "get-url", "origin"), "https://example.org/mining.git");
});

test("removed execution modes fail instead of silently running the official runner", () => {
  const adapter = fileURLToPath(new URL("../src/adapter.mjs", import.meta.url));
  for (const backend of ["sd-pod", "pinned-stdin-pod"]) {
    const result = spawnSync(process.execPath, [adapter], {
      env: {...process.env, MINING_EXECUTION_BACKEND: backend}, encoding: "utf8", windowsHide: true, timeout: 5000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Only the official ProgramBench execution backend is supported/);
  }
});
