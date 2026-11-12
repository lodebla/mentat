import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  allowedDevOrigins: ['localhost', '127.0.0.1'],
  transpilePackages: ['@mentat/contract', '@mentat/db', '@mentat/engine', '@mentat/sdk'],
};

export default nextConfig;
