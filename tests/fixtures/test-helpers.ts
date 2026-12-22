import { privateFixtureDirectory, removePrivateFixtureDirectory } from '../helpers/private-directory.js';

// Generates a short-lived temp directory with a stable, short base to avoid
// UNIX-domain socket length issues on macOS/Linux. On Windows we stick to the
// platform temp dir.
export async function makeShortTempDir(prefix: string): Promise<string> {
  return await privateFixtureDirectory(`${prefix}-`);
}

export { removePrivateFixtureDirectory as removeShortTempDir };

// Safely restore cwd when running under Vitest workers (which disallow chdir).
export function restoreCwdSafely(originalCwd: string): void {
  try {
    process.chdir(originalCwd);
  } catch (error) {
    if (!(error instanceof Error) || !/chdir\(\) is not supported/.test(error.message)) {
      throw error;
    }
  }
}
