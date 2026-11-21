import { describe, expect, it } from 'vitest';
import { decideAttachmentRestore, decideAttachments, DEFAULT_ATTACHMENT_LIMITS } from './attachments';

const text = (value: string) => new TextEncoder().encode(value);
const empty = { activeBytes: 0, takenPaths: [] as string[] };

describe('decideAttachments', () => {
  it('accepts UTF-8 text whatever the extension and gives same-named files distinct stable paths', () => {
    const decision = decideAttachments([
      { name: 'note.txt', bytes: text('à') }, { name: 'note.txt', bytes: text('b') }, { name: 'dati.bin', bytes: text('\uFEFFx\r\n') }, { name: 'README', bytes: text('') },
    ], { activeBytes: 0, takenPaths: ['allegati/note.txt'] });
    expect(decision).toEqual({ kind: 'accepted', attachments: [
      expect.objectContaining({ name: 'note.txt', logicalPath: 'allegati/note (2).txt' }),
      expect.objectContaining({ name: 'note.txt', logicalPath: 'allegati/note (3).txt' }),
      expect.objectContaining({ name: 'dati.bin', logicalPath: 'allegati/dati.bin' }),
      expect.objectContaining({ name: 'README', logicalPath: 'allegati/README' }),
    ] });
  });

  it.each([
    ['binario.txt', new Uint8Array([0x61, 0x00, 0x62]), 'null_byte', /«binario\.txt» contiene byte nulli/],
    ['latin1.md', new Uint8Array([0x63, 0xe0]), 'not_utf8', /«latin1\.md» non è testo UTF-8 valido/],
    ['immagine.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), 'null_byte', /immagine\.png/],
    ['../fuga.txt', text('x'), 'invalid_name', /nome/],
    ['grande.txt', new Uint8Array(1_000_001).fill(0x61), 'file_too_large', /supera 1 MB per file/],
  ])('refuses the whole message for %s', (name, bytes, reason, message) => {
    const decision = decideAttachments([{ name: 'ok.txt', bytes: text('ok') }, { name, bytes }], empty);
    expect(decision.kind).toBe('refused');
    if (decision.kind !== 'refused') return;
    expect(decision.refusal).toMatchObject({ name, reason });
    expect(decision.refusal.message).toMatch(message);
  });

  it('accepts exactly 1 MB and ten files, refuses the eleventh file by name', () => {
    expect(decideAttachments([{ name: 'max.txt', bytes: new Uint8Array(1_000_000).fill(0x61) }], empty).kind).toBe('accepted');
    const files = Array.from({ length: 11 }, (_, index) => ({ name: `f${index + 1}.txt`, bytes: text('x') }));
    expect(decideAttachments(files.slice(0, 10), empty).kind).toBe('accepted');
    expect(decideAttachments(files, empty)).toMatchObject({ kind: 'refused', refusal: { name: 'f11.txt', reason: 'too_many_files' } });
  });

  it('counts only active project bytes against the 20 MB limit and names the file that exceeds it', () => {
    const file = { name: 'ultimo.txt', bytes: text('xy') };
    expect(decideAttachments([file], { activeBytes: DEFAULT_ATTACHMENT_LIMITS.maxActiveProjectBytes - 2, takenPaths: [] }).kind).toBe('accepted');
    const refused = decideAttachments([file], { activeBytes: DEFAULT_ATTACHMENT_LIMITS.maxActiveProjectBytes - 1, takenPaths: [] });
    expect(refused).toMatchObject({ kind: 'refused', refusal: { name: 'ultimo.txt', reason: 'project_limit' } });
    if (refused.kind === 'refused') expect(refused.refusal.message).toContain('20 MB di allegati attivi del progetto');
  });
});

describe('decideAttachmentRestore', () => {
  const DAY = 86_400_000;
  const archivedAt = new Date('2026-01-02T03:04:05.000Z');
  const limits = { maxActiveProjectBytes: 300, restoreWindowDays: 30 };
  const attachment = { status: 'archived' as const, byteSize: 160, archivedAt };
  const at = (days: number) => new Date(archivedAt.getTime() + days * DAY);

  it('restores within the window, the last instant included, and past it never', () => {
    expect(decideAttachmentRestore({ attachment, activeBytes: 0, now: at(29) }, limits)).toEqual({ kind: 'restorable' });
    expect(decideAttachmentRestore({ attachment, activeBytes: 0, now: at(30) }, limits)).toEqual({ kind: 'restorable' });
    expect(decideAttachmentRestore({ attachment, activeBytes: 0, now: new Date(at(30).getTime() + 1) }, limits)).toMatchObject({ kind: 'refused', reason: 'expired' });
    expect(decideAttachmentRestore({ attachment, activeBytes: 0, now: at(31) }, limits)).toMatchObject({ kind: 'refused', reason: 'expired' });
  });

  it('refuses when the active bytes plus the restored file exceed the project limit, accepts the exact limit', () => {
    expect(decideAttachmentRestore({ attachment, activeBytes: 140, now: at(1) }, limits)).toEqual({ kind: 'restorable' });
    expect(decideAttachmentRestore({ attachment, activeBytes: 141, now: at(1) }, limits)).toMatchObject({ kind: 'refused', reason: 'project_limit' });
  });

  it('only an archived attachment is restored, and the deadline is judged before the room', () => {
    expect(decideAttachmentRestore({ attachment: { ...attachment, status: 'active' }, activeBytes: 0, now: at(1) }, limits)).toMatchObject({ kind: 'refused', reason: 'not_archived' });
    expect(decideAttachmentRestore({ attachment: { ...attachment, status: 'deleted' }, activeBytes: 0, now: at(1) }, limits)).toMatchObject({ kind: 'refused', reason: 'not_archived' });
    expect(decideAttachmentRestore({ attachment, activeBytes: 300, now: at(40) }, limits)).toMatchObject({ kind: 'refused', reason: 'expired' });
  });

  it('names the window in the refusal message', () => {
    const refused = decideAttachmentRestore({ attachment, activeBytes: 0, now: at(31) }, limits);
    if (refused.kind === 'refused') expect(refused.message).toContain('30 giorni');
  });
});
