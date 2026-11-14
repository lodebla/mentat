import { constants, createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

export class LocalRepositoryError extends Error {}

// Open every path component relative to a held directory descriptor; a concurrent
// rename or symlink replacement must not redirect a read outside the account.
async function openDirectory(path: string) {
  return open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

export async function snapshotLocalRepository(root: string, username: string, selected: string, destination: string, maximumBytes: number): Promise<string> {
  if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(username) || !selected || isAbsolute(selected) || selected.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new LocalRepositoryError('Percorso locale non consentito.');
  }
  const rootPath = await realpath(root);
  const accountPath = join(rootPath, username);
  const account = await openDirectory(accountPath);
  const held = [account];
  let transferred = 0;
  try {
    const actualAccount = await realpath(`/proc/self/fd/${account.fd}`);
    if (actualAccount !== accountPath) throw new LocalRepositoryError('Percorso locale non consentito.');
    let current = account;
    for (const part of selected.split('/')) {
      current = await openDirectory(`/proc/self/fd/${current.fd}/${part}`);
      held.push(current);
    }
    const actual = await realpath(`/proc/self/fd/${current.fd}`);
    const within = relative(actualAccount, actual);
    if (within.startsWith(`..${sep}`) || within === '..' || isAbsolute(within)) throw new LocalRepositoryError('Percorso locale non consentito.');
    try {
      current = await openDirectory(`/proc/self/fd/${current.fd}/.git`);
      held.push(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const source = `/proc/self/fd/${current.fd}`;
    let head: string;
    try {
      const headFile = await open(`${source}/HEAD`, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { head = await headFile.readFile({ encoding: 'utf8' }); } finally { await headFile.close(); }
      const objects = await openDirectory(`${source}/objects`);
      await objects.close();
    } catch {
      throw new LocalRepositoryError('Non è un repository Git');
    }
    async function copyDirectory(sourcePath: string, targetPath: string): Promise<void> {
      const directory = await openDirectory(sourcePath);
      try {
        await mkdir(targetPath, { recursive: true });
        for (const entry of await readdir(`/proc/self/fd/${directory.fd}`, { withFileTypes: true })) {
          if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) throw new LocalRepositoryError('Percorso locale non consentito.');
          if (entry.name === 'info' && targetPath.endsWith('/objects')) continue;
          const child = `/proc/self/fd/${directory.fd}/${entry.name}`;
          const target = join(targetPath, entry.name);
          if (entry.isDirectory()) await copyDirectory(child, target);
          else {
            const file = await open(child, constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
              const info = await file.stat();
              if (!info.isFile() || (transferred += info.size) > maximumBytes) throw new LocalRepositoryError('Il repository supera il limite di trasferimento consentito.');
              await pipeline(createReadStream('', { fd: file.fd, autoClose: false }), createWriteStream(target, { flags: 'wx' }));
            } finally { await file.close(); }
          }
        }
      } finally { await directory.close(); }
    }
    await copyDirectory(`${source}/objects`, join(destination, 'objects'));
    try { await copyDirectory(`${source}/refs`, join(destination, 'refs')); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    try {
      const file = await open(`${source}/packed-refs`, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const content = await file.readFile();
        transferred += content.length;
        if (transferred > maximumBytes) throw new LocalRepositoryError('Il repository supera il limite di trasferimento consentito.');
        await mkdir(dirname(join(destination, 'packed-refs')), { recursive: true });
        await writeFile(join(destination, 'packed-refs'), content);
      } finally { await file.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const symbolic = head.match(/^ref: (refs\/heads\/[^\r\n]+)\s*$/);
    const detached = head.trim();
    if (symbolic?.[1]) return symbolic[1];
    if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(detached)) return detached;
    throw new LocalRepositoryError('Non è un repository Git');
  } finally {
    for (const directory of held.reverse()) await directory.close();
  }
}
