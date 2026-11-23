import type {
  IncludedRepositoryAlias,
  IncludedRepositoryFile,
  RepositoryContentImportResult,
  RepositoryExclusionReason,
} from './repository-content.js';

/** A repository path with an optional one-based, inclusive line interval. */
export interface CodeRef {
  readonly path: string;
  /** Defaults to line 1 when either endpoint is supplied. */
  readonly startLine?: number;
  /** Defaults to the final line when either endpoint is supplied. */
  readonly endLine?: number;
}

export type CodeRefValidation =
  | { status: 'valid'; reference: CodeRef; kind: 'file' | 'directory'; targetPath?: string }
  | { status: 'excluded'; reference: CodeRef; reason: RepositoryExclusionReason }
  | { status: 'not-found'; reference: CodeRef }
  | {
      status: 'invalid-range';
      reference: CodeRef;
      reason: 'directory' | 'invalid-range' | 'out-of-bounds';
      lineCount?: number;
    };

type ReferenceEntry = (
  | Omit<IncludedRepositoryFile, 'bytes'>
  | Omit<IncludedRepositoryAlias, 'bytes'>
) & { bytes: Uint8Array | null };

/** Keeps all paths for lookup; null bytes mean that a file's content was not loaded. */
export type RepositoryReferenceSnapshot = Pick<RepositoryContentImportResult, 'excluded'> & { readonly included: readonly ReferenceEntry[] };

type ResolvedCodeRef =
  | { kind: 'file'; entry: ReferenceEntry }
  | { kind: 'directory' }
  | { kind: 'excluded'; reason: RepositoryExclusionReason }
  | { kind: 'not-found' };

function findExcludedPath(
  snapshot: RepositoryReferenceSnapshot,
  path: string,
): RepositoryExclusionReason | undefined {
  let matchingPathLength = -1;
  let matchingReason: RepositoryExclusionReason | undefined;
  for (const excluded of snapshot.excluded) {
    if (
      (path === excluded.path || path.startsWith(`${excluded.path}/`)) &&
      excluded.path.length > matchingPathLength
    ) {
      matchingPathLength = excluded.path.length;
      matchingReason = excluded.reason;
    }
  }
  return matchingReason;
}

function resolveCodeRef(snapshot: RepositoryReferenceSnapshot, path: string): ResolvedCodeRef {
  const excludedReason = findExcludedPath(snapshot, path);
  if (excludedReason !== undefined) return { kind: 'excluded', reason: excludedReason };

  const entry = snapshot.included.find((candidate) => candidate.path === path);
  if (entry !== undefined) return { kind: 'file', entry };

  const directoryPrefix = path.length === 0 ? '' : `${path}/`;
  if (snapshot.included.some((candidate) => candidate.path.startsWith(directoryPrefix))) {
    return { kind: 'directory' };
  }
  return { kind: 'not-found' };
}

function hasLineRange(reference: CodeRef): boolean {
  return reference.startLine !== undefined || reference.endLine !== undefined;
}

function isPositiveInteger(value: number | undefined): value is number {
  return value !== undefined && Number.isInteger(value) && value > 0;
}

export function validateRepositoryCodeRef(
  snapshot: RepositoryReferenceSnapshot,
  reference: CodeRef,
): CodeRefValidation {
  const resolved = resolveCodeRef(snapshot, reference.path);
  if (resolved.kind === 'excluded') {
    return { status: 'excluded', reference, reason: resolved.reason };
  }
  if (resolved.kind === 'not-found') return { status: 'not-found', reference };

  if (hasLineRange(reference)) {
    if (resolved.kind === 'directory') {
      return { status: 'invalid-range', reference, reason: 'directory' };
    }
    const { startLine, endLine } = reference;
    if (
      (startLine !== undefined && !isPositiveInteger(startLine)) ||
      (endLine !== undefined && !isPositiveInteger(endLine)) ||
      (startLine !== undefined && endLine !== undefined && startLine > endLine)
    ) {
      return { status: 'invalid-range', reference, reason: 'invalid-range' };
    }
    if (
      (startLine !== undefined && startLine > resolved.entry.lineCount) ||
      (endLine !== undefined && endLine > resolved.entry.lineCount)
    ) {
      return {
        status: 'invalid-range',
        reference,
        reason: 'out-of-bounds',
        lineCount: resolved.entry.lineCount,
      };
    }
  }

  if (resolved.kind === 'directory') return { status: 'valid', reference, kind: 'directory' };
  if (resolved.entry.kind === 'alias') {
    return { status: 'valid', reference, kind: 'file', targetPath: resolved.entry.targetPath };
  }
  return { status: 'valid', reference, kind: 'file' };
}

export type CodeRefComparison =
  | { status: 'valid'; reference: CodeRef }
  | { status: 'moved' | 'renamed'; reference: CodeRef; updatedReference: CodeRef }
  | { status: 'changed'; reference: CodeRef }
  | { status: 'deleted'; reference: CodeRef; reason?: RepositoryExclusionReason };

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function lineRangeText(text: string, startLine: number, endLine: number): string {
  let currentLine = 1;
  let startOffset = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\n') continue;
    currentLine += 1;
    if (currentLine === startLine) startOffset = index + 1;
    if (currentLine === endLine + 1) return text.slice(startOffset, index);
  }
  return text.slice(startOffset);
}

function findUniqueLineSequence(text: string, sequence: string): number | undefined {
  let matchLine: number | undefined;
  if (sequence.length === 0) {
    let lineNumber = 1;
    for (let index = 0; index <= text.length; index += 1) {
      if (index > 0 && text[index - 1] === '\n') lineNumber += 1;
      if (index > 0 && text[index - 1] !== '\n') continue;
      if (index < text.length && text[index] !== '\n') continue;
      if (matchLine !== undefined) return undefined;
      matchLine = lineNumber;
    }
    return matchLine;
  }

  let searchFrom = 0;
  while (searchFrom <= text.length) {
    const index = text.indexOf(sequence, searchFrom);
    if (index === -1) break;
    const end = index + sequence.length;
    if ((index === 0 || text[index - 1] === '\n') && (end === text.length || text[end] === '\n')) {
      if (matchLine !== undefined) return undefined;
      let lineNumber = 1;
      for (let position = 0; position < index; position += 1) {
        if (text[position] === '\n') lineNumber += 1;
      }
      matchLine = lineNumber;
    }
    searchFrom = index + 1;
  }
  return matchLine;
}

function findRenamedPath(
  previousEntry: ReferenceEntry,
  previousSnapshot: RepositoryReferenceSnapshot,
  currentSnapshot: RepositoryReferenceSnapshot,
): string | undefined {
  if (previousEntry.kind !== 'file' || previousEntry.bytes === null) return undefined;
  let matchingPath: string | undefined;
  for (const candidate of currentSnapshot.included) {
    if (candidate.kind !== 'file' || candidate.bytes === null || !sameBytes(previousEntry.bytes, candidate.bytes)
      || previousSnapshot.included.some(({ path }) => path === candidate.path)) continue;
    if (matchingPath !== undefined) return undefined;
    matchingPath = candidate.path;
  }
  return matchingPath;
}

export function compareRepositoryCodeRef(
  previousSnapshot: RepositoryReferenceSnapshot,
  currentSnapshot: RepositoryReferenceSnapshot,
  reference: CodeRef,
): CodeRefComparison {
  const previousValidation = validateRepositoryCodeRef(previousSnapshot, reference);
  if (previousValidation.status !== 'valid') return { status: 'changed', reference };

  const currentValidation = validateRepositoryCodeRef(currentSnapshot, reference);
  if (currentValidation.status === 'excluded') {
    return { status: 'deleted', reference, reason: currentValidation.reason };
  }
  if (currentValidation.status === 'not-found') {
    const previous = resolveCodeRef(previousSnapshot, reference.path);
    if (previous.kind !== 'file') return { status: 'deleted', reference };
    const renamedPath = findRenamedPath(previous.entry, previousSnapshot, currentSnapshot);
    if (renamedPath === undefined) return { status: 'deleted', reference };
    return {
      status: 'renamed',
      reference,
      updatedReference: { ...reference, path: renamedPath },
    };
  }
  if (currentValidation.status === 'valid') {
    if (previousValidation.kind !== currentValidation.kind) return { status: 'changed', reference };
    if (previousValidation.kind === 'directory') return { status: 'valid', reference };
  } else if (currentValidation.status !== 'invalid-range' || currentValidation.reason !== 'out-of-bounds') {
    return { status: 'changed', reference };
  }

  const previous = resolveCodeRef(previousSnapshot, reference.path);
  const current = resolveCodeRef(currentSnapshot, reference.path);
  if (previous.kind !== 'file' || current.kind !== 'file') return { status: 'changed', reference };
  if (previous.entry.kind === 'alias' && current.entry.kind === 'alias') {
    if (previous.entry.targetPath !== current.entry.targetPath) return { status: 'changed', reference };
  } else if (previous.entry.kind !== current.entry.kind) {
    return { status: 'changed', reference };
  }

  if (previous.entry.bytes === null || current.entry.bytes === null) return { status: 'changed', reference };
  if (sameBytes(previous.entry.bytes, current.entry.bytes)) return { status: 'valid', reference };
  if (!hasLineRange(reference)) return { status: 'changed', reference };

  const startLine = reference.startLine ?? 1;
  const endLine = reference.endLine ?? previous.entry.lineCount;
  const previousRange = lineRangeText(previous.entry.text, startLine, endLine);
  const matchLine = findUniqueLineSequence(current.entry.text, previousRange);
  if (matchLine === undefined) return { status: 'changed', reference };
  if (matchLine === startLine) {
    const currentEndLine = reference.endLine ?? current.entry.lineCount;
    const currentRange = lineRangeText(current.entry.text, startLine, currentEndLine);
    return currentRange === previousRange
      ? { status: 'valid', reference }
      : { status: 'changed', reference };
  }

  const rangeLineCount = endLine - startLine + 1;
  return {
    status: 'moved',
    reference,
    updatedReference: {
      path: reference.path,
      startLine: matchLine,
      endLine: matchLine + rangeLineCount - 1,
    },
  };
}
