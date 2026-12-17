import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const runtimeLocation = createHash('sha256').update(
  process.platform === 'win32' ? root.toLowerCase() : root
).digest('hex');

export async function matchesRuntime(current) {
  return current.runtimeLocation === runtimeLocation && current.runtimeHash === await runtimeDigest();
}

// Read once at Manager boot and on explicit deployment, never per gesture.
// A running process must not start claiming a newer checkout after a git pull.
export async function runtimeDigest() {
  const files = ['package.json', 'package-lock.json'];
  for (const dir of ['src', 'dashboard']) {
    const base = path.join(root, dir);
    for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) files.push(path.relative(root, path.join(entry.parentPath, entry.name)));
    }
  }
  const hash = createHash('sha256');
  files.sort();
  // Bound simultaneous open descriptors and buffers; fold in path order.
  for (let i = 0; i < files.length; i += 16) {
    const names = files.slice(i, i + 16);
    const sums = await Promise.all(names.map(async name =>
      createHash('sha256').update(await readFile(path.join(root, name))).digest('hex')));
    names.forEach((name, j) => hash.update(name.split(path.sep).join('/')).update('\0').update(sums[j]));
  }
  return hash.digest('hex');
}
