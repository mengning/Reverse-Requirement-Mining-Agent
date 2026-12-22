import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {requestRepoJSON} from '../.devstar/agent-runtime/src/index.mjs';
import {readFixedProbes} from './fixed-probes.mjs';

const instancePattern = /^[A-Za-z0-9._-]+__[A-Za-z0-9._-]+\.[0-9a-f]{7,40}$/;
const instructionInstance = /(?<![A-Za-z0-9._-])[A-Za-z0-9._-]+__[A-Za-z0-9._-]+\.[0-9a-f]{7,40}(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;
const programName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const officialSampleName = /官方[ \t]*`?([A-Za-z0-9][A-Za-z0-9._-]*)`?[ \t]*(?=样例|示例|实例|实测|的|[（(]|-(?=[A-Za-z-])|或|和|与|、)/gi;
const benchmarkName = /\bProgramBench[ \t]*(?:的[ \t]*)?(?:(?:官方[ \t]*)?(?:任务目录|目录|样例|实例|参考程序|程序|任务)(?:中|里)?(?:的)?[ \t]*|官方[ \t]+|(?:official[ \t]+)?(?:sample|instance|program)[ \t]+)?`?([A-Za-z0-9][A-Za-z0-9._-]*)`?/gi;
const alternativeName = /^[ \t]*(?:或(?:者)?|与|和|、|\/|\b(?:or|and)\b)[ \t]*`?[A-Za-z0-9]/i;
const repoPattern = /^[\w.-]+\/[\w.-]+$/;
const resultOnlyPattern = /(?:不(?:要|用|必|需要?|可以|准|允许)?|禁止|无需|不得|勿|(?<![分特])别)(?:再|为此|直接|自动|替我|帮我|把结果)?\s*(?:(?:创建|新建|生成|另建|发布|整理|建)(?:为|成|到|至)?\s*(?:一张|一个|一份|个)?\s*(?:新(?:的)?\s*)?(?:中文)?(?:需求)?(?:工单|issue)|建单)|(?:只|仅)(?:要|需|需返回|返回|给出|产出|回复|展示|输出|给我)\s*(?:本次|挖掘|需求挖掘|实测)?\s*(?:结果|报告)|\b(?:do not|don't|never)\s+(?:create|open|publish)\s+(?:an?\s+|new\s+)*(?:issues?|tickets?)\b|\b(?:report|results?)\s+only\b/iu;
// “只做探测与建单” limits the scope to two actions, not the first action alone.
const deferredPublication = /(?:先|本轮|这次)(?:只|仅)(?:做|进行)?(?:实测|探测|挖掘|测试|采集|验证)(?!\s*(?:与|和|并且?|及|、)\s*(?:建单|(?:新建|创建|发布)(?:新的?)?(?:中文)?(?:需求)?工单))|(?:结果就绪后|确认后|下一阶段|另行授权后)再?[^。！？]{0,16}(?:建单|发布[^。！？]{0,8}工单|创建[^。！？]{0,8}工单)/u;
const positiveInt = (value) => /^[1-9]\d*$/.test(String(value ?? '')) && Number.isSafeInteger(Number(value));
const validRepository = (name) => typeof name === 'string' && name === name.trim() &&
  repoPattern.test(name) && name.split('/').every(part => part !== '.' && part !== '..');

function isIssueDelegation(body) {
  return body.source === 'agent_command' && body.source_event === 'issue_comment' &&
    body.capability === 'requirements-mining' && positiveInt(body.issue?.number) && !body.chat_run_id && !body.pull_request;
}

function isManualIssueDelegation(body) {
  return body.source === 'issue_comment' && body.source_event === 'issue_comment' &&
    positiveInt(body.issue?.number) && !body.chat_run_id && !body.pull_request;
}

function isChatDelegation(body) {
  const card = positiveInt(body.agent_card_id) && body.chat_session_id &&
    !body.agent_capability_id && !body.capability && !body.issue && !body.issue_number;
  return ((body.source === 'chatbot_tool' && (body.agent_capability_id === 'requirements-mining' || card)) ||
    (body.source === 'agent_command' && body.capability === 'requirements-mining')) &&
    Boolean(String(body.chat_run_id ?? '').trim()) && !body.pull_request;
}

function authorizesSourceClosure(source) {
  // Only an instruction in the source issue can authorize closing it, not a quoted example.
  const prose = source.body.replace(/^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]{0,3}\1[ \t]*\r?$|(?![\s\S]))/gmu, '')
    .replace(/^(?:[ \t]*>| {4}|\t).*$/gmu, '');
  if (/(?:不(?:要|得|必|用|能|可|应|需)?|别|禁止|勿|暂缓|暂不)(?:再|自动|立即|直接)?关(?:闭|单)|保持(?:本单|本工单|本任务单)?开启/u.test(prose)) return false;
  if (/(?:^|[。；;！!\n])[ \t]*(?:请)?(?:建单|创建新需求工单|发布新需求工单|新需求工单(?:创建|发布))后[，, \t]*(?:请)?关闭(?:本|原)(?:任务单|工单|单)(?:[。；;！!][ \t]*(?:再|然后|接着|后续)(?:编写|写|整理)?规格并?(?:提|提交)\s*PR)?[。！!]?[ \t]*$/imu.test(prose)) return true;
  if (/^(?:本单|本工单)(?:仅用于|只用于)需求挖掘[。；;]\s*(?:需求工单|新需求工单)(?:创建|发布|交付)后关闭本(?:工)?单[。！!]?\s*$/mu.test(prose)) return true;
  return /(?:^|[。；;！!\n])[ \t]*(?:请)?(?:回贴|回帖|回填|贴回|回复)(?:(?:新需求工单|新工单|需求工单)的?)?链接(?:之)?后[，, \t]*(?:再)?关闭(?:本|原)(?:任务单|工单|单)(?:[，,]\s*(?:后续|然后|再)(?:(?:交给|由|让)\s*@?[\p{L}\d_.-]+(?:[ \t]+[\w.-]+)?\s*)?(?:写|编写|整理)规格(?:并?(?:提|提交)\s*PR)?)?(?=[ \t]*(?:\r?$|[。！!]))/imu.test(prose);
}

function lookupInstruction(instruction, supplemental, known, aliases, name) {
  if (instruction.length > 8000) return {};
  const ids = new Set([instruction, ...supplemental].flatMap(text =>
    [...String(text ?? '').matchAll(instructionInstance)].map(match => match[0])));
  if (ids.size) {
    const [instance] = ids;
    return ids.size === 1 && known.has(instance) && (!name || aliases.get(name.toLowerCase())?.includes(instance)) ? {instance} : {};
  }
  // In mixed-language prose "ProgramBench catalog 中的" qualifies a name;
  // it is not another candidate. Keep real alternatives ambiguous.
  const context = [instruction, ...supplemental].filter(Boolean).join('\n')
    .replace(/\b(ProgramBench[ \t]+(?:官方[ \t]*)?)catalog(?:ue)?[ \t]*(?=中|里)/gi, '$1目录');
  const mentions = [...context.matchAll(benchmarkName), ...context.matchAll(officialSampleName)];
  if (mentions.some(m => alternativeName.test(context.slice(m.index + m[0].length).replace(/^[ \t]*(?:样例|示例|实例)/u, '')))) return {};
  const names = new Set(mentions.map(m => m[1].toLowerCase().replace(/\.$/, '')));
  if (!names.size) {
    // A short request still has an explicit subject; never infer it from the page or repo name.
    const plain = [...context.matchAll(/(?:测一下|测试一下|实测|探测|跑一下|测试|挖掘一下|挖掘)[ \t]*`?([A-Za-z0-9][A-Za-z0-9._-]*)`?/gu)];
    if (plain.some(m => alternativeName.test(context.slice(m.index + m[0].length)))) return {};
    for (const m of plain) names.add(m[1].toLowerCase().replace(/\.$/, ''));
  }
  if (names.size > 1 || (name && names.size && !names.has(name.toLowerCase()))) return {};
  if (!name) [name] = names;
  return lookupName(name, aliases);
}

function lookupName(name, aliases) {
  if (!name || !programName.test(name)) return {};
  const matches = aliases.get(name.toLowerCase()) ?? [];
  return matches.length === 1 ? {instance: matches[0]} : {name, matches};
}

function lookupInstance(body, known, aliases, source) {
  const manual = isManualIssueDelegation(body);
  const original = String(body.command ?? '').trim();
  const chatText = String(body.instruction ?? '').trim();
  if (isChatDelegation(body) && chatText && (!original || original === chatText)) {
    return lookupInstruction(chatText, [body.user_input], known, aliases);
  }
  const command = manual && !original.startsWith('/') ? '/mine' : original;
  const parts = command.split(/\s+/);
  if (parts[0] !== '/mine') return {};
  const instruction = manual && command === '/mine'
    ? [source?.title, source?.body, original === '/mine' ? '' : original].filter(Boolean).join('\n').trim()
    : String(body.instruction ?? body.workflow?.selected_operation ?? '').trim();
  let name;
  if ((!isIssueDelegation(body) && !isChatDelegation(body) && !manual) || !instruction) {
    if (parts.length !== 2) return {};
    if (instancePattern.test(parts[1])) return known.has(parts[1]) ? {instance: parts[1]} : {};
    name = parts[1];
  } else {
    // Runtime may append the separate Planner instruction to the verb before invoking us.
    if (command !== '/mine' && command !== `/mine ${instruction}`) {
      if (!isChatDelegation(body) || parts.length !== 2) return {};
      if (instancePattern.test(parts[1])) return known.has(parts[1]) ? {instance: parts[1]} : {};
      name = parts[1];
    }
    return lookupInstruction(instruction, [body.user_input, source?.title], known, aliases, name);
  }
  return lookupName(name, aliases);
}

const needInput = summary => ({status: 'input_required', summary, result: {status: 'input_required'}});

export function validateRuntimeScope(env) {
  const scopeKind = String(env.DEVSTAR_AGENT_SCOPE_KIND ?? '').trim();
  const explicitID = String(env.DEVSTAR_AGENT_SCOPE_REPO_ID ?? '').trim();
  const workID = String(env.WORK_REPO_ID ?? '').trim();
  const id = scopeKind ? explicitID : (explicitID || workID);
  if ((scopeKind && scopeKind !== 'repository') || !positiveInt(id)) {
    throw new Error('Mining requires an explicit repository scope');
  }
  if (!scopeKind && !positiveInt(workID)) {
    throw new Error('Mining requires an explicit repository scope');
  }
  const legacyName = env.MINING_AGENT_REPOSITORY;
  if (legacyName && !validRepository(legacyName)) throw new Error('Invalid MINING_AGENT_REPOSITORY');
  if (!env.WORK_REPO_ID) return {id, name: legacyName || undefined};
  const name = env.WORK_REPO_OWNER && env.WORK_REPO_NAME && `${env.WORK_REPO_OWNER}/${env.WORK_REPO_NAME}`;
  if (String(env.WORK_REPO_ID) !== id || !validRepository(name) || (legacyName && legacyName !== name)) {
    throw new Error('Mining workspace does not match the bound repository');
  }
  return {id, name};
}

export function createHandler({catalog, pipeline, signal, readIssue = requestRepoJSON, postResult}) {
  const known = new Set(catalog);
  const aliases = new Map();
  for (const id of known) {
    if (!instancePattern.test(id)) continue;
    const name = id.slice(id.indexOf('__') + 2, id.lastIndexOf('.')).toLowerCase();
    aliases.set(name, [...(aliases.get(name) ?? []), id]);
  }
  return async function handleEvent(event, env) {
    const body = event.body ?? {};
    const strippedTask = event.__devstarTask && typeof event.__devstarTask.instruction === 'string' && event.__devstarTask.source
      ? event.__devstarTask
      : undefined;
    const task = body.task ?? strippedTask;
    const {id: repoID, name: boundName} = validateRuntimeScope(env);
    // The Runtime supplies the repository on the event envelope, not in the instruction.
    const repository = event.repository?.full_name;
    if (String(event.repository?.id) !== repoID || !validRepository(repository) ||
        (boundName && repository !== boundName) || !positiveInt(event.event_id)) {
      throw new Error('Mining requires an event from the bound repository');
    }
    const taskID = task?.id ?? task?.task_id;
    if (task && (task.version !== 'agent-task/v1' || taskID !== event.delivery_id ||
        typeof task.instruction !== 'string' || !task.instruction.trim() || !task.source)) {
      return needInput('无法确认受委托的挖掘任务。未运行探测或建单。');
    }
    const taskIssue = task?.source.issue;
    const taskIssueNumber = taskIssue?.number ?? task?.source.issue_number;
    const chat = task
      ? (body.source === 'chatbot_tool' || (!task.source.type && body.source === 'agent_command' && !body.pull_request)) &&
        Boolean(String(body.chat_run_id ?? '').trim())
      : isChatDelegation(body);
    if (!chat && (body.pull_request || body.issue?.pull_request || task?.source.type === 'pull_request' ||
        task?.source.pull_request || taskIssue?.pull_request || body.source_event === 'pull_request_comment')) {
      return needInput('请从挖掘任务工单或仓库 ChatBot 发起需求挖掘，不在 PR 上执行。');
    }

    const platform = new URL(env.SELF_URL || env.DEVSTAR_PLATFORM_URL);
    if (platform.username || platform.password || platform.pathname !== '/' || platform.search || platform.hash) {
      throw new Error('Expected a trusted DevStar origin');
    }
    const credential = event.credentials?.service_account?.token;
    const issueDelegation = task
      ? !chat && positiveInt(taskIssueNumber) && (
        (task.source.type === 'issue' && task.source.source_event === 'issue_comment') ||
        (!task.source.type && (body.source_event === 'issue_comment' || !body.source_event))
      )
      : isIssueDelegation(body) || isManualIssueDelegation(body);
    if (task && (!chat && !issueDelegation || issueDelegation && body.issue?.number != null &&
        Number(body.issue.number) !== Number(taskIssueNumber))) {
      return needInput('无法确认挖掘任务的来源。未运行探测或建单。');
    }
    const sourceNumber = chat ? null : task ? taskIssueNumber : body.issue?.number;
    let source;
    if (positiveInt(sourceNumber)) {
      if (!String(credential ?? '').trim()) throw new Error('The delegated event has no service-account credential');
      source = await readIssue(event, 'GET', `/issues/${Number(sourceNumber)}`, undefined, env);
      if (Number(source?.number) !== Number(sourceNumber) || typeof source.body !== 'string' || source.pull_request)
        throw new Error('Cannot verify the source issue');
      try {
        if (readFixedProbes(source.body).length)
          return needInput('官方探索运行器不保证固定参数和输入原样执行。未运行探测或建单。');
      } catch (error) {
        return needInput(error.message);
      }
    }
    const {instance, name, matches} = task
      ? lookupInstruction(task.instruction, [body.user_input, source?.title, source?.body], known, aliases)
      : lookupInstance(body, known, aliases, source);
    if (!instance) {
      const summary = matches?.length
        ? `目录中有多个名为 ${name} 的样例，请选一个：${matches.slice(0, 8).join('、')}。`
        : name ? `当前目录没有可运行的 ${name} 样例。请确认要测哪个程序。` : '请明确要测的一个 ProgramBench 程序。';
      return needInput(summary + ' 未启动探测或建单。');
    }
    if (!String(credential ?? '').trim()) throw new Error('The delegated event has no service-account credential');
    // A delegated instruction may repeat conditional guidance from the card.
    // Never strip restrictions from the user's words or infer a publishing grant.
    const instruction = String(task?.instruction ?? body.instruction ?? '');
    const issueDelivery = /(?:建成|创建|建|发布到|发布为|发到)(?:一张|一个)?(?:新的?)?(?:中文)?(?:需求)?工单/u;
    const requestedIssue = chat && issueDelivery.test(body.user_input ?? '');
    let deliveryInstruction = requestedIssue
      ? instruction.replace(/(?:只|仅)(?:要|需)(结果|报告)时(?:就|只)?返回\1(?=[。；\n]|$)/gu, '')
      : instruction;
    // A restriction on *other* work cannot grant issue creation by itself.
    // Check the unmodified user input and every separate veto below.
    if (requestedIssue && issueDelivery.test(instruction)) {
      deliveryInstruction = deliveryInstruction.replace(/(?:本次|本轮|这次)不建单(?:之外|以外)的其[它他]交付(?=[：:。；\n]|$)/gu, '');
    }
    // A planner may limit the work product to findings (not writing a PR)
    // while explicitly authorizing their publication. Never edit a human veto.
    if (task && (issueDelivery.test(instruction) || /发布(?:为|到)?(?:一份|一张|一个)?(?:新的?)?(?:中文)?(?:需求)?工单/u.test(instruction)) &&
        [body.user_input, source?.body, source?.title].some(text => issueDelivery.test(text ?? ''))) {
      // "Once results are ready, publish" orders the steps. A human
      // confirmation, deferred grant or explicit result-only limit still wins.
      deliveryInstruction = deliveryInstruction
        .replace(/(?:只|仅)(?:要|需)(?:实测|挖掘)?(?:结果|报告)(?=(?:时[，,]?\s*不额外产出其[他它]工单|(?:之外|以外)不额外产出(?=[，,。；;\n]|$)))/gu, '')
        .replace(/结果就绪后(?=(?:按(?:你的?)?默认方式|直接|立即|就)?(?:发布|创建|新建|建单))/gu, '')
        .replace(/(?:只|仅)(?:要|需)(?:实测|挖掘)结果(?=[，,；;]\s*不(?:编写|撰写|提交|创建|写|提)(?:规格(?:文档)?)?\s*PR\b)/giu, '');
    }
    const resultOnly = [deliveryInstruction, body.user_input, !task ? body.command : undefined, source?.title, source?.body]
      .some(value => typeof value === 'string' && (resultOnlyPattern.test(value) || deferredPublication.test(value)));
    const stateRoot = env.MINING_AGENT_STATE_DIR || path.join(env.AGENT_REPO_PATH || '', '.devstar', 'runtime', 'mining');
    if (!path.isAbsolute(stateRoot)) throw new Error('Mining needs an absolute persistent AGENT_REPO_PATH or MINING_AGENT_STATE_DIR');
    const state = path.join(stateRoot, repoID, String(event.event_id));
    if (source?.state === 'closed') {
      const prior = await readFile(path.join(state, 'publication.json'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      if (!prior || JSON.parse(prior).status !== 'created')
        return needInput('挖掘任务工单已关闭，未启动探测或建单。');
    }
    const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) =>
      /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|LANG|LC_ALL|DOCKER_HOST|DOCKER_CONTEXT|DOCKER_CONFIG|DOCKER_CERT_PATH|DOCKER_TLS_VERIFY|OPENJIUWEN_API_BASE|OPENJIUWEN_API_KEY|OPENJIUWEN_MODEL|MINING_PYTHON|MINING_OFFICIAL_IMAGE_ID|MINING_OFFICIAL_LAB_LABEL|MINING_OFFICIAL_RECOVERY_SOURCE)$/i.test(name)));
    const userScope = [task?.instruction, body.user_input, source?.title && source?.body ? `${source.title}\n${source.body}` : (source?.body || source?.title)]
      .map(v => String(v ?? '').trim()).find(v => v.length > 0) || '';
    if (userScope) childEnv.MINING_SCOPE = userScope.slice(0, 3000);
    else if (env.MINING_SCOPE) childEnv.MINING_SCOPE = env.MINING_SCOPE;
    // A delegation is a plan, not evidence of a requested behavior change.
    // Preserve the original statement separately; never derive grants from it.
    const original = chat ? body.user_input : source?.body;
    if (typeof original === 'string' && original.trim() && original.trim() !== userScope) {
      childEnv.MINING_ORIGINAL_REQUEST = original.trim().slice(0, 3000);
    }
    // Only the original requester can ask for the next deliverable. The
    // mining instruction may independently forbid this agent from publishing it.
    const human = [body.user_input, source?.title, source?.body, !task && body.command]
      .filter(value => typeof value === 'string').join('\n');
    const wantsReview = /(?:写|编写|整理|生成|补充|交付)(?:候选)?规格[^。！？\n]{0,24}(?:提|提交|发起|创建)\s*(?:评审)?\s*PR\b|(?:提|提交|发起|创建)\s*(?:候选)?规格(?:评审)?\s*PR\b/iu;
    const noReview = /[只仅]建单|(?:不需要|不要|不用|无需|禁止|不允许|别|不|不得|暂缓|暂不|勿)(?:再|自动|直接)?\s*(?:(?:写|编写|整理|生成|补充|交付)(?:候选)?规格|(?:提出|提交|提|创建|发起|发布|生成|开|发|写)\s*(?:候选)?(?:规格)?(?:评审)?\s*PR\b)|do not (?:create|open) (?:a )?PR\b/iu;
    const skipHandoff = !wantsReview.test(human) || noReview.test(human);
    if (skipHandoff) childEnv.MINING_SKIP_SPEC_HANDOFF = '1';
    // Carry option names, not private chat text, into the public handoff.
    const options = [...new Set(human.match(/(?<![A-Za-z0-9_./-])(?:-[A-Za-z]|--[A-Za-z][A-Za-z0-9-]{0,31})(?![A-Za-z0-9_-])/gu) ?? [])];
    if (!skipHandoff && !resultOnly && options.length) childEnv.MINING_REQUESTED_OPTIONS = options.slice(0, 12).join(' ');
    const sourceIssue = issueDelegation ? Number(sourceNumber) : undefined;
    const receipt = await pipeline(instance, state, repository, {signal, sourceIssue, resultOnly, recoverIncomplete: true, env: {
      ...childEnv, DEVSTAR_URL: platform.origin, GITHUB_SERVER_URL: platform.origin, DEVSTAR_TOKEN: credential,
      MINING_EXECUTION_LABEL: `devstar-mining-run=${randomUUID().replaceAll('-', '')}`,
    }});
    if (receipt?.failure === 'probe_limit') {
      return {status: 'failed', result: {status: 'failed'},
        summary: '需求挖掘未完成。运行器在提交报告前已达到调用限制，未发布新工单。请缩小本次要验证的功能范围，再发起挖掘。'};
    }
    if (receipt?.failure === 'invalid_probe_format') {
      return {status: 'failed', result: {status: 'failed'},
        summary: '需求挖掘未完成。模型连续返回了运行器无法识别的操作，未生成可核验的报告，也未发布新工单。请维护者检查模型的工具调用格式，修复后再发起挖掘。'};
    }
    if (resultOnly) {
      if (!receipt.report?.body?.trim()) throw Error('Exploration did not return a report');
      return {summary: chat ? '需求挖掘完成，未创建工单。' : `需求挖掘完成（未创建工单）：\n\n${receipt.report.body}`,
        result: {status: 'completed', report: receipt.report.body}};
    }
    const issue = new URL(receipt.issue_url);
    if (!positiveInt(receipt.number) || receipt.number === sourceIssue || issue.origin !== platform.origin ||
        issue.pathname !== `/${repository}/issues/${receipt.number}`) {
      throw new Error('Publication did not return an issue in the bound repository');
    }
    // The chat card renders the verified issue_url separately as a link.
    let summary = chat
      ? `实测完成，已创建需求工单 #${receipt.number}。`
      : `需求挖掘完成：[查看需求工单 #${receipt.number}](${issue.href})。`;
    if (!skipHandoff) summary += '请在新工单中确认规格编写授权。';
    if (sourceIssue && source?.state !== 'closed' && authorizesSourceClosure(source) && postResult) {
      // The shared Runtime writes/reuses the one native receipt before we close.
      const linked = await postResult(event, summary, env);
      if (!positiveInt(linked?.id)) throw Error('Could not verify the source issue receipt');
      try {
        const current = await readIssue(event, 'GET', `/issues/${sourceIssue}`, undefined, env);
        if (current?.number === sourceIssue && current.state === 'open' && current.body === source.body && current.title === source.title) {
          const closed = await readIssue(event, 'PATCH', `/issues/${sourceIssue}`, {state: 'closed'}, env);
          if (closed?.number !== sourceIssue || closed.state !== 'closed') summary += ' 原任务未确认关闭。';
        } else if (current?.state !== 'closed') {
          summary += ' 原任务已有变更，未关闭。';
        }
      } catch {
        summary += ' 原任务未确认关闭，可人工核对。';
      }
    }
    return {summary,
      result: {issue_number: receipt.number, issue_url: issue.href}};
  };
}
