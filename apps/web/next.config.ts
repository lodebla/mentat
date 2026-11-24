import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NextConfig } from 'next';

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  allowedDevOrigins: ['localhost', '127.0.0.1'],
  transpilePackages: ['@mentat/contract', '@mentat/db', '@mentat/egress', '@mentat/engine', '@mentat/sdk'],
  serverExternalPackages: ['@earendil-works/pi-ai'],
  turbopack: {
    root: workspaceRoot,
  },
};

export default nextConfig;
