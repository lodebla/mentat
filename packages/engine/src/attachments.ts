const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const ATTACHMENTS_FOLDER = 'allegati';

export interface AttachmentLimits {
  readonly maxFileBytes: number;
  readonly maxFilesPerMessage: number;
  readonly maxActiveProjectBytes: number;
}

export const DEFAULT_ATTACHMENT_LIMITS: AttachmentLimits = Object.freeze({
  maxFileBytes: 1_000_000,
  maxFilesPerMessage: 10,
  maxActiveProjectBytes: 20_000_000,
});

export type AttachmentRefusalReason = 'invalid_name' | 'not_utf8' | 'null_byte' | 'file_too_large' | 'too_many_files' | 'project_limit';

export interface AttachmentRefusal {
  readonly name: string;
  readonly reason: AttachmentRefusalReason;
  readonly message: string;
}

export interface AcceptedAttachment {
  readonly name: string;
  readonly logicalPath: string;
  readonly bytes: Uint8Array;
}

export type AttachmentDecision =
  | { readonly kind: 'accepted'; readonly attachments: readonly AcceptedAttachment[] }
  | { readonly kind: 'refused'; readonly refusal: AttachmentRefusal };

function megabytes(bytes: number): string {
  return `${bytes / 1_000_000} MB`;
}

function refusal(name: string, reason: AttachmentRefusalReason, limits: AttachmentLimits): AttachmentRefusal {
  const why = {
    invalid_name: 'il nome non è un nome di file valido',
    not_utf8: 'non è testo UTF-8 valido',
    null_byte: 'contiene byte nulli',
    file_too_large: `supera ${megabytes(limits.maxFileBytes)} per file`,
    too_many_files: `supera il massimo di ${limits.maxFilesPerMessage} file per messaggio`,
    project_limit: `supera ${megabytes(limits.maxActiveProjectBytes)} di allegati attivi del progetto`,
  }[reason];
  return { name, reason, message: `Messaggio rifiutato: «${name}» ${why}.` };
}

const unsafeNameCharacters = /[/\\\p{Cc}]/u;

/** Stable, distinct path in `allegati/`: same-named files get ` (2)`, ` (3)`… before the extension. */
function logicalPath(name: string, taken: Set<string>): string {
  const dot = name.lastIndexOf('.');
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let copy = 1; ; copy++) {
    const candidate = `${ATTACHMENTS_FOLDER}/${copy === 1 ? name : `${stem} (${copy})${extension}`}`;
    if (!taken.has(candidate)) { taken.add(candidate); return candidate; }
  }
}

/**
 * Decides a whole message: every file must be valid UTF-8 text without null bytes, regardless of its
 * extension, within the per-file, per-message and active project limits. One refusal refuses all files.
 */
export function decideAttachments(
  files: readonly { readonly name: string; readonly bytes: Uint8Array }[],
  project: { readonly activeBytes: number; readonly takenPaths: readonly string[] },
  limits: AttachmentLimits = DEFAULT_ATTACHMENT_LIMITS,
): AttachmentDecision {
  if (files.length > limits.maxFilesPerMessage) {
    return { kind: 'refused', refusal: refusal(files[limits.maxFilesPerMessage]!.name, 'too_many_files', limits) };
  }
  let activeBytes = project.activeBytes;
  for (const file of files) {
    const validName = file.name.length > 0 && new TextEncoder().encode(file.name).byteLength <= 255 && file.name !== '.' && file.name !== '..'
      && !unsafeNameCharacters.test(file.name) && file.name.trim() === file.name;
    if (!validName) return { kind: 'refused', refusal: refusal(file.name, 'invalid_name', limits) };
    if (file.bytes.byteLength > limits.maxFileBytes) return { kind: 'refused', refusal: refusal(file.name, 'file_too_large', limits) };
    if (file.bytes.includes(0)) return { kind: 'refused', refusal: refusal(file.name, 'null_byte', limits) };
    try { utf8Decoder.decode(file.bytes); } catch { return { kind: 'refused', refusal: refusal(file.name, 'not_utf8', limits) }; }
    activeBytes += file.bytes.byteLength;
    if (activeBytes > limits.maxActiveProjectBytes) return { kind: 'refused', refusal: refusal(file.name, 'project_limit', limits) };
  }
  const taken = new Set(project.takenPaths);
  return { kind: 'accepted', attachments: files.map((file) => ({ name: file.name, logicalPath: logicalPath(file.name, taken), bytes: file.bytes })) };
}

export interface AttachmentRestoreLimits {
  readonly maxActiveProjectBytes: number;
  /** Days after the archiving in which the same attachment can still come back (the instant of the deadline included). */
  readonly restoreWindowDays: number;
}

export const DEFAULT_RESTORE_WINDOW_DAYS = 30;

export type AttachmentRestoreDecision =
  | { readonly kind: 'restorable' }
  | { readonly kind: 'refused'; readonly reason: 'not_archived' | 'deleted' | 'expired' | 'project_limit'; readonly message: string };

const DAY_MS = 86_400_000;

/**
 * Whether an archived attachment may come back as an active source: only while archived, only within the window from the archiving, and only
 * if the active bytes of the project plus its own stay within the limit. The deadline is judged before the room: past it, no space brings it back.
 */
export function decideAttachmentRestore(
  input: { readonly attachment: { readonly status: 'active' | 'archived' | 'deleted'; readonly byteSize: number; readonly archivedAt: Date | null }; readonly activeBytes: number; readonly now: Date },
  limits: AttachmentRestoreLimits,
): AttachmentRestoreDecision {
  const { attachment } = input;
  if (attachment.status === 'deleted') return { kind: 'refused', reason: 'deleted', message: 'Il file è stato cancellato definitivamente: non può essere ripristinato.' };
  if (attachment.status !== 'archived' || attachment.archivedAt === null) return { kind: 'refused', reason: 'not_archived', message: 'Solo un allegato archiviato può essere ripristinato.' };
  if (input.now.getTime() > attachment.archivedAt.getTime() + limits.restoreWindowDays * DAY_MS) {
    return { kind: 'refused', reason: 'expired', message: `Sono passati più di ${limits.restoreWindowDays} giorni dall’archiviazione: il file non può più essere ripristinato.` };
  }
  if (input.activeBytes + attachment.byteSize > limits.maxActiveProjectBytes) {
    return { kind: 'refused', reason: 'project_limit', message: `Il ripristino supererebbe ${megabytes(limits.maxActiveProjectBytes)} di allegati attivi del progetto: archivia un altro file e riprova.` };
  }
  return { kind: 'restorable' };
}
