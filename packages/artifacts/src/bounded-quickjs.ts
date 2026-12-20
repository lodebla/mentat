import distribution from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant, newVariant } from 'quickjs-emscripten-core';

// The CJS distribution has an extra default under native ESM. Normalize *before* customizing it:
// otherwise the loader unwraps the original distribution, silently discarding the memory cap.
const variant = 'default' in distribution ? distribution.default as typeof distribution : distribution;
const PAGE = 65_536;

/** setMemoryLimit alone does not count every ArrayBuffer in the single-file build. Cap the entire WASM arena too. */
export async function boundedQuickJS(bytes: number) {
  const wasmMemory = new WebAssembly.Memory({ initial: 256, maximum: bytes / PAGE });
  const module = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory }));
  if (module.getWasmMemory() !== wasmMemory) throw new Error('Impossibile limitare la memoria dell’interprete.');
  return module;
}
