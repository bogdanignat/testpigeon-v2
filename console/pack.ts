// The scenario pack: one directory with midscene.config.ts, cases/, areas.json, categories.json and arhiva-inactiva/.
// Case paths stay relative to it (cases/<slug>.yaml), so the history holds no pack location.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// Refuses a .env, then resolves what the pack imports; it must run before loadPack.
import { PACK } from './pack-loader.ts';

export { PACK };

/** What the engine reads from a pack's midscene.config.ts, the only pack file it imports: the Midscene project, its two
 * setups, blockExternal, the Nodes that run without a model (playwrightNodes), the targets and their probe instances,
 * the second session of a recording and the guard of special cases. Typed after the demo pack, which has them all. */
export type PackConfig = typeof import('../packs/demo/midscene.config.ts');

/** The pack's Midscene project. Midscene takes the directory of its file as the root of cases/. */
export async function loadPack(): Promise<PackConfig> {
  return import(pathToFileURL(resolve(PACK, 'midscene.config.ts')).href);
}
