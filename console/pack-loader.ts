// Lets a pack outside this checkout import 'testpigeon2/sdk' and the engine's own dependencies without a node_modules.
// console/pack.ts imports this file, so every process that loads a pack has the hook: the console, child.ts and Playwright's
// workers. A program that loads the pack by itself gets it first:
//   node --import <checkout>/console/pack-loader.ts ...
// Plain Node may load this file, before tsx: type annotations only, and nothing imported but node:.
import { existsSync, realpathSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// Without MSQA_PACK the engine runs the demo pack.
export const PACK = resolve(process.env.MSQA_PACK ?? join(ROOT, 'packs/demo'));

// A pack, or Midscene's CLI, may load either .env: refuse before the pack is imported, so its variables never reach this process.
if (existsSync(join(ROOT, '.env'))) throw new Error('.env at the root of the Midscene checkout would load into this process; move it away');
if (existsSync(join(PACK, '.env'))) throw new Error('.env in the scenario pack would load into this process; move it away');

const SDK = new URL('../sdk.ts', import.meta.url).href;
const SHARED = /^(?:@midscene\/(?:test|web)|dotenv|effect|playwright|yaml|zod)(?:\/|$)/;
// Node names a module by its real path, also when MSQA_PACK goes through a link.
const inPack = pathToFileURL(join(realpathSync(PACK), '/')).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'testpigeon2/sdk') return next(SDK, context);
    if (!SHARED.test(specifier) || !context.parentURL?.startsWith(inPack)) return next(specifier, context);
    try {
      return next(specifier, context);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') throw error;
      // zod is no dependency of the engine itself: the pack gets the one Midscene installs.
      const from = /^zod(?:\/|$)/.test(specifier) ? import.meta.resolve('@midscene/test') : import.meta.url;
      // require() looks only at the module that calls it, not at parentURL. Its conditions are a Set in the first Node 24.
      if ([...context.conditions].includes('require')) return { url: pathToFileURL(createRequire(from).resolve(specifier)).href, shortCircuit: true };
      return next(specifier, { ...context, parentURL: from });
    }
  },
});
