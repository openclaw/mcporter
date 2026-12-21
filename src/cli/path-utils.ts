import os from 'node:os';
import path from 'node:path';

export function formatPathForDisplay(filePath: string): string {
  const relative = path.relative(process.cwd(), filePath);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? relative
    : filePath.replace(os.homedir(), '~');
}
