import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

let page: Promise<{ html: string; policy: string }> | undefined;

/** A single shell for the student's frame and the headless check. No generated/user data in the bundle or in a URL. */
export function labPage() {
  return page ??= bundle();
}

async function bundle() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./lab-shell.ts', import.meta.url))],
    bundle: true, platform: 'browser', format: 'iife', target: 'es2022', write: false, minify: true,
    // The single-file QuickJS variant also supports Node. Its Node-only require('fs') must never resolve in the browser.
    external: ['fs'],
    legalComments: 'inline', logLevel: 'silent',
  });
  const script = result.outputFiles[0]!.text;
  const hash = createHash('sha256').update(script).digest('base64');
  const policy = `default-src 'none'; script-src 'sha256-${hash}' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'`;
  const html = `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Laboratorio Mentat</title><style>
:root { color-scheme:light dark; font:16px/1.5 system-ui,sans-serif; }
* { box-sizing:border-box; } body { margin:0; } #lab { display:flow-root; padding:12px; overflow-wrap:anywhere; }
#lab>:first-child { margin-block-start:0; } #lab>:last-child { margin-block-end:0; }
button,select,input { font:inherit; max-width:100%; min-height:36px; accent-color:light-dark(#0b63ce,#5aa2f0); }
button { cursor:pointer; padding:4px 12px; } input[type=range] { width:100%; } svg,canvas { max-width:100%; height:auto; }
output { font-variant-numeric:tabular-nums; } :focus-visible { outline:2px solid Highlight; outline-offset:2px; }
</style></head><body><div id="lab"></div><script>${script}</script></body></html>`;
  return { html, policy };
}
