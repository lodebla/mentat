import { createTestWebBuild } from './index.js';

export default async function setup(): Promise<() => Promise<void>> {
  const build = await createTestWebBuild();
  process.env.MENTAT_TEST_WEB_BUILD_DIR = build.distDirectory;
  return async () => {
    delete process.env.MENTAT_TEST_WEB_BUILD_DIR;
    await build.close();
  };
}
