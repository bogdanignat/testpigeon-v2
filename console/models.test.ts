import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  discoverModels, eligibleModels, executionModel, hasImages, isFlowModel, isLiteModel, isReviewModel, modelLabel,
  readRoutes, REVIEW_MODELS, reviewerRunner,
} from './models.ts';

const NATIVE = 'cases/05-thread-create.yaml';
const E2E = 'cases/e2e/login.yaml';
const EVAL = 'cases/eval/catalogue.yaml';
const OFFERED = ['sub/glm-5.3-flash', 'sub/gpt-5.6-luna', 'fable', 'claude-haiku-5-5'];

test('offline reviewers are the Claude and Codex fixtures, each with its CLI runner', () => {
  for (const id of ['fable', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) assert.equal(reviewerRunner(id), 'claude', id);
  for (const id of ['gpt-6-astra', 'gpt-5.6-sol']) assert.equal(reviewerRunner(id), 'codex', id);
  assert.ok(REVIEW_MODELS.every(isReviewModel));
  for (const bad of ['sub/glm-5.3-flash', 'model-1', 'fable ', 42, null]) assert.equal(isReviewModel(bad), false, String(bad));
  assert.equal(reviewerRunner('sub/glm-5.3-flash'), undefined);
  assert.equal(hasImages('fable'), true);
  assert.equal(hasImages('gpt-6-astra'), false);
});

test('labels read like product names', () => {
  assert.equal(modelLabel('claude-opus-5-5'), 'Claude Opus 5.5');
  assert.equal(modelLabel('gpt-6-astra'), 'GPT-6 Astra');
  assert.equal(modelLabel('sub/gpt-5.6-luna'), 'GPT-5.6 Luna');
  assert.equal(modelLabel('sub/glm-5.3-flash'), 'GLM 5.3 Flash');
  assert.equal(modelLabel('fable'), 'Fable');
});

test('LiteLLM support is GLM 5.3 Flash and the GPT-5.x and GPT-6 families only', () => {
  for (const id of ['sub/glm-5.3-flash', 'sub/gpt-5.6-luna', 'sub/gpt-6-nova', 'sub/gpt-6']) assert.ok(isLiteModel(id), id);
  for (const id of ['sub/gpt-4o', 'sub/gpt-60', 'sub/glm-5.3-flash:low', 'sub/mimo-v2.6-pro', 'gpt-6-astra', 'sub/gpt-5.6 luna']) {
    assert.equal(isLiteModel(id), false, id);
  }
  assert.ok(isFlowModel('fable') && isFlowModel('sub/gpt-5.6-luna'));
  for (const bad of ['gpt-6-astra', 'model-1', 42]) assert.equal(isFlowModel(bad), false, String(bad));
});

test('GPT-5.4 and GPT-5.4 mini are not offered: the gateway lists them but answers 400', () => {
  for (const id of ['sub/gpt-5.4', 'sub/gpt-5.4-mini']) {
    assert.equal(isLiteModel(id), false, id);
    assert.equal(isFlowModel(id), false, id);
  }
  assert.deepEqual(eligibleModels(E2E, ['sub/gpt-5.4', 'sub/gpt-5.4-mini', 'sub/gpt-5.6-luna']), ['sub/gpt-5.6-luna']);
});

test('discoverModels offline returns fixtures without the network: LiteLLM, then configured Claude', async (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('offline discovery must not fetch'));
  const models = await discoverModels();
  assert.ok(models.includes('sub/gpt-5.6-luna') && models.includes('fable') && models.includes('claude-haiku-5-5'));
  assert.ok(models.every((id) => isLiteModel(id) || reviewerRunner(id) === 'claude'), 'no Codex model runs a browser case');
});

test('eval takes Haiku, e2e Claude or LiteLLM, other cases anything but Claude/Codex CLI models', () => {
  assert.deepEqual(eligibleModels(EVAL, OFFERED), ['claude-haiku-5-5']);
  assert.deepEqual(eligibleModels(E2E, [...OFFERED, 'gpt-6-astra', 'model-1']), OFFERED);
  assert.deepEqual(eligibleModels(NATIVE, [...OFFERED, 'model-1']), ['sub/glm-5.3-flash', 'sub/gpt-5.6-luna', 'model-1']);
});

test('offered Opus 5.5 on the Claude runner runs native cases and the settings default, no other Claude does', () => {
  const offered = [...OFFERED, 'claude-opus-5-5'];
  for (const path of [NATIVE, 'cases/', 'cases/browser.yml']) {
    assert.deepEqual(eligibleModels(path, offered), ['sub/glm-5.3-flash', 'sub/gpt-5.6-luna', 'claude-opus-5-5'], path);
  }
  for (const path of ['cases/x/a.yaml', 'cases/a.json', 'e2e/a.yaml', 'cases']) assert.ok(!eligibleModels(path, offered).includes('claude-opus-5-5'), path);
  assert.deepEqual(eligibleModels(EVAL, offered), ['claude-haiku-5-5']);
  assert.deepEqual(eligibleModels(E2E, offered), offered);
  assert.deepEqual(eligibleModels(NATIVE, OFFERED), ['sub/glm-5.3-flash', 'sub/gpt-5.6-luna'], 'not offered, not eligible');
});

test('executionModel takes Opus 5.5 on a native case only when chosen; the implicit default stays Luna', () => {
  const offered = [...OFFERED, 'claude-opus-5-5'];
  assert.equal(executionModel(NATIVE, offered), 'sub/gpt-5.6-luna');
  assert.equal(executionModel(NATIVE, ['claude-opus-5-5']), '', 'never Claude without a choice');
  assert.equal(executionModel(NATIVE, offered, 'claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(executionModel(NATIVE, offered, 'sub/glm-5.3-flash', 'claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(executionModel(NATIVE, OFFERED, 'claude-opus-5-5'), '', 'not offered');
  assert.equal(executionModel(EVAL, offered, 'claude-opus-5-5'), 'claude-haiku-5-5');
});

test('executionModel honours an explicit choice or fails closed, never falls back', () => {
  assert.equal(executionModel(NATIVE, OFFERED), 'sub/gpt-5.6-luna');
  assert.equal(executionModel(NATIVE, ['model-1', 'model-2']), 'model-1');
  assert.equal(executionModel(NATIVE, ['fable']), '');
  assert.equal(executionModel(NATIVE, OFFERED, 'sub/glm-5.3-flash'), 'sub/glm-5.3-flash');
  assert.equal(executionModel(NATIVE, OFFERED, 'sub/glm-5.3-flash', 'sub/gpt-5.6-luna'), 'sub/gpt-5.6-luna');
  assert.equal(executionModel(NATIVE, OFFERED, undefined, 'sub/gpt-6-gone'), '');
  assert.equal(executionModel(NATIVE, OFFERED, 'fable'), '', 'Claude other than Opus 5.5 never runs a native case');
  assert.equal(executionModel(E2E, OFFERED), 'claude-haiku-5-5');
  assert.equal(executionModel(E2E, OFFERED, undefined, 'fable'), 'fable');
  assert.equal(executionModel(E2E, OFFERED, 'gpt-6-astra'), '');
  assert.equal(executionModel(EVAL, OFFERED, 'sub/gpt-5.6-luna', 'fable'), 'claude-haiku-5-5');
});

test('executionModel never offers Haiku to e2e when Haiku is absent; eval stays on Haiku', () => {
  assert.equal(executionModel(E2E, ['sub/gpt-5.6-luna', 'fable']), '');
  assert.equal(executionModel(E2E, []), '');
  assert.equal(executionModel(EVAL, ['fable']), 'claude-haiku-5-5');
});

test('readRoutes keeps safe Claude and Codex ids from models.json and fails closed on missing or invalid config', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'msqa-models-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual([...readRoutes(dir)], [], 'a missing models.json allows nothing');
  writeFileSync(join(dir, 'models.json'), JSON.stringify({
    routes: {
      fable: 'claude',
      'claude-opus-5-5': 'claude',
      'gpt-6-astra': 'codex',
      'Bad Id': 'claude',
      'sub/glm-5.3-flash': 'claude',
    },
  }));
  assert.deepEqual([...readRoutes(dir)], [['fable', 'claude'], ['claude-opus-5-5', 'claude'], ['gpt-6-astra', 'codex']]);
  // Invalid runner or malformed JSON throws instead of falling back.
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ routes: { fable: 'other' } }));
  assert.throws(() => readRoutes(dir));
  writeFileSync(join(dir, 'models.json'), '{bad json');
  assert.throws(() => readRoutes(dir));
  // The repository example config parses cleanly.
  const example = new URL('../models.example.json', import.meta.url);
  writeFileSync(join(dir, 'models.json'), readFileSync(example, 'utf8'));
  assert.ok(readRoutes(dir).get('claude-opus-5-5') === 'claude' && readRoutes(dir).get('gpt-6-astra') === 'codex');
});
