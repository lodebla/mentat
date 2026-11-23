import { describe, expect, it } from 'vitest';
import { MAX_REPOSITORY_FILE_BYTES, importRepositoryContent } from './index.js';

const encoder = new TextEncoder();
const pathBytes = (path: string) => encoder.encode(path);
const symlink = (path: string, target: string) => ({
  path: pathBytes(path),
  kind: 'symlink' as const,
  target: pathBytes(target),
});

describe('importRepositoryContent', () => {
  it('keeps valid UTF-8 bytes unchanged and derives clean readable text', () => {
    const bytes = encoder.encode('\uFEFFfirst\r\nsecond\r\n');
    const result = importRepositoryContent([
      { path: pathBytes('README'), kind: 'file', bytes },
      { path: pathBytes('src/main.ts'), kind: 'file', bytes: encoder.encode('const answer = 42;') },
      { path: pathBytes('.env'), kind: 'file', bytes: encoder.encode('TOKEN=committed-secret') },
    ]);

    expect(result.included.map(({ path, kind, text, lineCount }) => ({ path, kind, text, lineCount }))).toEqual([
      { path: 'README', kind: 'file', text: 'first\nsecond\n', lineCount: 3 },
      { path: 'src/main.ts', kind: 'file', text: 'const answer = 42;', lineCount: 1 },
      { path: '.env', kind: 'file', text: 'TOKEN=committed-secret', lineCount: 1 },
    ]);
    expect(result.included[0]?.bytes).toBe(bytes);
    expect(result.counts).toEqual({ files: 3, bytes: 58, excluded: 0 });
  });
  it('excludes binaries, oversized and non-UTF-8 content, LFS pointers, and submodules distinctly', () => {
    const result = importRepositoryContent([
      { path: pathBytes('looks-like-text.txt'), kind: 'file', bytes: new Uint8Array([0x41, 0, 0x42]) },
      {
        path: pathBytes('too-large.txt'),
        kind: 'file',
        bytes: new Uint8Array(MAX_REPOSITORY_FILE_BYTES + 1),
      },
      { path: pathBytes('filtered-large-file.txt'), kind: 'oversized' },
      { path: pathBytes('source.js'), kind: 'file', bytes: new Uint8Array([0xc3, 0x28]) },
      {
        path: pathBytes('pointer.dat'),
        kind: 'file',
        bytes: encoder.encode('version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 3\n'),
      },
      { path: pathBytes('library'), kind: 'submodule', commit: 'a1b2c3d4' },
    ]);

    expect(result.included).toEqual([]);
    expect(result.excluded).toEqual([
      { path: 'looks-like-text.txt', reason: 'binary' },
      { path: 'too-large.txt', reason: 'file-too-large' },
      { path: 'filtered-large-file.txt', reason: 'file-too-large' },
      { path: 'source.js', reason: 'non-utf8-content' },
      { path: 'pointer.dat', reason: 'lfs-pointer-not-downloaded' },
      { path: 'library', reason: 'submodule', commit: 'a1b2c3d4' },
    ]);
    expect(result.excludedByReason).toEqual({
      binary: 1,
      'file-too-large': 2,
      'non-utf8-content': 1,
      'lfs-pointer-not-downloaded': 1,
      submodule: 1,
    });
    expect(result.counts).toEqual({ files: 0, bytes: 0, excluded: 6 });
  });

  it('accepts a file exactly at the one-megabyte boundary', () => {
    const bytes = new Uint8Array(MAX_REPOSITORY_FILE_BYTES).fill(0x61);
    const result = importRepositoryContent([{ path: pathBytes('limit.txt'), kind: 'file', bytes }]);

    expect(result.included).toHaveLength(1);
    expect(result.included[0]?.bytes).toBe(bytes);
    expect(result.counts).toEqual({ files: 1, bytes: MAX_REPOSITORY_FILE_BYTES, excluded: 0 });
  });
  it('rejects unsafe names, preserves case-distinct paths, and excludes default folders once', () => {
    const result = importRepositoryContent([
      { path: new Uint8Array([0x62, 0xff, 0x61]), kind: 'file', bytes: encoder.encode('bad name') },
      { path: pathBytes('control/unsafe\u007fname'), kind: 'file', bytes: encoder.encode('unsafe name') },
      { path: pathBytes('src/../outside.ts'), kind: 'file', bytes: encoder.encode('outside') },
      { path: pathBytes('.GiT/config'), kind: 'file', bytes: encoder.encode('git internals') },
      { path: pathBytes('node_modules/pkg/index.js'), kind: 'file', bytes: encoder.encode('dependency') },
      { path: pathBytes('src/dist/generated.js'), kind: 'file', bytes: encoder.encode('generated') },
      { path: pathBytes('vendor/lib/source.c'), kind: 'file', bytes: encoder.encode('vendor') },
      { path: pathBytes('File.ts'), kind: 'file', bytes: encoder.encode('upper') },
      { path: pathBytes('file.ts'), kind: 'file', bytes: encoder.encode('lower') },
      { path: pathBytes('.env'), kind: 'file', bytes: encoder.encode('committed secret') },
    ]);

    expect(result.included.map(({ path }) => path)).toEqual(['File.ts', 'file.ts', '.env']);
    expect(result.excluded).toEqual(
      expect.arrayContaining([
        { path: 'b\\xffa', reason: 'non-utf8-path' },
        { path: 'control/unsafe\\u007fname', reason: 'control-character-path' },
        { path: 'src/..', reason: 'anomalous-path' },
        { path: '.GiT', reason: 'git-internal-path' },
        { path: 'node_modules', reason: 'excluded-directory' },
        { path: 'src/dist', reason: 'excluded-directory' },
        { path: 'vendor', reason: 'excluded-directory' },
      ]),
    );
    expect(result.counts).toEqual({ files: 3, bytes: 26, excluded: 7 });
  });

  it('lets a custom exclusion list replace the initial folder defaults', () => {
    const result = importRepositoryContent(
      [
        { path: pathBytes('node_modules/kept.js'), kind: 'file', bytes: encoder.encode('included') },
        { path: pathBytes('src/private/hidden.js'), kind: 'file', bytes: encoder.encode('excluded') },
      ],
      { excludedPaths: ['src/private'] },
    );

    expect(result.included.map(({ path }) => path)).toEqual(['node_modules/kept.js']);
    expect(result.excluded).toEqual([{ path: 'src/private', reason: 'excluded-directory' }]);
    expect(result.counts).toEqual({ files: 1, bytes: 8, excluded: 1 });
  });

  it('excludes an exact file and its aliases without excluding files with the same basename elsewhere', () => {
    const text = (path: string) => ({ path: pathBytes(path), kind: 'file' as const, bytes: encoder.encode(path) });
    const result = importRepositoryContent([
      text('src/one.ts'), text('other/one.ts'), symlink('src/link.ts', './one.ts'),
    ], { excludedPaths: ['src/one.ts'] });
    expect(result.included.map(({ path }) => path)).toEqual(['other/one.ts']);
    expect(result.excluded).toEqual(expect.arrayContaining([
      { path: 'src/one.ts', reason: 'excluded-path' },
      { path: 'src/link.ts', reason: 'alias-target-excluded' },
    ]));
    expect(result.counts.excluded).toBe(2);
  });
  it('resolves only in-repository file aliases and reports excluded targets precisely', () => {
    const bytes = encoder.encode('one\r\ntwo\r');
    const result = importRepositoryContent([
      { path: pathBytes('source.txt'), kind: 'file', bytes },
      symlink('first', 'dir/../source.txt'),
      symlink('nested/next', '../first'),
      { path: pathBytes('folder/content.txt'), kind: 'file', bytes: encoder.encode('content') },
      symlink('to-folder', 'folder'),
      symlink('to-folder-with-trailing-slash', 'folder/'),
      symlink('empty-target-component', 'folder//content.txt'),
      symlink('through-reserved-git', '.GiT/../source.txt'),
      symlink('absolute', '/source.txt'),
      symlink('outside', '../source.txt'),
      symlink('missing', 'absent.txt'),
      { path: pathBytes('dist/generated.js'), kind: 'file', bytes: encoder.encode('not included') },
      symlink('excluded', 'dist/generated.js'),
      symlink('dist/alias-to-source', 'source.txt'),
      symlink('cycle-a', 'cycle-b'),
      symlink('cycle-b', 'cycle-a'),
    ]);

    expect(result.included.map(({ path, kind, ...entry }) => ({
      path,
      kind,
      targetPath: 'targetPath' in entry ? entry.targetPath : undefined,
      text: entry.text,
      lineCount: entry.lineCount,
    }))).toEqual([
      { path: 'source.txt', kind: 'file', targetPath: undefined, text: 'one\ntwo', lineCount: 2 },
      { path: 'first', kind: 'alias', targetPath: 'source.txt', text: 'one\ntwo', lineCount: 2 },
      { path: 'nested/next', kind: 'alias', targetPath: 'source.txt', text: 'one\ntwo', lineCount: 2 },
      { path: 'folder/content.txt', kind: 'file', targetPath: undefined, text: 'content', lineCount: 1 },
    ]);
    expect(result.included[0]?.bytes).toBe(bytes);
    expect(result.included[1]?.bytes).toBe(bytes);
    expect(result.excluded).toEqual(
      expect.arrayContaining([
        { path: 'dist', reason: 'excluded-directory' },
        { path: 'to-folder', reason: 'alias-to-directory' },
        { path: 'to-folder-with-trailing-slash', reason: 'alias-to-directory' },
        { path: 'empty-target-component', reason: 'alias-target-excluded' },
        { path: 'through-reserved-git', reason: 'alias-target-excluded' },
        { path: 'absolute', reason: 'alias-outside-repository' },
        { path: 'outside', reason: 'alias-outside-repository' },
        { path: 'missing', reason: 'alias-target-excluded' },
        { path: 'excluded', reason: 'alias-target-excluded' },
        { path: 'cycle-a', reason: 'alias-cycle' },
        { path: 'cycle-b', reason: 'alias-cycle' },
      ]),
    );
    expect(result.counts).toEqual({ files: 4, bytes: bytes.length + 7, excluded: 11 });
  });

  it('allows eight alias hops, rejects nine, and counts aliases as zero bytes', () => {
    const bytes = encoder.encode('target');
    const eightLinks = Array.from({ length: 8 }, (_, index) =>
      symlink(`eight-${index}`, index === 7 ? 'target.txt' : `eight-${index + 1}`),
    );
    const nineLinks = Array.from({ length: 9 }, (_, index) =>
      symlink(`nine-${index}`, index === 8 ? 'target.txt' : `nine-${index + 1}`),
    );
    const result = importRepositoryContent([
      { path: pathBytes('target.txt'), kind: 'file', bytes },
      ...eightLinks,
      ...nineLinks,
    ]);

    expect(result.included.map(({ path }) => path)).toContain('eight-0');
    expect(result.included.map(({ path }) => path)).toContain('eight-7');
    expect(result.included.map(({ path }) => path)).not.toContain('nine-0');
    expect(result.excluded).toEqual([{ path: 'nine-0', reason: 'alias-chain-too-long' }]);
    expect(result.counts).toEqual({ files: 17, bytes: 6, excluded: 1 });
  });
});
