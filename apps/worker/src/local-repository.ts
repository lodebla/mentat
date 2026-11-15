import { constants, createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, realpath, symlink, writeFile, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export class LocalRepositoryError extends Error {}

// Open every path component relative to a held directory descriptor; a concurrent
// rename or symlink replacement must not redirect a read outside the account.
async function openDirectory(path: string) {
  return open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

export async function listLocalRepositories(root: string, username: string): Promise<string[]> {
  if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(username)) return [];
  const base = await realpath(root);
  const accountPath = join(base, username);
  let account: FileHandle;
  try { account = await openDirectory(accountPath); } catch { return []; }
  try {
    if (await realpath(`/proc/self/fd/${account.fd}`) !== accountPath) return [];
    const repositories: string[] = [];
    let visited = 0;
    async function walk(directory: FileHandle, name: string, depth: number): Promise<void> {
      if (depth > 12 || ++visited > 5000 || repositories.length >= 500) return;
      const path = `/proc/self/fd/${directory.fd}`;
      const entries = await readdir(path, { withFileTypes: true });
      if (name && (entries.some((entry) => entry.name === '.git' && entry.isDirectory())
        || (entries.some((entry) => entry.name === 'HEAD' && entry.isFile())
          && entries.some((entry) => entry.name === 'objects' && entry.isDirectory())))) {
        repositories.push(name);
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === '.git') continue;
        let child: FileHandle;
        try { child = await openDirectory(`${path}/${entry.name}`); } catch { continue; }
        try { await walk(child, name ? `${name}/${entry.name}` : entry.name, depth + 1); } finally { await child.close(); }
      }
    }
    await walk(account, '', 0);
    return repositories.sort();
  } finally { await account.close(); }
}

export async function snapshotLocalRepository(root: string, username: string, selected: string, destination: string, signal?: AbortSignal): Promise<{ reference: string; close(): Promise<void> }> {
  if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(username) || !selected || isAbsolute(selected) || selected.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new LocalRepositoryError('Percorso locale non consentito.');
  }
  const rootPath = await realpath(root);
  const accountPath = join(rootPath, username);
  const account = await openDirectory(accountPath);
  const held = [account];
  const objectFiles: FileHandle[] = [];
  let completed = false;
  let transferred = 0;
  try {
    const actualAccount = await realpath(`/proc/self/fd/${account.fd}`);
    if (actualAccount !== accountPath) throw new LocalRepositoryError('Percorso locale non consentito.');
    const resolved = await realpath(`/proc/self/fd/${account.fd}/${selected}`);
    const within = relative(actualAccount, resolved);
    if (!within || within.startsWith(`..${sep}`) || within === '..' || isAbsolute(within)) throw new LocalRepositoryError('Percorso locale non consentito.');
    let current = account;
    for (const part of within.split(sep)) {
      current = await openDirectory(`/proc/self/fd/${current.fd}/${part}`);
      held.push(current);
    }
    try {
      current = await openDirectory(`/proc/self/fd/${current.fd}/.git`);
      held.push(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') throw new LocalRepositoryError('Non è un repository Git');
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const source = `/proc/self/fd/${current.fd}`;
    let head: string;
    try {
      const headFile = await open(`${source}/HEAD`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await headFile.stat();
        if (!stat.isFile() || stat.size > 4096) throw new LocalRepositoryError('Non è un repository Git');
        const buffer = Buffer.alloc(4097);
        const { bytesRead } = await headFile.read(buffer, 0, buffer.length, 0);
        if (bytesRead > 4096) throw new LocalRepositoryError('Non è un repository Git');
        head = buffer.subarray(0, bytesRead).toString('utf8');
      } finally { await headFile.close(); }
      const objects = await openDirectory(`${source}/objects`);
      await objects.close();
    } catch {
      throw new LocalRepositoryError('Non è un repository Git');
    }
    async function copyFile(sourcePath: string, targetPath: string, linkObject = false): Promise<void> {
      const file = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let retained = false;
      try {
        if (!(await file.stat()).isFile()) throw new LocalRepositoryError('Percorso locale non consentito.');
        if (linkObject) {
          await symlink(`/proc/${process.pid}/fd/${file.fd}`, targetPath);
          objectFiles.push(file);
          retained = true;
          return;
        }
        const counter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            transferred += chunk.length;
            callback(transferred > 64 * 1024 * 1024 ? new LocalRepositoryError('Il repository supera il limite di metadati consentito.') : null, chunk);
          },
        });
        await pipeline(createReadStream('', { fd: file.fd, autoClose: false }), counter, createWriteStream(targetPath, { flags: 'wx' }), { signal });
      } finally { if (!retained) await file.close(); }
    }
    async function copyDirectory(sourcePath: string, targetPath: string, linkObjects = false): Promise<void> {
      const directory = await openDirectory(sourcePath);
      try {
        await mkdir(targetPath, { recursive: true });
        signal?.throwIfAborted();
        for (const entry of await readdir(`/proc/self/fd/${directory.fd}`, { withFileTypes: true })) {
          if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) throw new LocalRepositoryError('Percorso locale non consentito.');
          if (entry.name === 'info' && targetPath.endsWith('/objects')) continue;
          const child = `/proc/self/fd/${directory.fd}/${entry.name}`;
          const target = join(targetPath, entry.name);
          if (entry.isDirectory()) await copyDirectory(child, target, linkObjects);
          else await copyFile(child, target, linkObjects);
        }
      } finally { await directory.close(); }
    }
    await copyDirectory(`${source}/objects`, join(destination, 'objects'), true);
    try { await copyDirectory(`${source}/refs`, join(destination, 'refs')); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    try { await copyFile(`${source}/packed-refs`, join(destination, 'packed-refs')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const symbolic = head.match(/^ref: (refs\/heads\/[^\r\n]+)\s*$/);
    const detached = head.trim();
    const reference = symbolic?.[1] ?? (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(detached) ? detached : null);
    if (!reference) throw new LocalRepositoryError('Non è un repository Git');
    await writeFile(join(destination, 'HEAD'), head);
    completed = true;
    return { reference, close: async () => { for (const file of objectFiles) await file.close(); } };
  } finally {
    if (!completed) for (const file of objectFiles) await file.close();
    for (const directory of held.reverse()) await directory.close();
  }
}
