// MSQA_PACK names the scenario pack. A console process started on a pack outside the checkout reads that pack's cases,
// areas and categories, and nothing of packs/demo; such a pack imports 'testpigeon2/sdk' and the engine's dependencies.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { playwrightSpec } from './playwright-plan.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// PACK is read once per process, so each pack gets a process of its own.
function read(pack: string) {
  const script = `
    const { catalog } = await import('./console/catalog.ts');
    const { BROWSER_GROUPS, placement } = await import('./console/categories.ts');
    const { areas } = await import('./console/run-tags.ts');
    console.log(JSON.stringify({
      cases: catalog().map((entry) => [entry.path, entry.title, entry.error ?? '', placement(entry)]), areas: areas(), zones: BROWSER_GROUPS,
    }));`;
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', MSQA_OFFLINE: '1', MSQA_PACK: pack },
  });
  return JSON.parse(out.trim().split('\n').at(-1) ?? '');
}

test('MSQA_PACK moves the catalogue, the areas and the categories to another directory', (t) => {
  const pack = mkdtempSync(join(tmpdir(), 'pack-'));
  t.after(() => rmSync(pack, { recursive: true, force: true }));
  mkdirSync(join(pack, 'cases'));
  // The demo pack's project and Nodes, with cases/ beside this file.
  writeFileSync(join(pack, 'package.json'), '{ "type": "module" }\n');
  const demo = JSON.stringify(join(ROOT, 'packs/demo/midscene.config.ts'));
  writeFileSync(join(pack, 'midscene.config.ts'), `export * from ${demo};\nexport { default } from ${demo};\n`);
  writeFileSync(join(pack, 'cases/only-here.yaml'), 'cases:\n  - name: Only here\n    tags: [other]\n    steps:\n      - javascript: "true"\n');

  const bare = { zone: 'Negrupate', group: '' };
  assert.deepEqual(read(pack), { cases: [['cases/only-here.yaml', 'Only here', '', bare]], areas: {}, zones: {} });

  writeFileSync(join(pack, 'areas.json'), JSON.stringify({ 'cases/only-here.yaml': 'demo/page/open' }));
  writeFileSync(join(pack, 'categories.json'), JSON.stringify({
    zones: { Demo: ['Pagini'] }, groupNames: {}, zoneGroupNames: {}, rules: [{ tags: ['other'], zone: 'Demo', group: 'Pagini' }],
  }));
  assert.deepEqual(read(pack), {
    cases: [['cases/only-here.yaml', 'Only here', '', { zone: 'Demo', group: 'Pagini' }]],
    areas: { 'cases/only-here.yaml': 'demo/page/open' },
    zones: { Demo: ['Pagini'] },
  });
});

// pack.ts is left out: it names the demo project for its type alone.
test('the engine imports no pack file by path: what it needs comes through loadPack', () => {
  for (const dir of ['console', 'nodes', 'scripts'])
    for (const name of readdirSync(join(ROOT, dir)))
      if (/\.(ts|mjs)$/.test(name) && !name.includes('.test.') && name !== 'pack.ts')
        assert.doesNotMatch(readFileSync(join(ROOT, dir, name), 'utf8'), /(?:from|import\()\s*['"`][^'"`\n]*packs\//, `${dir}/${name}`);
});

// A pack of its own, outside the checkout: no node_modules, no path into the engine and nothing of packs/demo.
const CASE = 'cases/ext-case.yaml';
const EXTERNAL = {
  'package.json': '{ "type": "module" }\n',
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      paths: { 'testpigeon2/sdk': [join(ROOT, 'sdk.ts')] },
    },
  }),
  'areas.json': JSON.stringify({ [CASE]: 'ext/page/check' }),
  [CASE]: 'cases:\n  - name: External case\n    steps:\n      - ext.custom: { text: "hello ${qaId}" }\n      - javascript: "document.title"\n',
  'nodes/custom.ts': `import { defineNode, z } from '@midscene/test';
import type { Page } from 'playwright';
import { beforeNew, checkScreen, haiku, isFlowModel, parseReply, site } from 'testpigeon2/sdk';
import { z as zod } from 'zod';

export const sdkUrl: string = import.meta.resolve('testpigeon2/sdk');
export const sdk = { beforeNew, checkScreen, haiku, isFlowModel, parseReply };
export const target = zod.string().url().parse(site.testUrl);
export const customNode = defineNode<{ text: string }, never, { page: Page }>({
  name: 'ext.custom',
  inputSchema: z.strictObject({ text: z.string().min(1) }),
  async execute({ input, context: { page } }) {
    await page.setContent('<p>' + input.text + '</p>');
    if (await page.innerText('p') !== input.text) throw new Error('the page does not show the text');
    return { summary: 'shown' };
  },
});
`,
  'nodes/custom.test.ts': `import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { PlaywrightAgent } from '@midscene/web/playwright/agent';
import dotenv from 'dotenv';
import * as Schema from 'effect/Schema';
import { chromium } from 'playwright';
import { parse } from 'yaml';
import { customNode, sdk, sdkUrl } from './custom.ts';

test('the pack tests its own Node', async () => {
  assert.equal(typeof chromium.launch, 'function');
  assert.equal(typeof PlaywrightAgent, 'function');
  assert.equal(customNode.name, 'ext.custom');
  assert.equal(customNode.inputSchema?.safeParse({ text: '' }).success, false);
  assert.deepEqual([parse('a: 1'), dotenv.parse('A=1'), Schema.decodeUnknownSync(Schema.Number)(1)], [{ a: 1 }, { A: '1' }, 1]);
  assert.equal(createRequire(import.meta.url)('yaml').parse('1'), 1);
  // The address of the SDK also works where no pack file is the importer.
  const code = 'export { parseReply } from ' + JSON.stringify(sdkUrl);
  assert.equal((await import('data:text/javascript,' + encodeURIComponent(code))).parseReply, sdk.parseReply);
});
`,
  'plain.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OPUS } from 'testpigeon2/sdk';
test('a plain JavaScript test', () => assert.equal(typeof OPUS, 'string'));
`,
  'midscene.config.ts': `import { defineFileSetup, defineProjectSetup, defineTestProject } from '@midscene/test/config';
import { createMidsceneNodes } from '@midscene/test/midscene';
import { PlaywrightAgent } from '@midscene/web/playwright/agent';
import { type Browser, chromium, type Page } from 'playwright';
import { captureTriage, guardLoading, monitorPage, OPUS, opusClient, type Run, site, TRIAGE } from 'testpigeon2/sdk';
import { customNode } from './nodes/custom.ts';

type Context = { page: Page; startedAt: Date };
export const setup = defineProjectSetup<{ browser: Browser }>({
  name: 'browser',
  async setup({ onTeardown }) {
    const browser = await chromium.launch();
    onTeardown(() => browser.close());
    return { browser };
  },
});
export const fileSetup = defineFileSetup<Context, { browser: Browser }>({
  name: 'page',
  async setup({ projectContext, onTeardown }) {
    const context = { page: await projectContext!.browser.newPage(), startedAt: new Date() };
    onTeardown(monitorPage(context));
    return context;
  },
});
export const playwrightNodes = [customNode];
export const targets = [site.testUrl];
export const isPorted = () => false;
export const isCatalogueEval = () => false;
export const checkPort = async (_run: Run) => {};
export const prepare = async () => ({});
export const release = async () => {};
export const engine = [captureTriage, OPUS, opusClient, TRIAGE];
const getAgent = ({ context }: { context: Context }) => new PlaywrightAgent(context.page);
export default defineTestProject<Context, { browser: Browser }>({
  projects: [{ name: 'ext', setup, fileSetup, files: { include: ['cases/**/*.yaml'] }, variables: { baseUrl: 'http://127.0.0.1', qaId: '0123abcd' } }],
  nodes: [...playwrightNodes, ...createMidsceneNodes<Context>({ agentClass: PlaywrightAgent, getAgent })].map(guardLoading),
  test: { maxConcurrentFiles: 1, testTimeout: 60_000 },
});
`,
};

// One test at a time: other files of the suite measure time while these start browsers.
describe('a pack outside the checkout, without node_modules', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ext-pack-'));
  after(() => rmSync(tmp, { recursive: true, force: true }));
  const create = (name: string, files: Record<string, string> = EXTERNAL) => {
    const pack = join(tmp, name);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(pack, path)), { recursive: true });
      writeFileSync(join(pack, path), content);
    }
    return pack;
  };
  const pack = create('pack');
  // Resolves with the exit code, never rejects. Nothing of this process's env: neither its pack nor its test context.
  const run = (command: string, args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number; output: string }>((resolve) => {
      execFile(command, args, {
        cwd: ROOT, timeout: 120_000,
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: tmpdir(), MSQA_OFFLINE: '1', MSQA_PACK: pack, ...env },
      }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, output: stdout + stderr }));
    });
  const passes = async (...args: Parameters<typeof run>) => {
    const { code, output } = await run(...args);
    assert.equal(code, 0, output);
    return output;
  };
  // The only result of a run, by its summary.
  const statusOf = (runDir: string) => {
    const [name, ...extra] = readdirSync(join(runDir, 'test-results'));
    assert.deepEqual(extra, []);
    return JSON.parse(readFileSync(join(runDir, 'test-results', name, 'summary.json'), 'utf8')).status;
  };

  test('the catalogue reads its case, which has a Playwright plan', () => {
    assert.deepEqual(read(pack), {
      cases: [[CASE, 'External case', '', { zone: 'Negrupate', group: '' }]], areas: { [CASE]: 'ext/page/check' }, zones: {},
    });
  });

  test('import.meta.resolve gives the address of sdk.ts, under node --import tsx and under tsx', async () => {
    const probe = join(tmp, 'probe.mts');
    writeFileSync(probe, `await import(${JSON.stringify(pathToFileURL(join(ROOT, 'console/pack-loader.ts')).href)});
console.log((await import(${JSON.stringify(pathToFileURL(join(pack, 'nodes/custom.ts')).href)})).sdkUrl);\n`);
    // The first line: the first releases of Node 24 also warn that they strip types.
    const address = pathToFileURL(join(ROOT, 'sdk.ts')).href;
    assert.ok((await passes(process.execPath, ['--import', 'tsx', probe])).startsWith(`${address}\n`));
    assert.ok((await passes(join(ROOT, 'node_modules/.bin/tsx'), [probe])).startsWith(`${address}\n`));
  });

  test('pnpm validate, nodes and test:pack run on it', async (t) => {
    // Midscene writes the list of Nodes in the working directory.
    t.after(() => rmSync(join(ROOT, 'midscene-node-spec.ext.md'), { force: true }));
    assert.match(await passes('pnpm', ['run', 'validate']), /ok cases\/ext-case\.yaml: 1 case\(s\), 2 steps/);
    assert.match(await passes('pnpm', ['run', 'nodes']), /^- ext\.custom/m);
    const tests = await passes('pnpm', ['run', 'test:pack']);
    assert.match(tests, /pass 2\b/);
    assert.match(tests, /fail 0\b/);
  });

  test('child.ts runs its case through Midscene, without a model', async () => {
    const runDir = join(tmp, 'child-run');
    mkdirSync(runDir);
    await passes(process.execPath, ['--import', 'tsx', 'console/child.ts', 'midscene.config.ts', CASE], { MIDSCENE_RUN_DIR: runDir });
    assert.equal(statusOf(runDir), 'success');
  });

  test('Playwright Test runs its case in a worker', async () => {
    const [spec, runDir] = ['spec', 'playwright-run'].map((name) => join(tmp, name));
    for (const dir of [spec, runDir]) mkdirSync(dir);
    writeFileSync(join(spec, 'case.spec.mts'), playwrightSpec(CASE, createHash('sha256').update(EXTERNAL[CASE]).digest('hex'), true));
    await passes(process.execPath, [join(ROOT, 'node_modules/playwright/cli.js'), 'test', '--config', spec, '--output', join(tmp, 'output'), '--reporter=line'],
      { MIDSCENE_RUN_DIR: runDir });
    assert.equal(statusOf(runDir), 'success');
  });

  test('a .env in the pack stops every command, and a missing package keeps its own error', async () => {
    const withEnv = create('with-env', { ...EXTERNAL, '.env': 'TARGET_BASE_URL=http://elsewhere.example\n' });
    const missing = create('missing', { ...EXTERNAL, 'nodes/custom.ts': "import 'not-installed';\n" });
    for (const script of ['validate', 'nodes', 'test:pack', 'test']) {
      const { code, output } = await run('pnpm', ['run', script], { MSQA_PACK: withEnv, MIDSCENE_RUN_DIR: join(tmp, 'never') });
      assert.notEqual(code, 0, script);
      assert.match(output, /\.env in the scenario pack/, script);
    }
    assert.match((await run('pnpm', ['run', 'validate'], { MSQA_PACK: missing })).output, /Cannot find package 'not-installed'/);
  });
});
