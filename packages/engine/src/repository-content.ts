const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const pathSeparator = 0x2f;
const byteOrderMark = '\uFEFF';
const lineFeed = 0x0a;

export const MAX_REPOSITORY_FILE_BYTES = 1_000_000;
export const MAX_REPOSITORY_ALIAS_HOPS = 8;
export const DEFAULT_REPOSITORY_EXCLUSIONS = Object.freeze(['node_modules', 'vendor', 'dist']);

export type RepositoryTreeEntry =
  | { path: Uint8Array; kind: 'file'; bytes: Uint8Array }
  | { path: Uint8Array; kind: 'oversized' }
  | { path: Uint8Array; kind: 'symlink'; target: Uint8Array }
  | { path: Uint8Array; kind: 'submodule'; commit: string }
  | { path: Uint8Array; kind: 'directory' };

export type RepositoryExclusionReason =
  | 'binary'
  | 'file-too-large'
  | 'non-utf8-content'
  | 'lfs-pointer-not-downloaded'
  | 'submodule'
  | 'non-utf8-path'
  | 'control-character-path'
  | 'anomalous-path'
  | 'git-internal-path'
  | 'excluded-directory'
  | 'excluded-path'
  | 'alias-cycle'
  | 'alias-chain-too-long'
  | 'alias-outside-repository'
  | 'alias-to-directory'
  | 'alias-target-excluded';

export type ExcludedRepositoryEntry = {
  path: string;
  reason: RepositoryExclusionReason;
  commit?: string;
};

export type IncludedRepositoryFile = {
  path: string;
  kind: 'file';
  bytes: Uint8Array;
  text: string;
  lineCount: number;
};

export type IncludedRepositoryAlias = {
  path: string;
  kind: 'alias';
  targetPath: string;
  bytes: Uint8Array;
  text: string;
  lineCount: number;
};

export type IncludedRepositoryEntry = IncludedRepositoryFile | IncludedRepositoryAlias;

export interface RepositoryContentImportOptions {
  /** Exact files and directories; a bare name also selects directories with that name anywhere. */
  excludedPaths?: readonly string[];
}

export interface RepositoryContentImportResult {
  included: IncludedRepositoryEntry[];
  excluded: ExcludedRepositoryEntry[];
  counts: {
    files: number;
    /** Sum of included regular-file bytes; aliases contribute zero. */
    bytes: number;
    excluded: number;
  };
  excludedByReason: Partial<Record<RepositoryExclusionReason, number>>;
}

interface ParsedPath {
  raw: Uint8Array;
  display: string;
  value?: string;
  components?: string[];
  reason?: RepositoryExclusionReason;
}

interface ParsedTreeEntry {
  entry: RepositoryTreeEntry;
  path: ParsedPath;
}

interface DirectoryCandidate {
  raw: Uint8Array;
  path: ParsedPath;
  depth: number;
}


type TreeNode =
  | { kind: 'file'; included: IncludedRepositoryFile }
  | { kind: 'symlink'; target: Uint8Array }
  | { kind: 'excluded' };

type AliasResolution =
  | { included: true; targetPath: string; file: IncludedRepositoryFile }
  | { included: false; reason: Extract<RepositoryExclusionReason, `alias-${string}`> };

function escapePathControls(component: string): string {
  return component.replace(/[\\\u0000-\u001f\u007f-\u009f]/g, (character) =>
    character === '\\' ? '\\\\' : `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function escapeInvalidPathBytes(bytes: Uint8Array): string {
  let escaped = '';
  for (const byte of bytes) {
    if (byte === 0x5c) escaped += '\\\\';
    else escaped += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, '0')}`;
  }
  return escaped;
}

function parsePath(raw: Uint8Array): ParsedPath {
  const componentBytes: Uint8Array[] = [];
  let start = 0;
  for (let index = 0; index <= raw.length; index += 1) {
    if (index === raw.length || raw[index] === pathSeparator) {
      componentBytes.push(raw.subarray(start, index));
      start = index + 1;
    }
  }

  const components: string[] = [];
  const displays: string[] = [];
  let hasInvalidEncoding = false;
  for (const componentBytesPart of componentBytes) {
    try {
      const component = utf8Decoder.decode(componentBytesPart);
      components.push(component);
      displays.push(escapePathControls(component));
    } catch {
      components.push('');
      displays.push(escapeInvalidPathBytes(componentBytesPart));
      hasInvalidEncoding = true;
    }
  }
  const display = displays.join('/');
  if (hasInvalidEncoding) return { raw, display, reason: 'non-utf8-path' };

  const value = components.join('/');
  let reason: RepositoryExclusionReason | undefined;
  if (components.some((component) => component.length === 0 || component === '.' || component === '..')) {
    reason = 'anomalous-path';
  } else if (components.some((component) => component.toLowerCase() === '.git')) {
    reason = 'git-internal-path';
  } else if (components.some((component) => /[\u0000-\u001f\u007f-\u009f]/u.test(component))) {
    reason = 'control-character-path';
  }
  return { raw, display, value, components, ...(reason === undefined ? {} : { reason }) };
}

function bytePathKey(path: Uint8Array): string {
  let key = '';
  for (const byte of path) key += String.fromCharCode(byte);
  return key;
}

function hasExcludedTreeAncestor(path: Uint8Array, excludedRoots: ReadonlySet<string>): boolean {
  for (let index = 0; index < path.length; index += 1) {
    if (path[index] === pathSeparator && excludedRoots.has(bytePathKey(path.subarray(0, index)))) return true;
  }
  return excludedRoots.has(bytePathKey(path));
}

function hasExcludedPathAncestor(path: string, excludedRoots: ReadonlySet<string>): boolean {
  let start = 0;
  for (let index = 0; index < path.length; index += 1) {
    if (path[index] === '/') {
      if (excludedRoots.has(path.slice(start, index))) return true;
      start = index + 1;
    }
  }
  return excludedRoots.has(path);
}

function addDirectoryCandidate(candidates: Map<string, DirectoryCandidate>, raw: Uint8Array, depth: number): void {
  const key = bytePathKey(raw);
  if (!candidates.has(key)) candidates.set(key, { raw, path: parsePath(raw), depth });
}

function findExcludedDirectory(path: ParsedPath, exclusions: ReadonlySet<string>): boolean {
  const { value, components } = path;
  const basename = components?.at(-1);
  return value !== undefined && (exclusions.has(value) || (basename !== undefined && exclusions.has(basename)));
}

function validateFile(bytes: Uint8Array): { text: string; lineCount: number } | { reason: RepositoryExclusionReason } {
  if (bytes.length > MAX_REPOSITORY_FILE_BYTES) return { reason: 'file-too-large' };
  let lineCount = 1;
  for (const byte of bytes) {
    if (byte === 0) return { reason: 'binary' };
    if (byte === lineFeed) lineCount += 1;
  }

  let text: string;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    return { reason: 'non-utf8-content' };
  }

  const firstLineEnd = text.indexOf('\n');
  let firstLine = firstLineEnd === -1 ? text : text.slice(0, firstLineEnd);
  if (firstLine.startsWith(byteOrderMark)) firstLine = firstLine.slice(1);
  if (firstLine.endsWith('\r')) firstLine = firstLine.slice(0, -1);
  if (firstLine === 'version https://git-lfs.github.com/spec/v1') {
    return { reason: 'lfs-pointer-not-downloaded' };
  }
  return { text, lineCount };
}

function getReadableText(text: string): string {
  const withoutBom = text.startsWith(byteOrderMark) ? text.slice(1) : text;
  return withoutBom.replace(/\r(?=\n|$)/g, '');
}

function normalizeAliasTarget(path: string, targetBytes: Uint8Array):
  | { path: string; requiresDirectory: boolean }
  | { reason: 'alias-outside-repository' | 'alias-target-excluded' } {
  let target: string;
  try {
    target = utf8Decoder.decode(targetBytes);
  } catch {
    return { reason: 'alias-target-excluded' };
  }
  if (target.length === 0) return { reason: 'alias-target-excluded' };
  if (target.startsWith('/')) return { reason: 'alias-outside-repository' };

  const components = path.split('/');
  components.pop();
  const targetComponents = target.split('/');
  const requiresDirectory = target.endsWith('/');
  for (let index = 0; index < targetComponents.length; index += 1) {
    const component = targetComponents[index] ?? '';
    if (component.length === 0) {
      if (requiresDirectory && index === targetComponents.length - 1) continue;
      return { reason: 'alias-target-excluded' };
    }
    if (component === '.') continue;
    if (component === '..') {
      if (components.length === 0) return { reason: 'alias-outside-repository' };
      components.pop();
    } else if (component.toLowerCase() === '.git' || /[\u0000-\u001f\u007f-\u009f]/u.test(component)) {
      return { reason: 'alias-target-excluded' };
    } else {
      components.push(component);
    }
  }

  return { path: components.join('/'), requiresDirectory };
}

export function importRepositoryContent(
  entries: readonly RepositoryTreeEntry[],
  options: RepositoryContentImportOptions = {},
): RepositoryContentImportResult {
  const parsedEntries: ParsedTreeEntry[] = entries.map((entry) => ({ entry, path: parsePath(entry.path) }));
  const directories = new Map<string, DirectoryCandidate>();
  for (const { entry } of parsedEntries) {
    let depth = 1;
    for (let index = 0; index < entry.path.length; index += 1) {
      if (entry.path[index] === pathSeparator) {
        addDirectoryCandidate(directories, entry.path.subarray(0, index), depth);
        depth += 1;
      }
    }
    if (entry.kind === 'directory') addDirectoryCandidate(directories, entry.path, depth);
  }

  const exclusions = new Set(options.excludedPaths ?? DEFAULT_REPOSITORY_EXCLUSIONS);
  const excluded: ExcludedRepositoryEntry[] = [];
  const excludedRootKeys = new Set<string>();
  const excludedRootPaths = new Set<string>();
  const orderedDirectories = [...directories.values()].sort((left, right) => left.depth - right.depth);
  for (const directory of orderedDirectories) {
    if (hasExcludedTreeAncestor(directory.raw, excludedRootKeys)) continue;
    const reason = directory.path.reason ?? (findExcludedDirectory(directory.path, exclusions) ? 'excluded-directory' : undefined);
    if (reason !== undefined) {
      excludedRootKeys.add(bytePathKey(directory.raw));
      if (directory.path.value !== undefined) excludedRootPaths.add(directory.path.value);
      excluded.push({ path: directory.path.display, reason });
    }
  }

  const directoryPaths = new Set<string>();
  for (const directory of directories.values()) {
    if (directory.path.value !== undefined) directoryPaths.add(directory.path.value);
  }

  const nodes = new Map<string, TreeNode>();
  const includedByPath = new Map<string, IncludedRepositoryEntry>();
  let bytes = 0;
  for (const { entry, path } of parsedEntries) {
    if (hasExcludedTreeAncestor(entry.path, excludedRootKeys)) continue;
    if (path.reason !== undefined) {
      excluded.push({ path: path.display, reason: path.reason });
      if (path.value !== undefined) nodes.set(path.value, { kind: 'excluded' });
      continue;
    }
    if (entry.kind === 'directory' || path.value === undefined) continue;

    if (exclusions.has(path.value)) {
      excluded.push({ path: path.display, reason: 'excluded-path' });
      nodes.set(path.value, { kind: 'excluded' });
      continue;
    }

    if (entry.kind === 'oversized') {
      excluded.push({ path: path.display, reason: 'file-too-large' });
      nodes.set(path.value, { kind: 'excluded' });
      continue;
    }
    if (entry.kind === 'file') {
      const content = validateFile(entry.bytes);
      if ('reason' in content) {
        excluded.push({ path: path.display, reason: content.reason });
        nodes.set(path.value, { kind: 'excluded' });
        continue;
      }
      const includedFile: IncludedRepositoryFile = {
        path: path.value,
        kind: 'file',
        bytes: entry.bytes,
        text: getReadableText(content.text),
        lineCount: content.lineCount,
      };
      nodes.set(path.value, { kind: 'file', included: includedFile });
      includedByPath.set(path.value, includedFile);
      bytes += entry.bytes.length;
    } else if (entry.kind === 'symlink') {
      nodes.set(path.value, { kind: 'symlink', target: entry.target });
    } else {
      excluded.push({ path: path.display, reason: 'submodule', commit: entry.commit });
      nodes.set(path.value, { kind: 'excluded' });
    }
  }

  function resolveAlias(path: string): AliasResolution {
    const seen = new Set<string>();
    let currentPath = path;
    let hops = 0;
    let requiresDirectory = false;
    while (true) {
      if (seen.has(currentPath)) return { included: false, reason: 'alias-cycle' };
      seen.add(currentPath);
      const node = nodes.get(currentPath);
      if (node?.kind !== 'symlink') return { included: false, reason: 'alias-target-excluded' };
      if (hops >= MAX_REPOSITORY_ALIAS_HOPS) return { included: false, reason: 'alias-chain-too-long' };
      hops += 1;

      const normalized = normalizeAliasTarget(currentPath, node.target);
      if ('reason' in normalized) return { included: false, reason: normalized.reason };
      requiresDirectory ||= normalized.requiresDirectory;
      if (hasExcludedPathAncestor(normalized.path, excludedRootPaths)) {
        return { included: false, reason: 'alias-target-excluded' };
      }
      if (normalized.path.length === 0 || directoryPaths.has(normalized.path)) {
        return { included: false, reason: 'alias-to-directory' };
      }
      const targetNode = nodes.get(normalized.path);
      if (targetNode?.kind === 'file') {
        if (requiresDirectory) return { included: false, reason: 'alias-target-excluded' };
        return { included: true, targetPath: normalized.path, file: targetNode.included };
      }
      if (targetNode?.kind !== 'symlink') return { included: false, reason: 'alias-target-excluded' };
      currentPath = normalized.path;
    }
  }

  for (const { entry, path } of parsedEntries) {
    if (entry.kind !== 'symlink' || path.reason !== undefined || path.value === undefined) continue;
    if (hasExcludedTreeAncestor(entry.path, excludedRootKeys)) continue;
    const resolution = resolveAlias(path.value);
    if (!resolution.included) {
      excluded.push({ path: path.display, reason: resolution.reason });
      continue;
    }
    const alias: IncludedRepositoryAlias = {
      path: path.value,
      kind: 'alias',
      targetPath: resolution.targetPath,
      bytes: resolution.file.bytes,
      text: resolution.file.text,
      lineCount: resolution.file.lineCount,
    };
    includedByPath.set(path.value, alias);
  }

  const included: IncludedRepositoryEntry[] = [];
  for (const { entry, path } of parsedEntries) {
    if (entry.kind === 'directory' || path.value === undefined) continue;
    const result = includedByPath.get(path.value);
    if (result !== undefined) included.push(result);
  }

  const excludedByReason: Partial<Record<RepositoryExclusionReason, number>> = {};
  for (const entry of excluded) {
    excludedByReason[entry.reason] = (excludedByReason[entry.reason] ?? 0) + 1;
  }
  return {
    included,
    excluded,
    counts: { files: included.length, bytes, excluded: excluded.length },
    excludedByReason,
  };
}
