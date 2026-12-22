import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {runOfficialPipeline} from '../mining/official-run.mjs';
import {createHandler, validateRuntimeScope} from '../src/handle-event.mjs';
import {createAdapter} from '../src/adapter.mjs';

const instance = 'chmln__sd.87d1ba5';
const repository = 'owner/mining-lab';
const origin = 'https://devstar.example';
const event = {
  event_id: 19, repository: {id: 12, full_name: repository},
  body: {command: `/mine ${instance}`},
  credentials: {service_account: {token: 'test-service-account-token'}},
};
const env = {
  SELF_URL: origin, DEVSTAR_AGENT_SCOPE_KIND: 'repository', DEVSTAR_AGENT_SCOPE_REPO_ID: '12',
  MINING_AGENT_REPOSITORY: repository, DEVSTAR_TOKEN: 'instance-token-not-for-mining',
  GITHUB_TOKEN: 'unrelated-token', OPENJIUWEN_MODEL: 'fixture-model',
};

test('unified task supports ChatBot, Planner, and direct mentions without legacy routing fields', async () => {
  const gron = 'tomnomnom__gron.88a6234';
  const sample = `用 ProgramBench 官方 gron 样例（${gron}）挖掘需求`;
  const delivery = 'unified-mining-test';
  let runs = 0;
  let reads = 0;
  const handle = createHandler({catalog: [gron], readIssue: async () => {
    reads++;
    return {number: 4, title: sample, body: sample};
  }, pipeline: async (id, _, repo, opts) => {
    assert.equal(id, gron);
    assert.equal(repo, repository);
    runs++;
    return opts.resultOnly ? {report: {body: 'Observed exit 0'}}
      : {number: 7, issue_url: `${origin}/${repository}/issues/7`};
  }});
  const options = {...env, MINING_AGENT_STATE_DIR: os.tmpdir()};
  const work = (source, instruction, sourceEvent, issue) => ({...event, delivery_id: delivery,
    body: {source, ...(source === 'chatbot_tool' ? {chat_run_id: 'chat', user_input: `${sample}。只返回结果，不创建工单。`} : {issue}),
      task: {version: 'agent-task/v1', id: delivery, instruction,
        source: {type: issue ? 'issue' : 'manual', source_event: sourceEvent, issue}}}});
  const chat = work('chatbot_tool', 'Explore the requested benchmark sample.', 'chatbot_tool');
  assert.deepEqual((await handle(chat, options)).result, {status: 'completed', report: 'Observed exit 0'});
  assert.equal(reads, 0);
  for (const [source, instruction] of [['agent_command', sample], ['issue_comment', '你来决定']]) {
    const issueEvent = work(source, instruction, 'issue_comment', {number: 4});
    assert.equal((await handle(issueEvent, options)).result.issue_number, 7);
  }
  const stale = work('agent_command', sample, 'issue_comment', {number: 4});
  stale.body.issue = {number: 8};
  assert.equal((await handle(stale, options)).status, 'input_required');
  assert.equal(reads, 2);
  assert.equal(runs, 3);
  const prPage = structuredClone(chat);
  prPage.body.task.source = {type: 'pull_request', source_event: 'chatbot_tool', pull_request: {number: 3}};
  prPage.body.pull_request = {number: 3};
  assert.equal((await handle(prPage, options)).result.report, 'Observed exit 0');
  assert.equal(reads, 2, 'ChatBot must not read, comment on or close the viewed PR');
  assert.equal((await handle({...prPage, body: {...prPage.body, source: 'agent_command'}}, options)).status, 'input_required');
});

test('teacher short input selects the official sample and explicit report-only mode never posts an Issue', async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'requirements-report-only-'));
  t.after(() => rm(state, {recursive: true, force: true}));
  const gron = 'tomnomnom__gron.88a6234';
  const short = `用 ProgramBench 官方 gron 样例（${gron}）`;
  let runs = 0;
  const handle = createHandler({
    catalog: [gron],
    pipeline: (id, output, repo, options) => runOfficialPipeline(id, output, repo, {
      ...options,
      run: async (target, directory) => {
        assert.equal(target, gron);
        runs++;
        await mkdir(directory);
        await writeFile(path.join(directory, 'issue.json'), JSON.stringify({title: 'gron', body: 'Observed exit 0'}));
      },
      request: async (url, request) => {
        assert.equal(url, `${origin}/api/v1/repos/${repository}`);
        assert.equal(request.method, undefined);
        return Response.json({full_name: repository});
      },
    }),
  });
  const body = {source: 'chatbot_tool', agent_capability_id: 'requirements-mining',
    chat_run_id: 'teacher-repro', command: '/mine', instruction: 'Explore the named sample',
    user_input: `@reverse-requirement-mining-agent ${short}。只返回结果，不创建工单。`};
  const options = {...env, MINING_AGENT_STATE_DIR: state};
  const result = await handle({...event, body}, options);
  assert.match(result.summary, /未创建工单/);
  assert.deepEqual(result.result, {status: 'completed', report: 'Observed exit 0'});
  assert.deepEqual(await handle({...event, body}, options), result);
  assert.equal(runs, 1);
  assert.ok(!(await readdir(path.join(state, '12', '19'))).includes('publication.json'));
  await assert.rejects(() => handle({...event, body: {...body, user_input: short}}, options), /其他程序或仓库/);
});

test('repository chat card accepts a plain instruction without a legacy command', async () => {
  const gron = 'tomnomnom__gron.88a6234';
  const body = {source: 'chatbot_tool', agent_card_id: 4, chat_session_id: 'session', chat_run_id: 'run',
    instruction: '测试 gron。只返回结果，不创建工单。'};
  let calls = 0;
  const handle = createHandler({catalog: [gron], pipeline: async (target, _, repo, options) => {
    assert.equal(target, gron);
    assert.equal(options.resultOnly, true);
    calls++;
    return {report: {body: 'Observed exit 0'}};
  }});
  const run = overrides => handle({...event, body: {...body, ...overrides}}, {...env, MINING_AGENT_STATE_DIR: os.tmpdir()});
  await run({});
  await run({command: body.instruction});
  for (const bad of [{chat_run_id: ''}, {agent_card_id: 0}, {agent_capability_id: 'spec'},
                     {command: '/other'}, {chat_session_id: ''}]) await run(bad);
  await assert.rejects(handle({...event, body, repository: {id: 13, full_name: repository}}, env));
  assert.equal(calls, 2);
});

test('publishing observations is separate from authoring a PR; explicit vetoes win', async () => {
  const modes = [];
  let body = '实测结果发布到新的中文需求工单。后续提规格 PR。';
  const handle = createHandler({catalog:['tomnomnom__gron.88a6234'],
    readIssue:async () => ({number:4,title:'gron 对象转换',body}),
    pipeline:async (_, __, ___, options) => {
      modes.push(options.resultOnly);
      return options.resultOnly ? {report:{body:'report'}} : {number:7,issue_url:origin+'/'+repository+'/issues/7'};
    }});
  const issue = {number:4};
  const publish = '实测 gron，将实测结果发布为新的中文需求工单。';
  const scope = '只要实测结果，不编写规格 PR，不提交规格或修改仓库文档。';
  const run = instruction => handle({...event,delivery_id:'case-4',body:{source:'agent_command',issue,
    task:{version:'agent-task/v1',id:'case-4',instruction,source:{type:'issue',source_event:'issue_comment',issue}}}},
    {...env,MINING_AGENT_STATE_DIR:os.tmpdir()});
  await run(publish+scope);
  await run(publish+scope+'不建单。');
  await run(publish+'只要实测结果。');
  await run('实测 gron。'+scope);
  const ordered = '实测 gron。结果就绪后按你的默认方式发布一份中文需求工单。';
  await run(ordered);
  await run('实测 gron。不要发布一份中文需求工单。'+scope);
  const original = body;
  body += '不要发布一份中文需求工单。';
  await run(ordered);
  body = original;
  await run(ordered.replace('按你的默认方式','经用户确认后再'));
  await run(ordered+'确认后再建单。');
  await run('实测 gron。先只做实测，结果就绪后发布一份中文需求工单。');
  body += '只要实测结果，不创建工单。';
  await run(publish+scope);
  body = '测一下 gron。';
  await run(publish+scope);
  assert.deepEqual(modes,[false,true,true,true,false,true,true,true,true,true,true,true]);
  body = '用官方 gron 样例实测后新建中文需求工单。建单后关闭本工单。';
  const limit = '只要实测结果之外不额外产出；本阶段不编写规格。';
  const plan = '实测 gron，发布为一份新的中文需求工单并回贴链接。' + limit;
  await run(plan);
  await run(plan + '不要建单。');
  await run('实测 gron。' + limit);
  body += '不要建单。';
  await run(plan);
  assert.deepEqual(modes.slice(-4), [false, true, true, true]);
  body = original;
  const conditional = '只要实测结果时，不额外产出其他工单或修改。';
  await run(publish + conditional);
  await run(publish + conditional + '等用户确认后再建单。');
  body += conditional;
  await run(publish + conditional);
  assert.deepEqual(modes.slice(-3), [false, true, true]);
});

test('conditional card guidance does not override an explicit ChatBot delivery request', async () => {
  const id = 'chmln__sd.87d1ba5';
  const modes = [];
  const handle = createHandler({catalog: [id], pipeline: async (_, __, ___, options) => {
    modes.push(options.resultOnly);
    return options.resultOnly ? {report: {body: 'observed'}} : {number: 7, issue_url: origin + '/' + repository + '/issues/7'};
  }});
  const body = {source: 'chatbot_tool', agent_capability_id: 'requirements-mining', chat_run_id: 'test',
    instruction: '实测 sd，发布为新需求工单。只要结果时就返回结果。', user_input: '实测 sd，把结果发到新的需求工单。'};
  for (const request of [body, {...body, user_input: '实测 sd，只要结果。'},
    {...body, instruction: body.instruction + '本轮不建单。'},
    {...body, instruction: '实测 sd。本轮只做探测与建单关单，不写规格、不提 PR。'},
    {...body, instruction: '本轮只做实测并创建新需求工单。'},
    {...body, instruction: '本轮只做探测与证据采集。'},
    {...body, instruction: '本轮只做探测与建单。', user_input: '实测 sd，确认后再建单。'}]) {
    await handle({...event, body: request}, {...env, MINING_AGENT_STATE_DIR: os.tmpdir()});
  }
  assert.deepEqual(modes, [false, true, true, false, false, true, true]);
});

test('excluding other deliverables is not a publication veto when both approvals name the issue', async () => {
  const modes = [];
  const handle = createHandler({catalog: ['tomnomnom__gron.88a6234'], pipeline: async (_, __, ___, options) => {
    modes.push(options.resultOnly);
    return options.resultOnly ? {report: {body: 'observed'}} : {number: 7, issue_url: origin + '/' + repository + '/issues/7'};
  }});
  const request = '用官方 gron 样例看看数组文件怎么展开。把实测结果发到新的中文需求工单，再写规格并提交 PR。';
  const scope = '本次不建单之外的其它交付：只记录待授权交付目标，不要自行创建 PR。';
  const approved = '实测 gron。将实测结果发布为一个新的中文需求工单。\n4. ' + scope;
  for (const [user_input,instruction] of [
    [request,approved], [request,approved+'但本次不建单。'], [request,'实测 gron。'+scope],
    [request+'先不要建单。',approved], ['只试试 gron。',approved],
    [request,'实测 gron，发布为新需求工单。本次不建单，之外的其它交付另议。'],
    [request,'实测 gron，确认后再创建新需求工单。'+scope],
  ]) {
    await handle({...event, body: {source:'chatbot_tool',agent_capability_id:'requirements-mining',chat_run_id:'chat',
      instruction,user_input}}, {...env, MINING_AGENT_STATE_DIR:os.tmpdir()});
  }
  assert.deepEqual(modes, [false,true,true,true,true,true,true]);
});

test('manual mention can use a named sample from its source Issue without repeating the name', async () => {
  const gron = 'tomnomnom__gron.88a6234';
  const body = {source: 'issue_comment', source_event: 'issue_comment', issue: {number: 4}, command: '你来决定'};
  let request = '不建单，只返回结果。';
  const handle = createHandler({catalog: [gron],
    readIssue: async () => ({number: 4, title: `用 ProgramBench 官方 gron 样例（${gron}）挖掘需求`, body: request}),
    pipeline: async (target, _, repo, options) => {
      assert.equal(target, gron);
      assert.equal(repo, repository);
      assert.equal(options.resultOnly, true);
      assert.equal(options.sourceIssue, 4);
      return {report: {body: 'Observed exit 0'}};
    },
  });
  const result = await handle({...event, body}, {...env, MINING_AGENT_STATE_DIR: os.tmpdir()});
  assert.match(result.summary, /Observed exit 0/);
  for (request of ['实测后不要创建一张中文需求工单。', '测完不要替我建单', '别把结果建成工单',
    '实测后不需要新建工单', '只回复实测结果', '先只做实测，结果就绪后再发布需求工单',
    '先测一下，确认后再建单。建单后关闭本工单。']) {
    const report = await handle({...event, body}, {...env, MINING_AGENT_STATE_DIR: os.tmpdir()});
    assert.match(report.summary, /Observed exit 0/);
  }
});

test('platform-bound event publishes once and reuses the workspace receipt on replay', async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'requirements-agent-'));
  t.after(() => rm(state, {recursive: true, force: true}));
  let explorations = 0;
  let publications = 0;
  const issueURL = `${origin}/${repository}/issues/7`;
  const handle = createHandler({catalog: [instance], pipeline: (id, output, repo, options) => runOfficialPipeline(id, output, repo, {
    ...options,
    run: async (input, directory, childEnv) => {
      assert.equal(input, instance);
      assert.equal(childEnv.GITHUB_TOKEN, undefined);
      assert.equal(childEnv.OPENJIUWEN_MODEL, 'fixture-model');
      await mkdir(directory);
      await writeFile(path.join(directory, 'issue.json'), JSON.stringify({title: 'Candidate requirement', body: 'Observed input/output'}));
      explorations += 1;
    },
    request: async (url, request) => {
      assert.equal(request.headers.Authorization, 'token test-service-account-token');
      const base = `${origin}/api/v1/repos/${repository}`;
      if (url === base) return Response.json({full_name: repository, has_issues: true});
      assert.equal(url, base + '/issues');
      assert.equal(request.method, 'POST');
      publications += 1;
      return Response.json({...JSON.parse(request.body), number: 7, html_url: issueURL}, {status: 201});
    },
  })});
  const options = {...env, MINING_AGENT_REPOSITORY: '', WORK_REPO_ID: '12',
    WORK_REPO_OWNER: 'owner', WORK_REPO_NAME: 'mining-lab', AGENT_REPO_PATH: state};
  const result = await handle(event, options);
  assert.deepEqual(result.result, {issue_number: 7, issue_url: issueURL});
  assert.deepEqual(await handle(event, options), result);
  const receipt = JSON.parse(await readFile(path.join(state, '.devstar', 'runtime', 'mining', '12', '19', 'publication.json'), 'utf8'));
  assert.equal(receipt.status, 'created');
  assert.deepEqual({explorations, publications}, {explorations: 1, publications: 1});
});

test('invalid or ambiguous requests never invoke mining', async () => {
  const handle = createHandler({catalog: [instance], pipeline: () => assert.fail('pipeline must not run')});
  for (const command of ['/mine', `/mine ${instance} extra`, '/mine another__program.0000000',
    '/mine https://example.com/repo', '/mine programs/wordstat']) {
    assert.equal((await handle({...event, body: {command}}, env)).status, 'input_required');
  }
  await assert.rejects(() => handle({...event, repository: {id: 12, full_name: 'elsewhere/repo'}}, env), /bound repository/);
  await assert.rejects(() => handle({...event, repository: {...event.repository, id: 13}}, env), /bound repository/);
  await assert.rejects(() => handle({...event, credentials: {}}, env), /credential/);
});

test('default startup bindings cannot redirect events or receive another repository', async () => {
  const handle = createHandler({catalog: [instance], pipeline: () => assert.fail('pipeline must not run')});
  const scopeOnly = {...env, MINING_AGENT_REPOSITORY: ''};
  const workspace = {...scopeOnly, WORK_REPO_ID: '12', WORK_REPO_OWNER: 'owner', WORK_REPO_NAME: 'mining-lab'};
  await assert.rejects(() => handle({...event, repository: {...event.repository, id: 13}}, scopeOnly), /bound repository/);
  for (const name of ['owner/..', 'owner/lab\n', '../lab']) {
    await assert.rejects(() => handle({...event, repository: {...event.repository, full_name: name}}, scopeOnly), /bound repository/);
  }
  await assert.rejects(() => handle({...event, repository: {...event.repository, full_name: 'other/lab'}}, workspace), /bound repository/);
  await assert.rejects(() => handle(event, {...workspace, WORK_REPO_ID: '13'}), /workspace does not match/);
  await assert.rejects(() => handle(event, {...workspace, WORK_REPO_OWNER: ''}), /workspace does not match/);
  await assert.rejects(() => handle(event, {...workspace, MINING_AGENT_REPOSITORY: 'other/lab'}), /workspace does not match/);
  await assert.rejects(() => handle(event, {...scopeOnly, DEVSTAR_AGENT_SCOPE_REPO_ID: ''}), /explicit repository scope/);
  await assert.rejects(() => handle(event, {...workspace, DEVSTAR_AGENT_SCOPE_KIND: 'global', DEVSTAR_AGENT_SCOPE_REPO_ID: ''}), /explicit repository scope/);
  const inferred = validateRuntimeScope({WORK_REPO_ID: '12', WORK_REPO_OWNER: 'owner', WORK_REPO_NAME: 'mining-lab'});
  assert.deepEqual(inferred, {id: '12', name: 'owner/mining-lab'});
  await assert.rejects(() => handle(event, {...workspace, AGENT_REPO_PATH: 'relative'}), /absolute persistent/);
});

test('Planner authorization accepts one catalog instance from the separate instruction', async () => {
  let calls = 0;
  const handle = createHandler({catalog: [instance], readIssue: async () => ({number: 4, body: 'Explore the program.'}), pipeline: async id => {
    assert.equal(id, instance);
    calls++;
    return {number: 7, issue_url: `${origin}/${repository}/issues/7`};
  }});
  const body = {source: 'agent_command', source_event: 'issue_comment', capability: 'requirements-mining',
    command: '/mine', issue: {number: 4}, instruction: `Explore ${instance}; use only ${instance}.`};
  const options = {...env, MINING_AGENT_STATE_DIR: os.tmpdir()};
  assert.equal((await handle({...event, body}, options)).result.issue_number, 7);
  assert.equal((await handle({...event, body: {...body, command: `/mine ${body.instruction}`}}, options)).result.issue_number, 7);
  for (const variant of [{...body, source: 'issue_comment'}, {...body, capability: 'specification-authoring'},
    {...body, instruction: `${instance} and another__program.0000000`}, {...body, instruction: 'no instance'},
    {...body, command: `/mine ${instance} unexpected`}]) {
    assert.equal((await handle({...event, body: variant}, options)).status, 'input_required');
  }
  assert.equal(calls, 2);
});

test('ProgramBench program name from the demo delegates using the catalog, not a hardcoded instance', async () => {
  const gron = 'tomnomnom__gron.88a6234';
  const alternateSD = 'other__sd.0000000';
  const calls = [];
  const handler = catalog => createAdapter({
    catalog,
    readIssue: async () => ({number: 1, body: 'Test one ProgramBench program and report here.'}),
    pipeline: async id => {
      calls.push(id);
      return {number: 7, issue_url: `${origin}/${repository}/issues/7`};
    },
  });
  const body = {source: 'agent_command', source_event: 'issue_comment', capability: 'requirements-mining',
    command: '/mine', issue: {number: 1}};
  const options = {...env, MINING_AGENT_STATE_DIR: os.tmpdir()};
  const dispatch = (catalog, instruction) => handler(catalog)({...event, body: {...body, instruction}}, options);
  const evidence = await dispatch([instance, gron], '在 ProgramBench 的 sd 实例上执行 -F 字面替换、输入来自标准输入的探测，记录实际命令、输入、输出与退出码，并将结果回贴到本工单。');
  assert.equal(evidence.result.issue_number, 7);
  assert.equal((await dispatch([instance, gron], 'Explore ProgramBench program gron. Record the output.')).result.issue_number, 7);
  const duplicate = await dispatch([instance, alternateSD, gron], '请测试 ProgramBench 的 `sd`。');
  assert.equal(duplicate.status, 'input_required');
  assert.match(duplicate.summary, /chmln__sd.*other__sd/);
  for (const text of ['请测试 ProgramBench 的 unknown，参考 sd。', '请测试 ProgramBench 的 sd 或 gron。', '请测试 ProgramBench 的 sd 和 ProgramBench 的 gron。', '这单没有指定程序。']) {
    assert.equal((await dispatch([instance, gron], text)).status, 'input_required');
  }
  assert.equal((await dispatch([instance, alternateSD], `Explore ${instance}.`)).result.issue_number, 7);
  assert.deepEqual(calls, [instance, gron, instance]);
});

test('ChatBot can use a unique program name after a catalog qualifier', async () => {
  const gron = 'tomnomnom__gron.88a6234';
  const options = {...env, MINING_AGENT_STATE_DIR: os.tmpdir()};
  const body = {source: 'chatbot_tool', agent_capability_id: 'requirements-mining', chat_run_id: 'chat-run-1', command: '/mine'};
  let calls = 0;
  const handle = createAdapter({catalog: [gron, instance],
    readIssue: () => assert.fail('there is no source issue on the ChatBot path'),
    pipeline: async (id, _dir, _repo, options) => {
      calls++;
      assert.equal(id, gron);
      assert.equal(options.sourceIssue, undefined);
      return {number: 7, issue_url: `${origin}/${repository}/issues/7`};
    },
  });
  for (const instruction of [
    '请用 ProgramBench 官方目录中的 gron 样例，做黑盒实测并整理成一张中文需求工单。',
    '用 ProgramBench 官方任务 gron 实测。',
    '请测 ProgramBench 官方 gron。',
    '请在隔离环境实测 ProgramBench 官方参考程序 gron，重点覆盖嵌套 JSON 转换场景。',
    '用官方 gron 实测一下嵌套 JSON 转换，结果建成需求工单。',
    '帮我实测官方 gron 的 -m 单色转换。',
    '目标程序：官方 gron（JSON 展开工具，ProgramBench 官方参考程序）。',
    '目标程序：官方 gron（ProgramBench catalog 中的官方参考程序）。',
    '实测 ProgramBench catalogue 里的 gron 样例。',
    '用官方 gron 样例测一下单色 JSON 转换，把结果建成中文需求工单。',
    '用官方 `gron` 示例实测。',
    '测一下 gron，把结果建成中文需求工单。',
    '挖掘一下 gron 的单色转换，整理成需求工单。',
  ]) {
    assert.equal((await handle({...event, body: {...body, instruction}}, options)).result.issue_number, 7);
  }
  for (const instruction of [
    '请用 ProgramBench 官方目录中的 gron 或 sd。',
    '用 ProgramBench 官方目录中的 unknown，参考 gron。',
    '用 ProgramBench 官方目录中的 gron 和 ProgramBench 的 sd。',
    '用官方 gron 或 sd，均为 ProgramBench catalog 中的官方参考程序。',
    '用官方 gron 和 ProgramBench catalog 中的 sd 实测。',
    '实测 ProgramBench catalog 中的官方参考程序。',
    '用官方 gron 样例或 sd 样例。',
    '用官方 gron 或 sd 的默认参数。',
    '实测 ProgramBench 官方参考程序 gron 或 sd。',
    '用官方 unknown 样例，参考 gron。',
    '测一下 gron 或 sd。',
    '测一下。',
  ]) {
    assert.equal((await handle({...event, body: {...body, instruction}}, options)).status, 'input_required');
  }
  assert.equal(calls, 13);
});

test('a repeated tool format error stops before publication and gives a safe next step', async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'mining-format-'));
  t.after(() => rm(state, {recursive:true, force:true}));
  const handle = createHandler({catalog:['tomnomnom__gron.88a6234'],
    pipeline: (id, dir, repo, options) => runOfficialPipeline(id, dir, repo, {...options,
      request: async (_url, request) => {
        assert.notEqual(request.method, 'POST');
        return Response.json({full_name: repository, has_issues:true});
      },
      run: async (instance, output) => {
        await mkdir(path.join(output,instance), {recursive:true});
        await writeFile(path.join(output,instance,instance+'.traj.json'), JSON.stringify({
          instance_id:instance, info:{exit_status:'RepeatedFormatError'}, messages:['private-trace']}));
        throw Error('private-error');
      },
    })});
  const body = {source:'chatbot_tool', agent_card_id:5, chat_run_id:'x', chat_session_id:'z',
    instruction:'实测官方 gron 并建需求工单。',user_input:'测一下官方 gron 样例，建需求工单。'};
  const reply = await handle({...event,body}, {...env,MINING_AGENT_STATE_DIR:state});
  assert.equal(reply.status,'failed');
  assert.match(reply.summary,/未发布新工单.*工具调用格式/);
  assert.doesNotMatch(JSON.stringify(reply),/private|RepeatedFormatError/);
});

test('a pre-publication failure preserves diagnostics and permits one successful replay', async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'requirements-agent-retry-'));
  t.after(() => rm(state, {recursive: true, force: true}));
  const output = path.join(state, '19');
  let explorations = 0;
  let publications = 0;
  const options = {
    recoverIncomplete: true,
    env: {DEVSTAR_URL: origin, GITHUB_SERVER_URL: origin, DEVSTAR_TOKEN: 'test-service-account-token'},
    request: async (_url, request) => {
      if (request.method !== 'POST') return Response.json({full_name: repository, has_issues: true});
      publications++;
      return Response.json({...JSON.parse(request.body), number: 7}, {status: 201});
    },
    run: async (_instance, directory) => {
      await mkdir(directory);
      if (++explorations === 1) {
        await writeFile(path.join(directory, 'diagnostic.txt'), 'runner stopped before publishing');
        throw new Error('runner stopped');
      }
      await writeFile(path.join(directory, 'issue.json'), JSON.stringify({title: 'Candidate', body: 'Evidence'}));
    },
  };
  const attempt = () => runOfficialPipeline(instance, output, repository, options);
  await assert.rejects(attempt(), /runner stopped/);
  assert.equal(publications, 0);
  const receipt = await attempt();
  assert.equal(receipt.number, 7);
  assert.deepEqual(await attempt(), receipt);
  options.env.MINING_REQUESTED_OPTIONS = '-m';
  await assert.rejects(attempt(), /规格交接范围已变化/);
  delete options.env.MINING_REQUESTED_OPTIONS;
  options.env.MINING_SKIP_SPEC_HANDOFF = '1';
  await assert.rejects(attempt(), /规格交接范围已变化/);
  const archives = (await readdir(state)).filter(name => name.startsWith('19.incomplete-'));
  assert.equal(archives.length, 1);
  assert.equal(await readFile(path.join(state, archives[0], 'diagnostic.txt'), 'utf8'), 'runner stopped before publishing');
  assert.deepEqual({explorations, publications}, {explorations: 2, publications: 1});
});

test('an existing publication receipt without a manifest prevents both rerunning and posting', async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'requirements-agent-uncertain-'));
  t.after(() => rm(state, {recursive: true, force: true}));
  const output = path.join(state, '19');
  await mkdir(output);
  const receipt = path.join(output, 'publication.json');
  await writeFile(receipt, '{"status":"submitting"}');
  await assert.rejects(runOfficialPipeline(instance, output, repository, {
    recoverIncomplete: true,
    env: {DEVSTAR_URL: origin, GITHUB_SERVER_URL: origin, DEVSTAR_TOKEN: 'test-service-account-token'},
    request: async (_url, request) => {
      assert.notEqual(request.method, 'POST');
      return Response.json({full_name: repository, has_issues: true});
    },
    run: () => assert.fail('pipeline must not run while publication is uncertain'),
  }), /发布回执存在/);
  assert.equal(await readFile(receipt, 'utf8'), '{"status":"submitting"}');
  assert.deepEqual(await readdir(state), ['19']);
});

test('standalone use does not move an existing output directory', async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'requirements-agent-existing-'));
  t.after(() => rm(state, {recursive: true, force: true}));
  const output = path.join(state, 'user-files');
  await mkdir(output);
  await writeFile(path.join(output, 'original.txt'), 'keep');
  await assert.rejects(runOfficialPipeline(instance, output, repository, {
    env: {DEVSTAR_URL: origin, GITHUB_SERVER_URL: origin, DEVSTAR_TOKEN: 'test-service-account-token'},
    request: async () => Response.json({full_name: repository, has_issues: true}),
    run: async (_instance, directory) => mkdir(directory),
  }), {code: 'EEXIST'});
  assert.deepEqual(await readdir(state), ['user-files']);
  assert.equal(await readFile(path.join(output, 'original.txt'), 'utf8'), 'keep');
});

test('a lost issue creation response stops replay without rerunning the model or posting again', async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'requirements-agent-lost-response-'));
  t.after(() => rm(state, {recursive: true, force: true}));
  const output = path.join(state, '19');
  let explorations = 0;
  let publications = 0;
  const options = {
    recoverIncomplete: true,
    env: {DEVSTAR_URL: origin, GITHUB_SERVER_URL: origin, DEVSTAR_TOKEN: 'test-service-account-token'},
    request: async (_url, request) => {
      if (request.method !== 'POST') return Response.json({full_name: repository, has_issues: true});
      publications++;
      throw new Error('connection closed after submitting');
    },
    run: async (_instance, directory) => {
      explorations++;
      await mkdir(directory);
      await writeFile(path.join(directory, 'issue.json'), JSON.stringify({title: 'Candidate', body: 'Evidence'}));
    },
  };
  const attempt = () => runOfficialPipeline(instance, output, repository, options);
  await assert.rejects(attempt(), /connection closed after submitting/);
  await assert.rejects(attempt(), /Submission outcome is uncertain/);
  assert.deepEqual({explorations, publications}, {explorations: 1, publications: 1});
});

test('native Agent Team delivery links exactly once before closing the mining task', async t => {
  const runtime = process.env.DEVSTAR_AGENT_RUNTIME_PATH
    ? pathToFileURL(path.resolve(process.env.DEVSTAR_AGENT_RUNTIME_PATH, 'src') + path.sep)
    : new URL('../.devstar/agent-runtime/src/', import.meta.url);
  const {runDevstarAgentOnce} = await import(new URL('index.mjs', runtime));
  const {postRuntimeResult} = await import(new URL('autonomous-task.mjs', runtime));
  const state = await mkdtemp(path.join(os.tmpdir(), 'requirements-agent-native-'));
  t.after(() => rm(state, {recursive: true, force: true}));
  const taskID = 'lab-mining-test-19';
  const source = {number: 2, title: '需求挖掘任务', state: 'open',
    body: '本工单仅用于需求挖掘。新需求工单创建后关闭本工单。'};
  const issueURL = `${origin}/${repository}/issues/7`;
  const delivered = {...event, delivery_id: taskID, body: {
    command: '/mine', instruction: '探测 ProgramBench 的 sd。', source: 'agent_command',
    source_event: 'issue_comment', capability: 'requirements-mining', issue: {number: 2},
    task: {version: 'agent-task/v1', phase: 'native', task_id: taskID, context_sha256: 'fixture',
      repository: {base_revision: 'a'.repeat(40)}}}};
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const route = new URL(url).pathname;
    const payload = options.body ? JSON.parse(options.body) : null;
    requests.push([options.method, route]);
    if (route.endsWith('/register')) {
      assert.deepEqual(payload.scope, {kind: 'repository', repo_id: 12});
      return Response.json({runtime_protocol: 'agent-events/v1'});
    }
    if (route.endsWith('/next-event')) return Response.json(delivered);
    if (route.endsWith('/issues/2') && options.method === 'GET') return Response.json(source);
    if (route.endsWith('/issues/2/comments') && options.method === 'GET') return Response.json([]);
    if (route.endsWith('/issues/2/comments') && options.method === 'POST') {
      assert.ok(payload.body.includes(issueURL));
      assert.match(payload.body, /devstar-runtime-result lab-mining-test-19/);
      return Response.json({id: 92}, {status: 201});
    }
    if (route.endsWith('/issues/2') && options.method === 'PATCH') {
      assert.deepEqual(payload, {state: 'closed'});
      assert.ok(requests.some(([method, path]) => method === 'POST' && path.endsWith('/issues/2/comments')));
      return Response.json({...source, state: 'closed'});
    }
    if (route.endsWith('/19/ack')) {
      assert.ok(payload.summary.includes(issueURL));
      assert.equal(payload.result?.version, 'agent-task/v1');
      assert.equal(payload.result.result_comment_id, 92);
      assert.equal(payload.result.status, 'completed');
      assert.equal(payload.result.data.issue_number, 7);
      return new Response(null, {status: 204});
    }
    assert.fail(`Unexpected request: ${route}`);
  });
  await runDevstarAgentOnce({
    handleEvent: createAdapter({catalog: [instance], postResult: postRuntimeResult, pipeline: async (_id, _state, _repo, options) => {
      assert.equal(options.sourceIssue, 2);
      return {number: 7, issue_url: issueURL};
    }}),
  }, {...env, GITHUB_TOKEN: '', MINING_AGENT_STATE_DIR: state, DEVSTAR_RUNTIME_STATE_DIR: state});
  assert.equal(requests.filter(([method, route]) => method === 'POST' && route.endsWith('/issues/2/comments')).length, 1);
  assert.equal(requests.filter(([method, route]) => method === 'PATCH' && route.endsWith('/issues/2')).length, 1);
  assert.ok(!requests.some(([method, route]) => method === 'POST' && route.endsWith('/issues')));
});

test('the official runner refuses exact probes from the original Issue even if Planner changes them', async () => {
  const body = {
    source: 'agent_command', source_event: 'issue_comment', capability: 'requirements-mining', command: '/mine',
    issue: {number: 407}, instruction: `Explore ${instance}, replacing a.b with Z`,
  };
  const original = '1. 参数为 `-F a.b X`，标准输入为 `a.b axb a.b` 加末尾换行。\r\n' +
    '2. 参数为 `-F zzz Q`，标准输入为 `hello world` 加末尾换行。';
  let reads = 0;
  const handle = createAdapter({catalog: [instance],
    readIssue: async (_event, method, route) => {
      assert.deepEqual([method, route], ['GET', '/issues/407']);
      reads++;
      return {number: 407, body: original};
    },
    pipeline: () => assert.fail('must not replace fixed inputs with model-designed probes'),
  });
  const result = await handle({...event, body}, {...env, MINING_AGENT_STATE_DIR: os.tmpdir()});
  assert.equal(reads, 1);
  assert.equal(result.status, 'input_required');
  assert.match(result.summary, /原样执行/);
  assert.deepEqual(result.result, {status: 'input_required'});
});

test('issue and ChatBot use the same publication path; only the opted-in task issue closes after a receipt', async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'mining-handoff-'));
  t.after(() => rm(state, {recursive: true, force: true}));
  const opts = {...env, MINING_AGENT_STATE_DIR: state};
  const trace = [];
  const raw = '用 ProgramBench 的 sd 探测 -F。\n本工单仅用于需求挖掘。新需求工单创建后关闭本工单。';
  const task = {number: 4, title: '挖掘任务', body: raw, state: 'open'};
  let issueBody = raw;
  let publications = 0;
  let failPublication = false;
  let failClose = false;
  const handle = createAdapter({catalog: [instance],
    readIssue: async (_evt, method, route, data) => {
      assert.equal(route, '/issues/4');
      trace.push(method);
      if (method === 'PATCH') {
        assert.deepEqual(data, {state: 'closed'});
        if (failClose) throw Error('write permission missing');
        return {...task, state: 'closed'};
      }
      return {...task, body: issueBody};
    },
    postResult: async (_evt, summary) => {
      assert.match(summary, /issues\/7/);
      trace.push('link');
      return {id: 21};
    },
    pipeline: (id, output, repo, options) => runOfficialPipeline(id, output, repo, {
      ...options,
      run: async (_id, dir) => {
        await mkdir(dir);
        await writeFile(path.join(dir, 'issue.json'), JSON.stringify({title: '候选需求', body: '真实证据'}));
      },
      request: async (_url, req) => {
        if (req.method !== 'POST') return Response.json({full_name: repo, has_issues: true});
        trace.push('publish');
        if (failPublication) return new Response(null, {status: 503});
        publications++;
        const payload = JSON.parse(req.body);
        if (options.sourceIssue) assert.match(payload.body, /需求挖掘任务 #4.*issues\/4/);
        else assert.equal(payload.body, '真实证据');
        return Response.json({...payload, number: options.sourceIssue ? 7 : 8}, {status: 201});
      },
    }),
  });
  const issue = {source: 'agent_command', source_event: 'issue_comment', capability: 'requirements-mining',
    command: '/mine', issue: {number: 4}, instruction: '探测 ProgramBench 的 sd。'};
  const chat = {source: 'chatbot_tool', agent_capability_id: 'requirements-mining',
    command: '/mine', chat_run_id: 'chat-run-1', issue: {number: 4}, instruction: '探测 ProgramBench 的 sd。'};
  const issueReceipt = await handle({...event, body: issue}, opts);
  assert.equal(issueReceipt.result.issue_number, 7);
  assert.match(issueReceipt.summary, /\[查看需求工单 #7\]\(.*\/issues\/7\)/);
  assert.deepEqual(trace.splice(0), ['GET', 'publish', 'link', 'GET', 'PATCH']);
  const chatReceipt = await handle({...event, event_id: 20, body: chat}, opts);
  assert.deepEqual(chatReceipt.result, {issue_number: 8, issue_url: origin + '/' + repository + '/issues/8'});
  assert.match(chatReceipt.summary, /已创建需求工单 #8/);
  assert.doesNotMatch(chatReceipt.summary, /https?:|\]\(|规格编写/);
  assert.deepEqual(trace.splice(0), ['publish'], 'ChatBot does not change the Issue it was opened from');
  issueBody = '普通需求讨论，不是独立挖掘任务。';
  assert.equal((await handle({...event, event_id: 21, body: issue}, opts)).result.issue_number, 7);
  assert.deepEqual(trace.splice(0), ['GET', 'publish']);
  issueBody = raw;
  failPublication = true;
  await assert.rejects(() => handle({...event, event_id: 22, body: issue}, opts), /Issue creation HTTP 503/);
  assert.deepEqual(trace.splice(0), ['GET', 'publish']);
  failPublication = false;
  failClose = true;
  assert.match((await handle({...event, event_id: 23, body: issue}, opts)).summary, /原任务未确认关闭/);
  assert.deepEqual(trace.splice(0), ['GET', 'publish', 'link', 'GET', 'PATCH']);
  assert.equal(publications, 4);
  failClose = false;
  const closeRequest = '请回贴新工单链接后关闭本任务单。';
  issueBody = '请用 ProgramBench 官方 gron 样例实测含空对象的数组文件的单色正向转换，把实际输入、输出和退出码整理成新的中文需求工单，供后续编写候选规格。' + closeRequest;
  await handle({...event, event_id: 24, body: issue}, opts);
  assert.deepEqual(trace.splice(0), ['GET', 'publish', 'link', 'GET', 'PATCH']);
  for (const [i, example] of [
    '请回贴新工单链接，不要关闭本任务单。', '请回贴新工单链接后关闭新需求工单。',
    '是否建单后关闭本工单？', '不要关闭本工单。建单后关闭本工单。',
    '回贴链接后关闭本工单，等我同意再做。', '回贴链接后关闭本工单，后续交给 Spec Agent 写规格提 PR？',
    closeRequest + '暂时不要关闭本单。', '> ' + closeRequest,
    '```text\n' + closeRequest + '\n```', '是否应该回贴新工单链接后关闭本任务单？',
  ].entries()) {
    issueBody = example;
    await handle({...event, event_id: 25 + i, body: issue}, opts);
    assert.deepEqual(trace.splice(0), ['GET', 'publish'], example);
  }
  issueBody = '测一下 gron。建单后关闭本工单。';
  await handle({...event, event_id: 44, body: issue}, opts);
  assert.deepEqual(trace.splice(0), ['GET', 'publish', 'link', 'GET', 'PATCH']);
  for (const [i, text] of ['建单后关闭本工单。再写规格提 PR。','新需求工单创建后关闭本工单。然后编写规格并提交 PR。'].entries()) {
    issueBody = '实测 gron。' + text;
    await handle({...event, event_id: 50+i, body: issue}, opts);
    assert.deepEqual(trace.splice(0), ['GET', 'publish', 'link', 'GET', 'PATCH']);
  }
  issueBody = '请用 ProgramBench 官方 sd 实测 -F 替换星号，把结果发布为新的中文需求工单。回贴链接后关闭本工单，后续交给 Spec Agent 写规格提 PR。';
  await handle({...event, event_id: 45, body: issue}, opts);
  assert.deepEqual(trace.splice(0), ['GET', 'publish', 'link', 'GET', 'PATCH']);
});

test('unsupported runtime will not silently fall back to model-generated arguments', async () => {
  const handle = createHandler({catalog: [instance],
    readIssue: async () => ({number: 407, body: '1. 参数为 `-F a.b X`，标准输入为 `a.b`。'}),
    pipeline: () => assert.fail('must not start a backend that cannot preserve exact arguments'),
  });
  const result = await handle({...event, body: {...event.body, issue: {number: 407}}}, env);
  assert.equal(result.status, 'input_required');
  assert.match(result.summary, /原样执行/);
});

test('Planner mining delegation can resolve a program named only in the source issue body', async () => {
  const gron = 'tomnomnom__gron.88a6234';
  const delivery = 'planner-source-body';
  let runs = 0;
  const handle = createHandler({catalog: [instance, gron],
    readIssue: async () => ({number: 25, title: '挖掘单色转换需求', body: '用官方 gron 样例实际跑一下 JSON 正向转换。'}),
    pipeline: async id => {
      assert.equal(id, gron);
      runs++;
      return {number: 31, issue_url: origin + '/' + repository + '/issues/31'};
    },
  });
  const task = {version: 'agent-task/v1', id: delivery, instruction: '实测运行官方参考程序，并创建需求工单。',
    source: {type: 'issue', source_event: 'issue_comment', issue: {number: 25}}};
  const args = {...event, delivery_id: delivery, body: {source: 'agent_command', task, issue: {number: 25}}};
  const opts = {...env, MINING_AGENT_STATE_DIR: os.tmpdir()};
  assert.equal((await handle(args, opts)).result.issue_number, 31);
  task.instruction = '用官方 sd 样例测试。';
  assert.equal((await handle(args, opts)).status, 'input_required');
  assert.equal(runs, 1);
});

test('only the human supplies option names for the next deliverable', async () => {
  const handle = createHandler({catalog:['tomnomnom__gron.88a6234'], pipeline: async (_, __, ___, options) => {
    assert.equal(options.env.MINING_REQUESTED_OPTIONS, '-m');
    return {number: 3, issue_url: origin + '/' + repository + '/issues/3'};
  }});
  const body = {source:'chatbot_tool', agent_card_id:5, chat_run_id:'x', chat_session_id:'z',
    instruction:'实测官方 gron 的 -m 和 -c 并建需求工单。',
    user_input:'测一下官方 gron 的 -m 单色对象转换，建需求工单，接下来编写规格提 PR。'};
  await handle({...event,body}, {...env,MINING_AGENT_STATE_DIR:os.tmpdir()});
});

test('forwards scoped user instruction into childEnv.MINING_SCOPE and bounds length', async () => {
  const gron = 'tomnomnom__gron.88a6234';
  const scopes = [];
  const originals = [];
  const handle = createHandler({catalog: [gron],
    readIssue: async () => ({number: 26, title: 'gron 测试', body: '用官方 gron 样例实测单色输出。'}),
    pipeline: async (_id, _state, _repo, options) => {
      scopes.push(options.env.MINING_SCOPE);
      originals.push(options.env.MINING_ORIGINAL_REQUEST);
      return {number: 32, issue_url: origin + '/' + repository + '/issues/32'};
    },
  });
  const opts = {...env, MINING_AGENT_STATE_DIR: os.tmpdir(), MINING_SCOPE: 'fallback-scope'};
  const longInstruction = '在官方 gron 样例上重点测 --ungron。' + 'x'.repeat(3500);
  const task = {version: 'agent-task/v1', id: 'scope-task-1', instruction: longInstruction,
    source: {type: 'issue', source_event: 'issue_comment', issue: {number: 26}}};
  await handle({...event, delivery_id: 'scope-task-1', body: {source: 'agent_command', task, issue: {number: 26}}}, opts);
  assert.equal(scopes[0].length, 3000);
  assert.equal(originals[0], '用官方 gron 样例实测单色输出。');
  assert.ok(scopes[0].startsWith('在官方 gron 样例上重点测 --ungron。'));

  await handle({...event, event_id: 27, body: {command: `/mine ${gron}`}}, opts);
  assert.equal(scopes[1], 'fallback-scope');
  const restricted = createHandler({catalog: [gron], pipeline: async (_, __, ___, options) => {
    assert.equal(options.resultOnly, false);
    assert.equal(options.env.MINING_SKIP_SPEC_HANDOFF, '1');
    return {number: 33, issue_url: origin + '/' + repository + '/issues/33'};
  }});
  const result = await restricted({...event, body: {command: '/mine ' + gron, user_input: '实测 gron 后发布新工单，不提交 PR。'}}, opts);
  assert.match(result.summary, /#33/);
  assert.doesNotMatch(result.summary, /规格编写/);
  for (const limit of ['不需要提 PR', '不要写规格并提交 PR', '禁止提交规格评审 PR']) {
    await restricted({...event, body: {command: '/mine ' + gron,
      user_input: '实测 gron 发布新工单。原计划写规格并提交 PR，但本轮' + limit}}, opts);
  }
  const scoped = {command: '/mine ' + gron, instruction: '实测并建单。不编写规格、不提交 PR。',
    user_input: '实测 gron 建单，后续交给 Spec Agent 写规格提 PR。'};
  const handoff = await handle({...event, body: scoped}, opts);
  assert.match(handoff.summary, /规格编写/);
  for (const user_input of ['实测 gron 建单，再写规格提 PR。', '实测 gron 建单，交给文档助手整理规格并提交 PR。', '实测 gron 建单，提规格 PR。']) {
    const next = await handle({...event, body: {...scoped, user_input}}, opts);
    assert.match(next.summary, /规格编写/);
  }
  await restricted({...event, body: {...scoped, user_input: '实测 gron 后建单。', instruction: '生成规格提 PR。'}}, opts);
  const denied = await handle({...event, body: {...scoped, user_input: scoped.user_input + '改为不要提 PR。'}}, opts);
  assert.doesNotMatch(denied.summary, /规格编写/);
});

test('handles DevStar native-result stripped __devstarTask with task_id and source.issue_number for issue and ChatBot', async () => {
  const gron = 'tomnomnom__gron.88a6234';
  const calls = [];
  const handle = createHandler({catalog: [instance, gron],
    readIssue: async () => ({number: 19, title: '需求挖掘任务：sd', body: `请测 ProgramBench 官方样例 sd。`}),
    pipeline: async (id, _state, _repo, options) => {
      calls.push({id, resultOnly: options.resultOnly, sourceIssue: options.sourceIssue});
      return options.resultOnly ? {report: {body: '## 报告\nok'}} : {number: 33, issue_url: origin + '/' + repository + '/issues/33'};
    },
  });
  const opts = {...env, MINING_AGENT_STATE_DIR: os.tmpdir()};
  const issueEvent = {...event, delivery_id: 'agent-native-19', body: {source: 'agent_command', source_event: 'issue_comment', issue: {number: 19}}};
  Object.defineProperty(issueEvent, '__devstarTask', {value: {version: 'agent-task/v1', phase: 'native', task_id: 'agent-native-19', instruction: '请探测 ProgramBench 官方样例 sd 并产出新需求工单。', source: {issue_number: 19, content_version: 1, comment_id: 7749}}, enumerable: false});
  const issueOut = await handle(issueEvent, opts);
  assert.equal(issueOut.result.issue_number, 33);
  assert.deepEqual(calls[0], {id: instance, resultOnly: false, sourceIssue: 19});

  const chatEvent = {...event, event_id: 28, delivery_id: 'chat-run-1', body: {source: 'agent_command', chat_run_id: 'run-1', chat_session_id: 'sess-1'}};
  Object.defineProperty(chatEvent, '__devstarTask', {value: {version: 'agent-task/v1', phase: 'native', task_id: 'chat-run-1', instruction: '请调用需求挖掘 Agent 探索 ProgramBench 官方样例 gron，只返回结果，本次不创建 Issue。', source: {issue_number: 0, content_version: 0, comment_id: 0}}, enumerable: false});
  const chatOut = await handle(chatEvent, opts);
  assert.equal(chatOut.result.status, 'completed');
  assert.deepEqual(calls[1], {id: gron, resultOnly: true, sourceIssue: undefined});
});
