// haiku.ts offline: the reply parser, the request file, haiku()/checkScreen()/reviewModel() against a fake CLI exec,
// checkExecution() against a fake fetch and fake Claude CLI. No real CLI, model, browser or network.
//   pnpm exec tsx --test nodes/haiku.test.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Page } from 'playwright';
import { site } from '../console/site.ts';
import { checkExecution, checkScreen, type Exec, haiku, opusCompletion, parseReply, prepare, type ProcessRequest, reviewModel } from './haiku.ts';

function restoreEnv(saved: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

const RUN_ID = '01234567-89ab-4cde-8f01-23456789abcd';
const PNG = Buffer.from('fake png bytes');
const DATA_URL = `data:image/png;base64,${PNG.toString('base64')}`;
const plain = { toolNames: new Set<string>(), jsonFormat: false };
const withTool = { toolNames: new Set(['click']), jsonFormat: false };

// A temporary HOME plus variables the CLI runner must never see.
const fakeEnv = (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), 'haiku-home-'));
  const names = ['HOME', 'MIDSCENE_MODEL_API_KEY', 'TARGET_BASE_URL', 'MIDSCENE_MODEL_NAME', 'MIDSCENE_MODEL_BASE_URL'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, { HOME: home, MIDSCENE_MODEL_API_KEY: 'secret-midscene', TARGET_BASE_URL: 'http://127.0.0.1:4701' });
  // checkScreen then asks its default, Haiku.
  delete process.env.MIDSCENE_MODEL_NAME;
  t.after(() => {
    restoreEnv(saved);
    rmSync(home, { recursive: true, force: true });
  });
  return home;
};

const jsonl = (lines: Record<string, unknown>[]) => `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;

// Fake Claude stream-json output as `claude -p --output-format stream-json --verbose` emits it.
const fakeClaude = (
  resultText: string,
  options: {
    model?: string;
    initModel?: string;
    assistantModel?: string;
    sessionId?: string;
    resultSessionId?: string;
    isError?: boolean;
    subtype?: string;
    inspect?: (req: ProcessRequest) => void;
  } = {},
) => {
  const calls: ProcessRequest[] = [];
  const sessionId = options.sessionId ?? RUN_ID;
  const model = options.model ?? 'claude-haiku-5-5';
  const initModel = options.initModel ?? model;
  const exec: Exec = async (req) => {
    calls.push(req);
    options.inspect?.(req);
    const events: Record<string, unknown>[] = [
      { type: 'system', subtype: 'init', session_id: sessionId, model: initModel },
      { type: 'assistant', session_id: sessionId, message: { model: options.assistantModel ?? initModel } },
      {
        type: 'result',
        subtype: options.subtype ?? (options.isError ? 'error' : 'success'),
        is_error: options.isError ?? false,
        session_id: options.resultSessionId ?? sessionId,
        result: resultText,
      },
    ];
    return jsonl(events);
  };
  return { exec, calls };
};

// Fake Codex JSONL output as `codex exec --json` emits it.
const fakeCodex = (
  messageText: string,
  options: {
    threadId?: string;
    failed?: boolean;
    toolItem?: string;
    inspect?: (req: ProcessRequest) => void;
  } = {},
) => {
  const calls: ProcessRequest[] = [];
  const threadId = options.threadId ?? RUN_ID;
  const exec: Exec = async (req) => {
    calls.push(req);
    options.inspect?.(req);
    const events: Record<string, unknown>[] = [{ type: 'thread.started', thread_id: threadId }, { type: 'turn.started' }];
    if (options.toolItem) events.push({ type: 'item.started', item: { id: 'item_tool', type: options.toolItem } });
    if (messageText !== '') events.push({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: messageText } });
    events.push(options.failed ? { type: 'turn.failed', error: { message: 'failed' } } : { type: 'turn.completed' });
    return jsonl(events);
  };
  return { exec, calls };
};

const signal = () => new AbortController().signal;

test('parseReply returns content-only replies, a whole-answer fence tolerated', () => {
  assert.deepEqual(parseReply('{"content":"Done"}', plain), { content: 'Done' });
  assert.deepEqual(parseReply('```json\n{"content":"Done"}\n```', plain), { content: 'Done' });
});

test('parseReply keeps tool calls of the request and fills a missing id', () => {
  const reply = parseReply('{"content":null,"tool_calls":[{"type":"function","function":{"name":"click","arguments":"{\\"x\\":1}"}}]}', withTool);
  assert.equal(reply.content, null);
  assert.equal(reply.tool_calls?.[0]?.function.name, 'click');
  assert.equal(reply.tool_calls?.[0]?.function.arguments, '{"x":1}');
  assert.match(reply.tool_calls?.[0]?.id ?? '', /^call_[0-9a-f-]{36}$/);
});

test('parseReply reads an empty tool_calls next to content as no call', () => {
  assert.deepEqual(parseReply('{"content":"Done","tool_calls":[]}', withTool), { content: 'Done' });
  assert.deepEqual(parseReply('{"content":"{}","tool_calls":[]}', { ...plain, jsonFormat: true }), { content: '{}' });
  assert.throws(() => parseReply('{"content":"not json","tool_calls":[]}', { ...plain, jsonFormat: true }), /under a JSON response_format is not JSON/);
});

test('parseReply refuses replies outside the contract', () => {
  const call = (name: string, args: string) => `{"content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"${name}","arguments":${JSON.stringify(args)}}}]}`;
  assert.throws(() => parseReply('Sure, here it is', plain), /not JSON/);
  assert.throws(() => parseReply('{"content":"x","extra":1}', plain), /invalid: \(root\) unrecognized_keys/);
  assert.throws(() => parseReply('{"content":null}', plain), /neither content nor tool_calls/);
  assert.throws(() => parseReply('{"content":null,"tool_calls":[]}', withTool), /neither content nor tool_calls/);
  assert.throws(() => parseReply('{"content":"","tool_calls":[]}', withTool), /neither content nor tool_calls/);
  assert.throws(() => parseReply('{"tool_calls":[]}', withTool), /invalid: content invalid_type/);
  assert.throws(() => parseReply('{"content":null,"tool_calls":null}', withTool), /invalid: tool_calls invalid_type/);
  assert.throws(() => parseReply(call('type', '{}'), withTool), /calls type, not a tool of the request/);
  assert.throws(() => parseReply(call('click', '{}'), plain), /calls click, not a tool/);
  assert.throws(() => parseReply(call('click', '{x:1}'), withTool), /arguments of click is not JSON/);
  assert.throws(() => parseReply(call('click', '[1]'), withTool), /not a JSON object/);
  assert.throws(() => parseReply('{"content":"not json"}', { ...plain, jsonFormat: true }), /under a JSON response_format is not JSON/);
});

test('prepare saves data:image URLs as private files and keeps only the request fields', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'haiku-prepare-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const prepared = await prepare(
    {
      model: 'claude-haiku-5-5',
      api_key: 'secret',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image_url', image_url: { url: DATA_URL, detail: 'high' } }] }],
      tools: [{ type: 'function', function: { name: 'click', parameters: {} } }],
      response_format: { type: 'json_object' },
    },
    dir,
  );
  const path = join(dir, 'image-1.png');
  assert.deepEqual(Object.keys(prepared.body).filter((key) => prepared.body[key] !== undefined), ['messages', 'tools', 'response_format']);
  assert.deepEqual(prepared.body.messages, [{ role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image_file', path }] }]);
  assert.deepEqual(readFileSync(path), PNG);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual([...prepared.toolNames], ['click']);
  assert.equal(prepared.jsonFormat, true);
});

test('prepare refuses remote image URLs and requests without messages', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'haiku-prepare-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const image = (url: string) => ({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] });
  await assert.rejects(prepare(image('https://example.com/a.png'), dir), /must be a base64 data:image/);
  await assert.rejects(prepare(image('data:text/html;base64,PGI+'), dir), /must be a base64 data:image/);
  await assert.rejects(prepare({ messages: [] }, dir), /no messages/);
  await assert.rejects(prepare({ messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: {} }] }, dir), /request.tools is invalid/);
});

test('haiku runs claude directly in a private 0700 dir, passes request in a file, filters env, then removes it all', async (t) => {
  fakeEnv(t);
  let work = '';
  let lines = 0;
  const { exec, calls } = fakeClaude('{"content":"Done"}', {
    inspect: ({ command, cwd, env }) => {
      assert.equal(command, 'claude');
      work = cwd;
      assert.equal(statSync(work).mode & 0o777, 0o700);
      assert.deepEqual(Object.keys(env).filter((name) => /^(MIDSCENE|TARGET)_/.test(name)), []);
      const text = readFileSync(join(cwd, 'request.json'), 'utf8');
      assert.match(text, /^\{\n {2}"messages": \[\n/);
      lines = text.split('\n').length;
      const request = JSON.parse(text);
      assert.deepEqual(request.messages[0].content[0], { type: 'image_file', path: join(cwd, 'image-1.png') });
      assert.deepEqual(readFileSync(join(cwd, 'image-1.png')), PNG);
    },
  });
  const reply = await haiku({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: DATA_URL } }] }] }, signal(), exec);
  assert.deepEqual(reply, { content: 'Done' });
  assert.equal(calls.length, 1);
  const [run] = calls;
  assert.equal(run?.command, 'claude');
  assert.equal(run?.args[run.args.indexOf('--model') + 1], 'claude-haiku-5-5');
  assert.match(run?.args.at(-1) ?? '', new RegExp(`read all ${lines} lines of it, .* and all 1 image files it lists`));
  assert.ok(!run?.args.join(' ').includes('base64'));
  assert.equal(existsSync(work), false);
});

test('haiku preserves field names like projectKey and refuses an unexpectedly masked reply', async (t) => {
  fakeEnv(t);
  const tools = [{ type: 'function', function: { name: 'click' } }];
  const request = { messages: [{ role: 'user', content: 'projectKey, issueKey and api_key' }], tools };
  const args = JSON.stringify({ where: { projectKey: 'ALFA' } });
  const answer = (value: string) => JSON.stringify({ content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'click', arguments: value } }] });
  let file = '';
  const { exec } = fakeClaude(answer(args), {
    inspect: ({ cwd }) => {
      file = readFileSync(join(cwd, 'request.json'), 'utf8');
    },
  });
  assert.equal((await haiku(request, signal(), exec)).tool_calls?.[0]?.function.arguments, args);
  assert.equal(JSON.parse(file).messages[0].content, 'projectKey, issueKey and api_key');
  const masked = answer(JSON.stringify({ where: { projectKey: '[REDACTED]' } }));
  await assert.rejects(haiku(request, signal(), fakeClaude(masked).exec), /masked value/);
});

test('haiku fails closed on a run that did not finish on Haiku through claude', async (t) => {
  fakeEnv(t);
  const request = { messages: [{ role: 'user', content: 'x' }] };
  await assert.rejects(haiku(request, signal(), fakeClaude('{"content":"x"}', { isError: true, subtype: 'failed' }).exec), /ended failed without a reply/);
  await assert.rejects(haiku(request, signal(), fakeClaude('').exec), /ended done without a reply/);
  await assert.rejects(haiku(request, signal(), fakeClaude('{"content":"x"}', { initModel: 'claude-opus-5-5' }).exec), /model invalid_value/);
  await assert.rejects(haiku(request, signal(), fakeClaude('{"content":"x"}', { assistantModel: 'claude-opus-5-5' }).exec), /model invalid_value/);
  await assert.rejects(haiku(request, signal(), fakeClaude('{"content":"x"}', { resultSessionId: '11111111-89ab-4cde-8f01-23456789abcd' }).exec), /answered for/);
  const failing: Exec = async ({ command }) => {
    throw new Error(`${command} failed without a reply (5)`);
  };
  await assert.rejects(haiku(request, signal(), failing), /claude failed without a reply \(5\)/);
});

test('haiku appends run_id, model and runner of a real claude run to MIDSCENE_RUN_DIR/haiku.jsonl, nothing for an injected exec', async (t) => {
  fakeEnv(t);
  const dir = mkdtempSync(join(tmpdir(), 'haiku-run-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const stream = jsonl([
    { type: 'system', subtype: 'init', session_id: RUN_ID, model: 'claude-haiku-5-5' },
    { type: 'result', subtype: 'success', is_error: false, session_id: RUN_ID, result: '{"content":"Done"}' },
  ]);
  // PATH holds this script only: the default exec starts no real claude CLI.
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nprintf '%s' '${stream}'\n`, { mode: 0o700 });
  const saved = { PATH: process.env.PATH, MIDSCENE_RUN_DIR: process.env.MIDSCENE_RUN_DIR };
  Object.assign(process.env, { PATH: bin, MIDSCENE_RUN_DIR: dir });
  t.after(() => {
    restoreEnv(saved);
    rmSync(dir, { recursive: true, force: true });
  });
  const request = { messages: [{ role: 'user', content: 'x' }] };
  const log = join(dir, 'haiku.jsonl');
  await haiku(request, signal(), fakeClaude('{"content":"Done"}').exec);
  assert.equal(existsSync(log), false);
  assert.deepEqual(await haiku(request, signal()), { content: 'Done' });
  assert.equal(readFileSync(log, 'utf8'), `{"run_id":"${RUN_ID}","model":"claude-haiku-5-5","runner":"claude"}\n`);
  assert.equal(statSync(log).mode & 0o777, 0o600);
});

const page = { screenshot: async () => PNG } as unknown as Page;

test('checkScreen passes only on a consistent ok verdict', async (t) => {
  fakeEnv(t);
  let sent = '';
  const { exec } = fakeClaude('{"content":"{\\"ok\\":true,\\"reason\\":\\"The thread list shows.\\"}"}', {
    inspect: ({ cwd }) => {
      sent = readFileSync(join(cwd, 'request.json'), 'utf8');
    },
  });
  await checkScreen(page, 'threads', signal(), exec);
  const request = JSON.parse(sent);
  assert.equal(request.response_format.type, 'json_object');
  assert.match(request.messages[0].content, /Something went wrong/);
  assert.equal(request.messages[1].content[0].text, 'Screen: threads');
  assert.equal(request.messages[1].content[1].type, 'image_file');
});

test('checkScreen throws on a fatal verdict and on any verdict it cannot trust', async (t) => {
  fakeEnv(t);
  const verdict = (content: string) => fakeClaude(JSON.stringify({ content })).exec;
  await assert.rejects(checkScreen(page, 'threads', signal(), verdict('{"ok":false,"reason":"Something went wrong page."}')), /fatal error on screen: Something went wrong page/);
  await assert.rejects(checkScreen(page, 'threads', signal(), verdict('{"ok":"true","reason":"fine"}')), /no pass, the verdict is invalid: ok invalid_type/);
  await assert.rejects(checkScreen(page, 'threads', signal(), verdict('{"ok":true,"reason":""}')), /reason too_small/);
  await assert.rejects(checkScreen(page, 'threads', signal(), verdict('{"ok":true,"reason":"fine","fatal":true}')), /unrecognized_keys/);
  await assert.rejects(checkScreen(page, 'threads', signal(), verdict('ok')), /under a JSON response_format is not JSON/);
  const toolCall = fakeClaude('{"content":null,"tool_calls":[{"id":"c","type":"function","function":{"name":"pass","arguments":"{}"}}]}').exec;
  await assert.rejects(checkScreen(page, 'threads', signal(), toolCall), /calls pass, not a tool of the request/);
});

const LITE = 'sub/glm-5.3-flash';
const OPUS = 'claude-opus-5-5';
const OK = '{"ok":true,"reason":"The thread list shows."}';
const COMPLETION_ID = 'chatcmpl-0123abc';

// LiteLLM as checkScreen sees it: one completion of LITE with `content`; `final` replaces top-level fields, `status` is the HTTP status.
const fakeFetch = (content: string, final: Record<string, unknown> = {}, status = 200) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const message = { role: 'assistant', content, tool_calls: null };
    return new Response(JSON.stringify({ id: COMPLETION_ID, model: LITE, choices: [{ index: 0, message, finish_reason: 'stop' }], ...final }), { status });
  }) as typeof fetch;
  return { fetcher, calls };
};

test('checkScreen asks the selected Claude model, fable included, directly through claude and never LiteLLM', async (t) => {
  fakeEnv(t);
  process.env.MIDSCENE_MODEL_NAME = 'fable';
  const { exec, calls } = fakeClaude(JSON.stringify({ content: OK }), { model: 'fable', initModel: 'claude-fable-5-2' });
  const fetched = fakeFetch(OK);
  await checkScreen(page, 'threads', signal(), exec, fetched.fetcher);
  assert.equal(calls[0]?.command, 'claude');
  assert.equal(calls[0]?.args[calls[0].args.indexOf('--model') + 1], 'fable');
  assert.equal(fetched.calls.length, 0);
});

test('checkScreen asks a LiteLLM route with one POST to site.litellm/chat/completions, whatever the env names as host', async (t) => {
  fakeEnv(t);
  Object.assign(process.env, { MIDSCENE_MODEL_NAME: LITE, MIDSCENE_MODEL_BASE_URL: 'https://elsewhere.example.test/v1' });
  const { exec, calls } = fakeClaude('{}');
  const { fetcher, calls: fetched } = fakeFetch(OK);
  await checkScreen(page, 'threads', signal(), exec, fetcher);
  assert.equal(calls.length, 0);
  assert.equal(fetched.length, 1);
  const { url, init } = fetched[0] ?? { url: '', init: {} };
  assert.equal(url, `${site.litellm}/chat/completions`);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(init.headers, { authorization: 'Bearer secret-midscene', 'content-type': 'application/json' });
  const body = JSON.parse(String(init.body));
  assert.equal(body.model, LITE);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.match(body.messages[0].content, /Something went wrong/);
  assert.deepEqual(body.messages[1].content[1], { type: 'image_url', image_url: { url: DATA_URL } });
  // LiteLLM may drop the sub/ prefix of the route.
  await checkScreen(page, 'threads', signal(), exec, fakeFetch(OK, { model: 'glm-5.3-flash' }).fetcher);
});

test('checkScreen appends model, runner litellm and the completion id of a real fetch to haiku.jsonl, nothing for an injected one', async (t) => {
  fakeEnv(t);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const dir = mkdtempSync(join(tmpdir(), 'haiku-run-'));
  const saved = { MIDSCENE_RUN_DIR: process.env.MIDSCENE_RUN_DIR };
  const realFetch = globalThis.fetch;
  process.env.MIDSCENE_RUN_DIR = dir;
  t.after(() => {
    globalThis.fetch = realFetch;
    restoreEnv(saved);
    rmSync(dir, { recursive: true, force: true });
  });
  const log = join(dir, 'haiku.jsonl');
  await checkScreen(page, 'threads', signal(), undefined, fakeFetch(OK).fetcher);
  assert.equal(existsSync(log), false);
  // The global fetch is the stub: the default fetcher reaches no network.
  globalThis.fetch = fakeFetch(OK).fetcher;
  await checkScreen(page, 'threads', signal());
  assert.equal(readFileSync(log, 'utf8'), `{"model":"${LITE}","runner":"litellm","run_id":"${COMPLETION_ID}"}\n`);
  assert.equal(statSync(log).mode & 0o777, 0o600);
});

test('checkScreen fails closed on a LiteLLM answer it cannot trust, quoting neither the key nor the reply', async (t) => {
  fakeEnv(t);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const fails = async (fetcher: typeof fetch, pattern: RegExp) => {
    const error = await checkScreen(page, 'threads', signal(), undefined, fetcher).then(() => assert.fail('no pass expected'), (error: Error) => error);
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /secret-midscene|SECRET/);
  };
  await fails(fakeFetch('{"ok":false,"reason":"Spinner only."}').fetcher, /fatal error on screen: Spinner only/);
  await fails(fakeFetch('SECRET reply', {}, 500).fetcher, /LiteLLM answered HTTP 500/);
  await fails(fakeFetch(OK, { model: 'sub/gpt-5.6-luna' }).fetcher, /LiteLLM answered for another model/);
  await fails(fakeFetch(OK, { id: 'SECRET id' }).fetcher, /LiteLLM reply is invalid: id invalid_format/);
  await fails(fakeFetch(OK, { choices: [] }).fetcher, /choices too_small/);
  await fails(fakeFetch(OK, { choices: [{ message: { content: OK, tool_calls: [{ id: 'SECRET' }] } }] }).fetcher, /tool_calls too_big/);
  await fails(fakeFetch('SECRET prose').fetcher, /verdict is not JSON/);
  await fails(fakeFetch('{"ok":true,"reason":"fine","fatal":"SECRET"}').fetcher, /unrecognized_keys/);
  await fails((async () => new Response('SECRET <html>')) as typeof fetch, /the LiteLLM reply is not JSON/);
  await fails((async () => {
    throw new TypeError(`fetch failed for ${site.litellm} with secret-midscene`);
  }) as typeof fetch, /the LiteLLM request failed \(TypeError\)/);
  delete process.env.MIDSCENE_MODEL_API_KEY;
  const { fetcher, calls } = fakeFetch(OK);
  await fails(fetcher, /MIDSCENE_MODEL_API_KEY is not set/);
  assert.equal(calls.length, 0);
});

test('checkScreen refuses a model that is neither Claude nor LiteLLM before any screenshot, run or fetch', async (t) => {
  fakeEnv(t);
  let shots = 0;
  const counted = { screenshot: async () => (shots++, PNG) } as unknown as Page;
  const { exec, calls } = fakeClaude('{}');
  const fetched = fakeFetch(OK);
  for (const model of ['gpt-4', 'gpt-6-astra', '']) {
    process.env.MIDSCENE_MODEL_NAME = model;
    await assert.rejects(checkScreen(counted, 'threads', signal(), exec, fetched.fetcher), /is neither a Claude model nor a LiteLLM route/);
  }
  assert.deepEqual([shots, calls.length, fetched.calls.length], [0, 0, 0]);
});

// A deterministic plan as console/playwright-plan.ts gives it, and the steps readResult reads for its passed run.
const PLAN = {
  title: 'Sign in',
  steps: [
    { phase: 'beforeAll', node: 'app.browser', input: { action: 'route', path: '/sign-in' } },
    { phase: 'case', node: 'app.signIn', input: { attempt: 'valid', password: 'SECRET-password' } },
    { phase: 'case', node: 'app.browser', input: { action: 'text', text: 'SECRET text' } },
    { phase: 'case', node: 'javascript', input: { script: 'SECRET script' } },
  ],
};
type Observed = Parameters<typeof checkExecution>[1];
const OBSERVED: Observed = [
  { name: 'beforeAll app.browser', status: 'passed', durationMs: 410, startedAt: 1, endedAt: 411 } as Observed[number],
  { name: 'app.signIn', status: 'passed', durationMs: 1200 },
  { name: 'app.browser', status: 'passed', durationMs: 90 },
  { name: 'javascript', status: 'passed', durationMs: 0, error: 'SECRET error' } as Observed[number],
];
const EXECUTION_OK = '{"ok":true,"reason":"Four planned steps, four passed in order."}';
const swap = <T>(list: readonly T[], at: number, item: T) => list.map((entry, i) => (i === at ? item : entry));

test('checkExecution sends the plan nodes, actions, statuses and durations only, as text, and returns the model', async (t) => {
  fakeEnv(t);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const { fetcher, calls } = fakeFetch(EXECUTION_OK);
  assert.equal(await checkExecution(PLAN, OBSERVED, signal(), fetcher), LITE);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, `${site.litellm}/chat/completions`);
  const body = JSON.parse(String(calls[0]?.init.body));
  assert.equal(body.model, LITE);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.match(body.messages[0].content, /no AI model took part/);
  assert.match(body.messages[0].content, /observed name with the expectedName .* exactly/);
  assert.match(body.messages[0].content, /"case" step named by its node alone, without a phase prefix, is correct/);
  assert.match(body.messages[0].content, /0 ms is correct/);
  assert.equal(typeof body.messages[1].content, 'string');
  assert.deepEqual(JSON.parse(body.messages[1].content), {
    planned: [
      { phase: 'beforeAll', node: 'app.browser', expectedName: 'beforeAll app.browser', action: 'route' },
      { phase: 'case', node: 'app.signIn', expectedName: 'app.signIn' },
      { phase: 'case', node: 'app.browser', expectedName: 'app.browser', action: 'text' },
      { phase: 'case', node: 'javascript', expectedName: 'javascript' },
    ],
    observed: [
      { name: 'beforeAll app.browser', status: 'passed', durationMs: 410 },
      { name: 'app.signIn', status: 'passed', durationMs: 1200 },
      { name: 'app.browser', status: 'passed', durationMs: 90 },
      { name: 'javascript', status: 'passed', durationMs: 0 },
    ],
  });
  assert.doesNotMatch(String(calls[0]?.init.body), /SECRET|sign-in|image_url/);
});

test('checkExecution refuses missing, extra, renamed, unpassed or untimed steps and models other than Opus or LiteLLM before any fetch or run', async (t) => {
  fakeEnv(t);
  const { fetcher, calls } = fakeFetch(EXECUTION_OK);
  const run = fakeClaude(JSON.stringify({ content: EXECUTION_OK }), { model: OPUS });
  const refuses = async (plan: Parameters<typeof checkExecution>[0], observed: Observed, pattern: RegExp) =>
    assert.rejects(checkExecution(plan, observed, signal(), fetcher, run.exec), pattern);
  for (const model of ['claude-haiku-5-5', 'fable', 'claude-sonnet-5-5', 'gpt-6-astra', '']) {
    process.env.MIDSCENE_MODEL_NAME = model;
    await refuses(PLAN, OBSERVED, /is neither claude-opus-5-5 nor a LiteLLM route/);
  }
  // The step checks run on the Opus route too, before its CLI run.
  process.env.MIDSCENE_MODEL_NAME = OPUS;
  await refuses(PLAN, swap(OBSERVED, 1, { name: 'case app.signIn', status: 'passed', durationMs: 1 }), /step 2 is not the planned app.signIn/);
  assert.equal(run.calls.length, 0);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  await refuses(PLAN, OBSERVED.slice(1), /3 observed steps for 4 planned/);
  await refuses(PLAN, [...OBSERVED, OBSERVED[2]], /5 observed steps for 4 planned/);
  await refuses({ steps: [] }, [], /0 observed steps for 0 planned/);
  await refuses(PLAN, swap(OBSERVED, 0, { name: 'app.browser', status: 'passed', durationMs: 1 }), /step 1 is not the planned beforeAll app.browser/);
  await refuses(PLAN, swap(OBSERVED, 1, { name: 'app.signIn', status: 'skipped', durationMs: 1 }), /step 2 did not pass/);
  await refuses(PLAN, swap(OBSERVED, 2, { name: 'app.browser', status: 'passed' }), /step 3 has no duration/);
  await refuses(PLAN, swap(OBSERVED, 2, { name: 'app.browser', status: 'passed', durationMs: -5 }), /step 3 has no duration/);
  await refuses({ steps: swap(PLAN.steps, 3, { phase: 'case', node: 'SECRET node with spaces', input: { attempt: 'valid', password: 'SECRET-password' } }) }, OBSERVED, /step 4 has no plain phase and node/);
  assert.equal(calls.length, 0);
});

const withDb = (node: string, status = 'skipped') => ({
  plan: { steps: [...PLAN.steps, { phase: 'case', node, input: { cube: 'crm/organizations', match: { name: 'SECRET org' } } }] },
  observed: [...OBSERVED, { name: node, status, durationMs: 0 }],
});
const verifyDb = (t: TestContext, value: string | undefined) => {
  const saved = { MSQA_VERIFY_DB: process.env.MSQA_VERIFY_DB };
  t.after(() => restoreEnv(saved));
  if (value === undefined) delete process.env.MSQA_VERIFY_DB;
  else process.env.MSQA_VERIFY_DB = value;
};

test('checkExecution with MSQA_VERIFY_DB=false accepts a skipped app.db* step of 0 ms and tells the model why', async (t) => {
  fakeEnv(t);
  verifyDb(t, 'false');
  process.env.MIDSCENE_MODEL_NAME = LITE;
  for (const node of ['app.dbRowExists', 'app.dbRowAbsent', 'app.dbFieldEmpty']) {
    const { fetcher, calls } = fakeFetch(EXECUTION_OK);
    const { plan, observed } = withDb(node);
    assert.equal(await checkExecution(plan, observed, signal(), fetcher), LITE);
    const body = JSON.parse(String(calls[0]?.init.body));
    assert.deepEqual(JSON.parse(body.messages[1].content).observed.at(-1), { name: node, status: 'skipped', durationMs: 0 });
    assert.match(body.messages[0].content, /MSQA_VERIFY_DB=false/);
    assert.match(body.messages[0].content, /skipped on purpose/);
    assert.match(body.messages[0].content, /0 ms/);
    assert.doesNotMatch(String(calls[0]?.init.body), /SECRET/);
  }
});

test('checkExecution refuses a skipped step with the database checks on or on a node other than app.db*, before any fetch', async (t) => {
  fakeEnv(t);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const { fetcher, calls } = fakeFetch(EXECUTION_OK);
  for (const value of [undefined, 'true', '0', 'FALSE']) {
    verifyDb(t, value);
    const { plan, observed } = withDb('app.dbRowExists');
    await assert.rejects(checkExecution(plan, observed, signal(), fetcher), /step 5 did not pass/);
  }
  verifyDb(t, 'false');
  await assert.rejects(checkExecution(PLAN, swap(OBSERVED, 2, { name: 'app.browser', status: 'skipped', durationMs: 0 }), signal(), fetcher), /step 3 did not pass/);
  const failed = withDb('app.dbRowExists', 'failed');
  await assert.rejects(checkExecution(failed.plan, failed.observed, signal(), fetcher), /step 5 did not pass/);
  assert.equal(calls.length, 0);
});

test('checkExecution fails closed on a refusal, a loose verdict or another model, quoting neither the key nor the reply', async (t) => {
  fakeEnv(t);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const fails = async (fetcher: typeof fetch, pattern: RegExp) => {
    const error = await checkExecution(PLAN, OBSERVED, signal(), fetcher).then(() => assert.fail('no pass expected'), (error: Error) => error);
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /secret-midscene|SECRET/);
  };
  await fails(fakeFetch('{"ok":false,"reason":"Step 4 took no time."}').fetcher, /the model refused the run: Step 4 took no time/);
  await fails(fakeFetch(EXECUTION_OK, { model: 'sub/gpt-5.6-luna' }).fetcher, /LiteLLM answered for another model/);
  await fails(fakeFetch('{"ok":true}').fetcher, /no pass, the verdict is invalid: reason invalid_type/);
  await fails(fakeFetch('{"ok":true,"reason":"fine","extra":"SECRET"}').fetcher, /unrecognized_keys/);
  await fails(fakeFetch('SECRET prose').fetcher, /verdict is not JSON/);
  await fails(fakeFetch('SECRET', {}, 500).fetcher, /LiteLLM answered HTTP 500/);
});

test('checkExecution appends model, runner litellm and the completion id of a real fetch to haiku.jsonl', async (t) => {
  fakeEnv(t);
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const dir = mkdtempSync(join(tmpdir(), 'haiku-run-'));
  const saved = { MIDSCENE_RUN_DIR: process.env.MIDSCENE_RUN_DIR };
  const realFetch = globalThis.fetch;
  process.env.MIDSCENE_RUN_DIR = dir;
  t.after(() => {
    globalThis.fetch = realFetch;
    restoreEnv(saved);
    rmSync(dir, { recursive: true, force: true });
  });
  globalThis.fetch = fakeFetch(EXECUTION_OK).fetcher;
  await checkExecution(PLAN, OBSERVED, signal());
  assert.equal(readFileSync(join(dir, 'haiku.jsonl'), 'utf8'), `{"model":"${LITE}","runner":"litellm","run_id":"${COMPLETION_ID}"}\n`);
});

test('checkExecution asks claude-opus-5-5 directly through claude with the same text request, never LiteLLM, and returns the model', async (t) => {
  fakeEnv(t);
  process.env.MIDSCENE_MODEL_NAME = OPUS;
  let sent = '';
  const { exec, calls } = fakeClaude(JSON.stringify({ content: EXECUTION_OK }), {
    model: OPUS,
    inspect: ({ cwd }) => {
      sent = readFileSync(join(cwd, 'request.json'), 'utf8');
    },
  });
  const fetched = fakeFetch(EXECUTION_OK);
  assert.equal(await checkExecution(PLAN, OBSERVED, signal(), fetched.fetcher, exec), OPUS);
  assert.equal(fetched.calls.length, 0);
  assert.equal(calls[0]?.command, 'claude');
  assert.equal(calls[0]?.args[calls[0].args.indexOf('--model') + 1], OPUS);
  const request = JSON.parse(sent);
  assert.deepEqual(request.response_format, { type: 'json_object' });
  assert.match(request.messages[0].content, /expectedName/);
  assert.deepEqual(JSON.parse(request.messages[1].content).planned[1], { phase: 'case', node: 'app.signIn', expectedName: 'app.signIn' });
  assert.doesNotMatch(sent, /SECRET|sign-in|image_file/);
});

test('checkExecution fails closed on an Opus run of another model, a refusal or a verdict it cannot trust', async (t) => {
  fakeEnv(t);
  process.env.MIDSCENE_MODEL_NAME = OPUS;
  const fetched = fakeFetch(EXECUTION_OK);
  const fails = async (exec: Exec, pattern: RegExp) => {
    const error = await checkExecution(PLAN, OBSERVED, signal(), fetched.fetcher, exec).then(() => assert.fail('no pass expected'), (error: Error) => error);
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /secret-midscene|SECRET/);
  };
  const verdict = (content: string | null) => fakeClaude(JSON.stringify({ content }), { model: OPUS }).exec;
  await fails(fakeClaude(JSON.stringify({ content: EXECUTION_OK }), { model: OPUS, initModel: 'claude-haiku-5-5' }).exec, /model invalid_value/);
  await fails(fakeClaude(JSON.stringify({ content: EXECUTION_OK }), { model: OPUS, assistantModel: 'claude-fable-5-2' }).exec, /model invalid_value/);
  await fails(fakeClaude(JSON.stringify({ content: EXECUTION_OK }), { model: OPUS, isError: true, subtype: 'failed' }).exec, /ended failed without a reply/);
  await fails(verdict('{"ok":false,"reason":"Step 4 took no time."}'), /the model refused the run: Step 4 took no time/);
  await fails(verdict('{"ok":true}'), /no pass, the verdict is invalid: reason invalid_type/);
  await fails(verdict('{"ok":true,"reason":"fine","extra":"SECRET"}'), /unrecognized_keys/);
  await fails(verdict('SECRET prose'), /under a JSON response_format is not JSON/);
  await fails(verdict(null), /neither content nor tool_calls/);
  const toolCall = '{"content":null,"tool_calls":[{"id":"c","type":"function","function":{"name":"pass","arguments":"{\\"SECRET\\":1}"}}]}';
  await fails(fakeClaude(toolCall, { model: OPUS }).exec, /calls pass, not a tool of the request/);
  assert.equal(fetched.calls.length, 0);
});

test('checkExecution appends run_id, model and runner claude of a real Opus claude run to haiku.jsonl, nothing for an injected exec', async (t) => {
  fakeEnv(t);
  process.env.MIDSCENE_MODEL_NAME = OPUS;
  const dir = mkdtempSync(join(tmpdir(), 'haiku-run-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const stream = jsonl([
    { type: 'system', subtype: 'init', session_id: RUN_ID, model: OPUS },
    { type: 'result', subtype: 'success', is_error: false, session_id: RUN_ID, result: JSON.stringify({ content: EXECUTION_OK }) },
  ]);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nprintf '%s' '${stream}'\n`, { mode: 0o700 });
  const saved = { PATH: process.env.PATH, MIDSCENE_RUN_DIR: process.env.MIDSCENE_RUN_DIR };
  Object.assign(process.env, { PATH: bin, MIDSCENE_RUN_DIR: dir });
  t.after(() => {
    restoreEnv(saved);
    rmSync(dir, { recursive: true, force: true });
  });
  const log = join(dir, 'haiku.jsonl');
  await checkExecution(PLAN, OBSERVED, signal(), fakeFetch(EXECUTION_OK).fetcher, fakeClaude(JSON.stringify({ content: EXECUTION_OK }), { model: OPUS }).exec);
  assert.equal(existsSync(log), false);
  assert.equal(await checkExecution(PLAN, OBSERVED, signal()), OPUS);
  assert.equal(readFileSync(log, 'utf8'), `{"run_id":"${RUN_ID}","model":"${OPUS}","runner":"claude"}\n`);
  assert.equal(statSync(log).mode & 0o777, 0o600);
});

test('opusCompletion answers any chat completion on claude-opus-5-5, tool calls of the request included', async (t) => {
  fakeEnv(t);
  // The env names another model: opusCompletion asks Opus whatever MIDSCENE_MODEL_NAME says.
  process.env.MIDSCENE_MODEL_NAME = LITE;
  const reply = '{"content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"click","arguments":"{\\"x\\":1}"}}]}';
  const { exec, calls } = fakeClaude(reply, { model: OPUS });
  const request = { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: DATA_URL } }] }], tools: [{ type: 'function', function: { name: 'click' } }] };
  assert.deepEqual(await opusCompletion(request, signal(), exec), {
    content: null,
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'click', arguments: '{"x":1}' } }],
  });
  assert.equal(calls[0]?.command, 'claude');
  assert.equal(calls[0]?.args[calls[0].args.indexOf('--model') + 1], OPUS);
  await assert.rejects(opusCompletion(request, signal(), fakeClaude(reply, { model: 'claude-haiku-5-5' }).exec), /model invalid_value/);
  await assert.rejects(opusCompletion({ messages: [] }, signal(), exec), /no messages/);
});

const JPEG_URL = `data:image/jpeg;base64,${Buffer.from('fake jpeg bytes').toString('base64')}`;
const REVIEW = '{"content":"{\\"verdict\\":\\"ok\\"}"}';

test('reviewModel asks fable and claude-opus-5-5 directly through claude with prompt and images in request.json', async (t) => {
  fakeEnv(t);
  for (const [model, initModel] of [['fable', 'claude-fable-5-2'], ['claude-opus-5-5', 'claude-opus-5-5']] as const) {
    let work = '';
    const { exec, calls } = fakeClaude(REVIEW, {
      model,
      initModel,
      inspect: ({ command, cwd }) => {
        assert.equal(command, 'claude');
        work = cwd;
        const request = JSON.parse(readFileSync(join(cwd, 'request.json'), 'utf8'));
        assert.deepEqual(request.messages, [{ role: 'user', content: [{ type: 'text', text: 'Review this screen' }, { type: 'image_file', path: join(cwd, 'image-1.jpg') }] }]);
        assert.deepEqual(request.response_format, { type: 'json_object' });
      },
    });
    assert.deepEqual(await reviewModel(model, 'Review this screen', [JPEG_URL], signal(), exec), { text: '{"verdict":"ok"}', traceId: RUN_ID });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.args[calls[0].args.indexOf('--model') + 1], model);
    assert.equal(existsSync(work), false);
  }
});

test('reviewModel writes no haiku.jsonl, even from a real claude run with MIDSCENE_RUN_DIR set', async (t) => {
  fakeEnv(t);
  const dir = mkdtempSync(join(tmpdir(), 'haiku-run-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const stream = jsonl([
    { type: 'system', subtype: 'init', session_id: RUN_ID, model: 'claude-fable-5-2' },
    { type: 'result', subtype: 'success', is_error: false, session_id: RUN_ID, result: REVIEW },
  ]);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nprintf '%s' '${stream}'\n`, { mode: 0o700 });
  const saved = { PATH: process.env.PATH, MIDSCENE_RUN_DIR: process.env.MIDSCENE_RUN_DIR };
  Object.assign(process.env, { PATH: bin, MIDSCENE_RUN_DIR: dir });
  t.after(() => {
    restoreEnv(saved);
    rmSync(dir, { recursive: true, force: true });
  });
  assert.deepEqual(await reviewModel('fable', 'Review', [], signal()), { text: '{"verdict":"ok"}', traceId: RUN_ID });
  assert.equal(existsSync(join(dir, 'haiku.jsonl')), false);
});

test('reviewModel asks gpt-6-astra directly through codex exec with prompt on stdin, text only', async (t) => {
  fakeEnv(t);
  let work = '';
  const { exec, calls } = fakeCodex('The flow looks right.', {
    inspect: ({ command, args, cwd, env, stdin }) => {
      assert.equal(command, 'codex');
      work = cwd;
      assert.equal(statSync(cwd).mode & 0o777, 0o700);
      assert.deepEqual(Object.keys(env).filter((name) => /^(MIDSCENE|TARGET)_/.test(name)), []);
      assert.equal(stdin, 'Review this flow');
      assert.ok(!args.join(' ').includes('Review this flow'), 'prompt must not appear in argv');
    },
  });
  assert.deepEqual(await reviewModel('gpt-6-astra', 'Review this flow', [], signal(), exec), { text: 'The flow looks right.', traceId: RUN_ID });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.args[calls[0].args.indexOf('-m') + 1], 'gpt-6-astra');
  assert.equal(existsSync(work), false);
});

test('reviewModel refuses images for gpt-6-astra and unknown models before any CLI call', async (t) => {
  fakeEnv(t);
  const { exec, calls } = fakeCodex('ok');
  await assert.rejects(reviewModel('gpt-6-astra', 'Review', [JPEG_URL], signal(), exec), /reviewModel gpt-6-astra/);
  await assert.rejects(reviewModel('gpt-4', 'Review', [], signal(), exec), /reviewModel gpt-4: unknown model/);
  // A LiteLLM route reviews nothing: no bridge, no fallback.
  await assert.rejects(reviewModel(LITE, 'Review', [], signal(), exec), /unknown model/);
  assert.equal(calls.length, 0);
});

const SONNET = 'claude-sonnet-5-5';
const CODEX = 'gpt-5.6-sol';

test('reviewModel routes extra configured reviewers: Sonnet through claude, Codex models through codex exec', async (t) => {
  fakeEnv(t);
  const sonnet = fakeClaude(REVIEW, { model: SONNET });
  assert.deepEqual(await reviewModel(SONNET, 'Review', [JPEG_URL], signal(), sonnet.exec), { text: '{"verdict":"ok"}', traceId: RUN_ID });
  assert.equal(sonnet.calls[0]?.command, 'claude');
  assert.equal(sonnet.calls[0]?.args[sonnet.calls[0].args.indexOf('--model') + 1], SONNET);
  const codex = fakeCodex('The flow looks right.');
  assert.deepEqual(await reviewModel(CODEX, 'Review', [], signal(), codex.exec), { text: 'The flow looks right.', traceId: RUN_ID });
  assert.equal(codex.calls[0]?.command, 'codex');
  assert.equal(codex.calls[0]?.args[codex.calls[0].args.indexOf('-m') + 1], CODEX);
  await assert.rejects(reviewModel(CODEX, 'Review', [JPEG_URL], signal(), codex.exec), /reads text only/);
  await assert.rejects(reviewModel(CODEX, 'Review', [], signal(), fakeCodex('ok', { threadId: 'not-a-uuid' }).exec), /run_id invalid_format/);
  await assert.rejects(reviewModel(CODEX, 'Review', [], signal(), fakeCodex('ok', { toolItem: 'command_execution' }).exec), /ended tool_violation without a reply/);
});

test('reviewModel fails closed on a mismatched model or missing reply', async (t) => {
  fakeEnv(t);
  await assert.rejects(reviewModel('fable', 'Review', [], signal(), fakeClaude(REVIEW, { model: 'fable', initModel: 'claude-opus-5-5' }).exec), /model invalid_value/);
  await assert.rejects(reviewModel('claude-opus-5-5', 'Review', [], signal(), fakeClaude(REVIEW, { model: 'claude-opus-5-5', assistantModel: 'claude-fable-5-2' }).exec), /model invalid_value/);
  await assert.rejects(reviewModel('gpt-6-astra', 'Review', [], signal(), fakeCodex('').exec), /reviewModel gpt-6-astra run .* ended done without a reply/);
});

test('reviewModel errors quote neither the prompt nor the reply', async (t) => {
  fakeEnv(t);
  const secret = (error: Error) => !/SECRET/.test(error.message);
  await assert.rejects(reviewModel('fable', 'SECRET prompt', [], signal(), fakeClaude('{"content":"SECRET reply"}', { model: 'fable', initModel: 'claude-fable-5-2' }).exec), secret);
  await assert.rejects(reviewModel('fable', 'SECRET prompt', [], signal(), fakeClaude('SECRET reply', { model: 'fable', initModel: 'claude-fable-5-2' }).exec), secret);
  await assert.rejects(reviewModel('gpt-6-astra', 'SECRET prompt', [], signal(), fakeCodex('SECRET reply', { failed: true }).exec), secret);
  const toolCall = '{"content":null,"tool_calls":[{"id":"c","type":"function","function":{"name":"pass","arguments":"{\\"SECRET\\":1}"}}]}';
  await assert.rejects(reviewModel('fable', 'SECRET prompt', [], signal(), fakeClaude(toolCall, { model: 'fable', initModel: 'claude-fable-5-2' }).exec), /calls pass, not a tool of the request/);
});
