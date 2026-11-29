import { describe, expect, it } from 'vitest';
import { compareRepositoryCodeRef, importRepositoryContent, validateRepositoryCodeRef } from './index.js';

const encoder = new TextEncoder();
const file = (path: string, text: string) => ({
  path: encoder.encode(path),
  kind: 'file' as const,
  bytes: encoder.encode(text),
});

describe('validateRepositoryCodeRef', () => {
  it('distinguishes included files, nonempty folders, excluded paths, and missing paths', () => {
    const snapshot = importRepositoryContent([
      file('README.md', '\uFEFFfirst\r\nsecond\r\n'),
      file('src/main.ts', 'export const answer = 42;'),
      file('dist/hidden.ts', 'not imported'),
      file('binary.dat', '\u0000'),
    ]);

    expect(validateRepositoryCodeRef(snapshot, { path: 'README.md' })).toMatchObject({
      status: 'valid',
      kind: 'file',
    });
    expect(validateRepositoryCodeRef(snapshot, { path: 'src' })).toMatchObject({
      status: 'valid',
      kind: 'directory',
    });
    expect(validateRepositoryCodeRef(snapshot, { path: 'dist/hidden.ts' })).toMatchObject({
      status: 'excluded',
      reason: 'excluded-directory',
    });
    expect(validateRepositoryCodeRef(snapshot, { path: 'binary.dat' })).toMatchObject({
      status: 'excluded',
      reason: 'binary',
    });
    expect(validateRepositoryCodeRef(snapshot, { path: 'readme.md' })).toMatchObject({ status: 'not-found' });
  });

  it('uses imported line counts and rejects ranges on folders or outside a file', () => {
    const snapshot = importRepositoryContent([
      file('README.md', '\uFEFFfirst\r\nsecond\r\n'),
      file('src/main.ts', 'export const answer = 42;'),
    ]);

    expect(validateRepositoryCodeRef(snapshot, { path: 'README.md', startLine: 3, endLine: 3 })).toMatchObject({
      status: 'valid',
      kind: 'file',
    });
    expect(validateRepositoryCodeRef(snapshot, { path: 'README.md', startLine: 4, endLine: 4 })).toMatchObject({
      status: 'invalid-range',
      reason: 'out-of-bounds',
      lineCount: 3,
    });
    expect(validateRepositoryCodeRef(snapshot, { path: 'src', startLine: 1 })).toMatchObject({
      status: 'invalid-range',
      reason: 'directory',
    });
  });
  it('validates alias lines against their destination while preserving the cited alias path', () => {
    const snapshot = importRepositoryContent([
      { path: encoder.encode('source.ts'), kind: 'file', bytes: encoder.encode('first\nsecond') },
      {
        path: encoder.encode('alias.ts'),
        kind: 'symlink',
        target: encoder.encode('source.ts'),
      },
    ]);
    const reference = { path: 'alias.ts', startLine: 2, endLine: 2 };

    expect(validateRepositoryCodeRef(snapshot, reference)).toEqual({
      status: 'valid',
      reference,
      kind: 'file',
      targetPath: 'source.ts',
    });
  });

  it('returns an exclusion reason without exposing excluded content', () => {
    const snapshot = importRepositoryContent([
      { path: encoder.encode('hidden.dat'), kind: 'file', bytes: encoder.encode('\u0000private bytes') },
    ]);

    const validation = validateRepositoryCodeRef(snapshot, { path: 'hidden.dat' });

    expect(validation).toMatchObject({ status: 'excluded', reason: 'binary' });
    expect(validation).not.toHaveProperty('text');
    expect(validation).not.toHaveProperty('bytes');
  });
});

describe('compareRepositoryCodeRef', () => {
  it('keeps identical file references valid and detects content changes without line ranges', () => {
    const previous = importRepositoryContent([file('src/main.ts', 'const answer = 42;')]);
    const identical = importRepositoryContent([file('src/main.ts', 'const answer = 42;')]);
    const changed = importRepositoryContent([file('src/main.ts', 'const answer = 43;')]);
    const reference = { path: 'src/main.ts' };

    expect(compareRepositoryCodeRef(previous, identical, reference)).toEqual({ status: 'valid', reference });
    expect(compareRepositoryCodeRef(previous, changed, reference)).toEqual({ status: 'changed', reference });
  });

  it('keeps a ranged reference valid in an unchanged file even if the same line already occurred twice', () => {
    const entry = file('src/main.ts', 'repeat\nrepeat\n');
    const previous = importRepositoryContent([entry, file('src/excluded.ts', 'excluded')]);
    const current = importRepositoryContent([entry, file('src/excluded.ts', 'excluded')], { excludedPaths: ['src/excluded.ts'] });
    const reference = { path: 'src/main.ts', startLine: 2, endLine: 2 };
    expect(compareRepositoryCodeRef(previous, current, reference)).toEqual({ status: 'valid', reference });
  });
  it('moves a unique cited line sequence and tolerates a final carriage return', () => {
    const previous = importRepositoryContent([file('module.ts', 'before\nquoted line\r')]);
    const current = importRepositoryContent([file('module.ts', 'added\nbefore\nquoted line')]);
    const reference = { path: 'module.ts', startLine: 2, endLine: 2 };

    expect(compareRepositoryCodeRef(previous, current, reference)).toEqual({
      status: 'moved',
      reference,
      updatedReference: { path: 'module.ts', startLine: 3, endLine: 3 },
    });
  });

  it('finds cited lines moved earlier even if the old line number no longer exists', () => {
    const previous = importRepositoryContent([file('src/a.ts', 'one\ntwo\ntarget\n')]);
    const next = importRepositoryContent([file('src/a.ts', 'target\n')]);
    expect(compareRepositoryCodeRef(previous, next, { path: 'src/a.ts', startLine: 3, endLine: 3 }))
      .toMatchObject({ status: 'moved', updatedReference: { path: 'src/a.ts', startLine: 1, endLine: 1 } });
  });

  it('does not interpret an existing duplicate as a renamed file', () => {
    const previous = importRepositoryContent([file('src/old.ts', 'same\n'), file('src/existing.ts', 'same\n')]);
    const next = importRepositoryContent([file('src/existing.ts', 'same\n')]);
    expect(compareRepositoryCodeRef(previous, next, { path: 'src/old.ts' })).toMatchObject({ status: 'deleted' });
    const renamed = importRepositoryContent([file('src/new.ts', 'same\n'), file('src/existing.ts', 'same\n')]);
    expect(compareRepositoryCodeRef(previous, renamed, { path: 'src/old.ts' }))
      .toMatchObject({ status: 'renamed', updatedReference: { path: 'src/new.ts' } });
  });

  it('marks missing or repeated line sequences changed without choosing a nearby occurrence', () => {
    const previous = importRepositoryContent([file('module.ts', 'start\nneedle\nend')]);
    const repeated = importRepositoryContent([file('module.ts', 'needle\nstart\nneedle\nend')]);
    const missing = importRepositoryContent([file('module.ts', 'start\nreplacement\nend')]);
    const reference = { path: 'module.ts', startLine: 2, endLine: 2 };

    expect(compareRepositoryCodeRef(previous, repeated, reference)).toEqual({ status: 'changed', reference });
    expect(compareRepositoryCodeRef(previous, missing, reference)).toEqual({ status: 'changed', reference });
  });
  it('renames a vanished file only when its identical content has one new path', () => {
    const previous = importRepositoryContent([file('src/old.ts', 'export const answer = 42;')]);
    const renamed = importRepositoryContent([file('src/new.ts', 'export const answer = 42;')]);
    const reference = { path: 'src/old.ts', startLine: 1, endLine: 1 };

    expect(compareRepositoryCodeRef(previous, renamed, reference)).toEqual({
      status: 'renamed',
      reference,
      updatedReference: { ...reference, path: 'src/new.ts' },
    });
  });

  it('does not infer renames when the old path remains, content is ambiguous, or no copy exists', () => {
    const previous = importRepositoryContent([file('old.ts', 'original')]);
    const absent = importRepositoryContent([file('other.ts', 'different')]);
    const ambiguous = importRepositoryContent([file('first.ts', 'original'), file('second.ts', 'original')]);
    const oldPathStillExists = importRepositoryContent([
      file('old.ts', 'changed'),
      file('new.ts', 'original'),
    ]);
    const excluded = importRepositoryContent([
      file('old.ts', '\u0000'),
      file('new.ts', 'original'),
    ]);
    const reference = { path: 'old.ts' };

    expect(compareRepositoryCodeRef(previous, absent, reference)).toEqual({ status: 'deleted', reference });
    expect(compareRepositoryCodeRef(previous, ambiguous, reference)).toEqual({ status: 'deleted', reference });
    expect(compareRepositoryCodeRef(previous, oldPathStillExists, reference)).toEqual({ status: 'changed', reference });
    expect(compareRepositoryCodeRef(previous, excluded, reference)).toEqual({
      status: 'deleted',
      reference,
      reason: 'binary',
    });
  });
  it('keeps folder references valid while any included file remains', () => {
    const previous = importRepositoryContent([
      file('src/first.ts', 'first'),
      file('src/second.ts', 'second'),
    ]);
    const oneFileLeft = importRepositoryContent([file('src/second.ts', 'second')]);
    const folderGone = importRepositoryContent([file('other.ts', 'other')]);
    const reference = { path: 'src' };

    expect(compareRepositoryCodeRef(previous, oneFileLeft, reference)).toEqual({ status: 'valid', reference });
    expect(compareRepositoryCodeRef(previous, folderGone, reference)).toEqual({ status: 'deleted', reference });
  });

  it('reports alias line moves on the alias path and never renames a missing alias', () => {
    const previous = importRepositoryContent([
      file('source.ts', 'before\nquoted'),
      { path: encoder.encode('link.ts'), kind: 'symlink', target: encoder.encode('source.ts') },
    ]);
    const moved = importRepositoryContent([
      file('source.ts', 'added\nbefore\nquoted'),
      { path: encoder.encode('link.ts'), kind: 'symlink', target: encoder.encode('source.ts') },
    ]);
    const retargeted = importRepositoryContent([
      file('source.ts', 'quoted'),
      file('other.ts', 'quoted'),
      { path: encoder.encode('link.ts'), kind: 'symlink', target: encoder.encode('other.ts') },
    ]);
    const missing = importRepositoryContent([file('source.ts', 'before\nquoted')]);
    const reference = { path: 'link.ts', startLine: 2, endLine: 2 };

    expect(compareRepositoryCodeRef(previous, moved, reference)).toEqual({
      status: 'moved',
      reference,
      updatedReference: { path: 'link.ts', startLine: 3, endLine: 3 },
    });
    expect(compareRepositoryCodeRef(previous, retargeted, reference)).toEqual({ status: 'changed', reference });
    expect(compareRepositoryCodeRef(previous, missing, reference)).toEqual({ status: 'deleted', reference });
  });
  it('uses file boundaries for omitted interval endpoints', () => {
    const previous = importRepositoryContent([file('module.ts', 'first\nsecond')]);
    const prefixed = importRepositoryContent([file('module.ts', 'added\nfirst\nsecond')]);
    const appended = importRepositoryContent([file('module.ts', 'first\nsecond\nextra')]);
    const prefixReference = { path: 'module.ts', endLine: 2 };
    const suffixReference = { path: 'module.ts', startLine: 2 };

    expect(compareRepositoryCodeRef(previous, prefixed, prefixReference)).toEqual({
      status: 'moved',
      reference: prefixReference,
      updatedReference: { path: 'module.ts', startLine: 2, endLine: 3 },
    });
    expect(compareRepositoryCodeRef(previous, appended, suffixReference)).toEqual({
      status: 'changed',
      reference: suffixReference,
    });
  });
});
