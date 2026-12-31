// model-runner.ts offline: CLI argument builders, Claude/Codex JSONL stream parsers, model matcher,
// Effect CliProcess spawning (against local temp scripts only), timeout/cleanup, and zero secret leakage.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import {
  claudeArgs, cliProcessLayer, CliProcessLive, codexArgs, defaultExec, matchesClaudeModel,
  parseClaudeOutput, parseCodexOutput, runClaudeTurn, runCodexOpinion, runEffect, verifyRun, withPrivateDir,
} from './model-runner.ts';

const RUN_ID = '01234567-89ab-4cde-8f01-23456789abcd';
const OTHER_ID = '11111111-89ab-4cde-8f01-23456789abcd';

const claudeStream = (lines: Record<string, unknown>[]) => `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;

test('matchesClaudeModel accepts exact ids, dated snapshots and short aliases, rejecting other models and synthetic', () => {
  assert.equal(matchesClaudeModel('claude-haiku-5-5', 'claude-haiku-5-5'), true);
  assert.equal(matchesClaudeModel('claude-opus-5-5-20261201', 'claude-opus-5-5'), true);
  assert.equal(matchesClaudeModel('claude-fable-5-2', 'fable'), true);
  assert.equal(matchesClaudeModel('claude-fable', 'fable'), true);
  assert.equal(matchesClaudeModel('claude-haiku-5-5', 'claude-opus-5-5'), false);
  assert.equal(matchesClaudeModel('claude-opus-5-5', 'fable'), false);
  assert.equal(matchesClaudeModel('claude-fable-5-2', 'claude-opus-5-5'), false);
  assert.equal(matchesClaudeModel('<synthetic>', 'claude-haiku-5-5'), false);
  assert.equal(matchesClaudeModel('', 'claude-haiku-5-5'), false);
});

test('claudeArgs builds a restricted, safe-mode, Read-only command with no MCP servers or slash commands', () => {
  const args = claudeArgs('claude-haiku-5-5', 'Read request.json');
  assert.equal(args[0], '-p');
  assert.ok(args.includes('--safe-mode'));
  assert.ok(args.includes('--restricted'));
  assert.ok(args.includes('--no-session-persistence'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('--disable-slash-commands'));
  assert.equal(args[args.indexOf('--model') + 1], 'claude-haiku-5-5');
  assert.equal(args[args.indexOf('--tools') + 1], 'Read');
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'Read');
  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
  assert.deepEqual(args.slice(-2), ['--', 'Read request.json']);
});

test('codexArgs builds an ephemeral read-only command reading the prompt from stdin', () => {
  const args = codexArgs('gpt-6-astra', '/tmp/work');
  assert.equal(args[0], 'exec');
  assert.ok(args.includes('--json'));
  assert.ok(args.includes('--ephemeral'));
  assert.ok(args.includes('--ignore-user-config'));
  assert.ok(args.includes('--skip-git-repo-check'));
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6-astra');
  assert.equal(args[args.indexOf('-s') + 1], 'read-only');
  assert.equal(args[args.indexOf('-C') + 1], '/tmp/work');
  assert.equal(args.at(-1), '-');
});

test('parseClaudeOutput and verifyRun accept valid init+result streams including alias resolution, and reject mismatches or errors', async () => {
  const ok = claudeStream([
    { type: 'system', subtype: 'init', session_id: RUN_ID, model: 'claude-fable-5-2' },
    { type: 'assistant', session_id: RUN_ID, message: { model: 'claude-fable-5-2' } },
    { type: 'result', subtype: 'success', is_error: false, session_id: RUN_ID, result: '{"content":"ok"}' },
  ]);
  const verified = await runEffect(verifyRun('claude', 'fable', parseClaudeOutput(ok, 'fable'), 'reviewModel fable'));
  assert.deepEqual(verified, { runId: RUN_ID, text: '{"content":"ok"}' });

  const wrongInitModel = claudeStream([
    { type: 'system', subtype: 'init', session_id: RUN_ID, model: 'claude-haiku-5-5' },
    { type: 'result', subtype: 'success', is_error: false, session_id: RUN_ID, result: 'ok' },
  ]);
  await assert.rejects(runEffect(verifyRun('claude', 'claude-opus-5-5', parseClaudeOutput(wrongInitModel, 'claude-opus-5-5'), 'haiku')), /model invalid_value/);

  const wrongAssistantModel = claudeStream([
    { type: 'system', subtype: 'init', session_id: RUN_ID, model: 'claude-opus-5-5' },
    { type: 'assistant', session_id: RUN_ID, message: { model: 'claude-haiku-5-5' } },
    { type: 'result', subtype: 'success', is_error: false, session_id: RUN_ID, result: 'ok' },
  ]);
  await assert.rejects(runEffect(verifyRun('claude', 'claude-opus-5-5', parseClaudeOutput(wrongAssistantModel, 'claude-opus-5-5'), 'haiku')), /model invalid_value/);

  const otherSession = claudeStream([
    { type: 'system', subtype: 'init', session_id: RUN_ID, model: 'claude-haiku-5-5' },
    { type: 'result', subtype: 'success', is_error: false, session_id: OTHER_ID, result: 'ok' },
  ]);
  await assert.rejects(runEffect(verifyRun('claude', 'claude-haiku-5-5', parseClaudeOutput(otherSession, 'claude-haiku-5-5'), 'haiku')), /answered for/);

  const rateLimited = claudeStream([
    { type: 'system', subtype: 'init', session_id: RUN_ID, model: 'claude-haiku-5-5' },
    { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } },
    { type: 'result', subtype: 'success', is_error: false, session_id: RUN_ID, result: 'ok' },
  ]);
  await assert.rejects(runEffect(verifyRun('claude', 'claude-haiku-5-5', parseClaudeOutput(rateLimited, 'claude-haiku-5-5'), 'haiku')), /ended failed without a reply/);

  const synthetic = claudeStream([
    { type: 'system', subtype: 'init', session_id: RUN_ID, model: 'claude-haiku-5-5' },
    { type: 'assistant', session_id: RUN_ID, message: { model: '<synthetic>' } },
    { type: 'result', subtype: 'success', is_error: false, session_id: RUN_ID, result: 'Rate limit' },
  ]);
  await assert.rejects(runEffect(verifyRun('claude', 'claude-haiku-5-5', parseClaudeOutput(synthetic, 'claude-haiku-5-5'), 'haiku')), /ended failed without a reply/);

  await assert.rejects(runEffect(verifyRun('claude', 'claude-haiku-5-5', parseClaudeOutput('not json', 'claude-haiku-5-5'), 'haiku')), /not JSON without a reply/);
});

test('parseCodexOutput and verifyRun accept text-only opinion streams and refuse tool violations or failed turns', async () => {
  const ok = claudeStream([
    { type: 'thread.started', thread_id: RUN_ID },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Looks good.' } },
    { type: 'turn.completed' },
  ]);
  const verified = await runEffect(verifyRun('codex', 'gpt-6-astra', parseCodexOutput(ok, 'gpt-6-astra'), 'reviewModel gpt-6-astra'));
  assert.deepEqual(verified, { runId: RUN_ID, text: 'Looks good.' });

  const toolUse = claudeStream([
    { type: 'thread.started', thread_id: RUN_ID },
    { type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'ls' } },
    { type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'Looks good.' } },
    { type: 'turn.completed' },
  ]);
  await assert.rejects(
    runEffect(verifyRun('codex', 'gpt-6-astra', parseCodexOutput(toolUse, 'gpt-6-astra'), 'reviewModel gpt-6-astra')),
    /ended tool_violation without a reply/,
  );

  const failedTurn = claudeStream([
    { type: 'thread.started', thread_id: RUN_ID },
    { type: 'turn.failed', error: { message: 'SECRET error' } },
  ]);
  const err = await runEffect(verifyRun('codex', 'gpt-6-astra', parseCodexOutput(failedTurn, 'gpt-6-astra'), 'reviewModel gpt-6-astra'))
    .then(() => assert.fail('expected failure'), (e: Error) => e);
  assert.match(err.message, /ended failed without a reply/);
  assert.doesNotMatch(err.message, /SECRET/);
});

test('CliProcessLive spawns local scripts without a shell, passes stdin, discards stderr, and withPrivateDir cleans up', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'runner-bin-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const stdinCapture = join(root, 'captured-stdin.txt');
  writeFileSync(
    join(bin, 'codex'),
    `#!/bin/sh\ncat > "${stdinCapture}"\necho "SECRET stderr" >&2\nprintf '%s\\n' '${JSON.stringify({ type: 'thread.started', thread_id: RUN_ID })}'\nprintf '%s\\n' '${JSON.stringify({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'All good.' } })}'\nprintf '%s\\n' '${JSON.stringify({ type: 'turn.completed' })}'\n`,
    { mode: 0o700 },
  );
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "SECRET stderr" >&2\nexit 7\n', { mode: 0o700 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  t.after(() => {
    process.env.PATH = savedPath;
    rmSync(root, { recursive: true, force: true });
  });

  let createdDir = '';
  const result = await runEffect(
    withPrivateDir('reviewModel gpt-6-astra', new AbortController().signal, (dir, limit) => {
      createdDir = dir;
      return runCodexOpinion({ model: 'gpt-6-astra', prompt: 'SECRET prompt text', cwd: dir, name: 'reviewModel gpt-6-astra', signal: limit });
    }).pipe(Effect.provide(CliProcessLive)),
  );
  assert.deepEqual(result, { runId: RUN_ID, text: 'All good.' });
  assert.equal(readFileSync(stdinCapture, 'utf8'), 'SECRET prompt text');
  assert.equal(existsSync(createdDir), false);

  const err = await runEffect(
    withPrivateDir('haiku', new AbortController().signal, (dir, limit) =>
      runClaudeTurn({ model: 'claude-haiku-5-5', task: 'Read request.json', cwd: dir, name: 'haiku', signal: limit }),
    ).pipe(Effect.provide(CliProcessLive)),
  ).then(() => assert.fail('expected failure'), (e: Error) => e);
  assert.match(err.message, /claude failed without a reply \(7\)/);
  assert.doesNotMatch(err.message, /SECRET/);
});

test('cliProcessLayer injects custom Exec for deterministic offline testing', async () => {
  const seen: string[] = [];
  const layer = cliProcessLayer(async (request) => {
    seen.push(request.command);
    return claudeStream([
      { type: 'system', subtype: 'init', session_id: RUN_ID, model: 'claude-haiku-5-5' },
      { type: 'result', subtype: 'success', is_error: false, session_id: RUN_ID, result: '{"content":"Hi"}' },
    ]);
  });
  const reply = await runEffect(
    runClaudeTurn({ model: 'claude-haiku-5-5', task: 'Read', cwd: tmpdir(), name: 'haiku', signal: new AbortController().signal })
      .pipe(Effect.provide(layer)),
  );
  assert.deepEqual(reply, { runId: RUN_ID, text: '{"content":"Hi"}' });
  assert.deepEqual(seen, ['claude']);
  assert.equal(typeof defaultExec, 'function');
});
