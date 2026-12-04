import { createTestWebBuild } from './index.js';

export default async function setup(): Promise<() => Promise<void>> {
  // A build the caller already made (see docs/development.md) is used as it is and left in place.
  if (process.env.MENTAT_TEST_WEB_BUILD_DIR) return async () => undefined;
  const build = await createTestWebBuild();
  process.env.MENTAT_TEST_WEB_BUILD_DIR = build.distDirectory;
  return async () => {
    delete process.env.MENTAT_TEST_WEB_BUILD_DIR;
    await build.close();
  };
}
