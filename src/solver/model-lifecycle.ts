import { loadModule, Model } from 'glpk-ts';

/** glpk-wasm does not expose its declaration through its package exports. */
export interface GlpkLifecycleModule {
  _glp_delete_prob(pointer: unknown): void;
}
let module: GlpkLifecycleModule | undefined;
const released = new WeakSet<Model>();

/** Cache the same singleton module used by glpk-ts for synchronous disposal. */
export async function initializeGlpk(
  location?: string,
): Promise<GlpkLifecycleModule> {
  module = (await loadModule(location)) as GlpkLifecycleModule;
  return module;
}

/** Dispose one exclusively owned model after all of its values have been copied. */
export function releaseGlpkModel(model: Model): void {
  if (released.has(model)) return;
  released.add(model);
  if (module) {
    module._glp_delete_prob(model.ptr);
    return;
  }
  // A host may have initialized glpk-ts directly. The singleton is already
  // loaded if a Model could be constructed; retain it when the promise settles.
  void loadModule().then((loaded: unknown) => {
    module = loaded as GlpkLifecycleModule;
    module._glp_delete_prob(model.ptr);
  });
}
