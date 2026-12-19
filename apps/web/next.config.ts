import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NextConfig } from 'next';

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  allowedDevOrigins: ['localhost', '127.0.0.1'],
  transpilePackages: ['@mentat/contract', '@mentat/db', '@mentat/egress', '@mentat/engine', '@mentat/sdk'],
  // pdf.js loads its worker, fonts and decoders and the native canvas from node_modules at run time.
  // The trusted laboratory shell also needs esbuild's platform-specific executable, not a JS bundle of its binary.
  serverExternalPackages: ['@earendil-works/pi-ai', '@napi-rs/canvas', 'esbuild', 'pdfjs-dist'],
  turbopack: {
    root: workspaceRoot,
  },
};

export default nextConfig;
