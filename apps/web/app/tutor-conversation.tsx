'use client';

import { useComposer } from './use-composer';
import { Fragment, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { draftKeys } from './draft-keys';
import { EXERCISE_REQUEST_MESSAGE, HINT_REQUEST_MESSAGE, isCriticFocus, type Conversation, type NotebookPassage, type ProjectSnapshot, type ProviderDisclosure, type RetryTutorRequest, type SendTutorMessageRequest, type StopTutorRequest } from '@mentat/contract';
import { StudyCoachButton } from './study-coach';
import { roleLabel, useTeachBack } from './teach-back-dialog';
import { ArtifactLibraryButton } from './artifact-library';
import type { VerificationRequest } from './verify-concept-dialog';
import { currentContext, verificationEntry, type VerifyAnchor } from './verify-concept';
import { CapstoneDialog } from './capstone-dialog';
import { useSpontaneousRecall } from './spontaneous-recall-dialog';
import { WaitingPracticePanel } from './waiting-practice';
import { chatExercise } from './practice-request';
import { PracticePicker } from './practice-picker';
import { PracticeNotice, type StudyPracticeActions } from './study-practice';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { providerBusyNotice, type ProvisionalDisplay } from './provisional-state';
import { ExercisePanel } from './exercise-panel';
import { EntryArtifacts } from './tutor-block';
import { PrepareCodeQuestion } from './coding-block';
import { ArtifactSession, ArtifactsReadOnly } from './artifact-read-only';
import { CodeCitations } from './code-citations';
import { CommandPanel, commandOptionId, FailedCommand, RephraseControl, RephrasedFrom } from './rephrase-control';
import { cancelledDraft, canRephrase, commandDraft, commandTarget, foreignQuestion, isolatedOf, isVerificationDraft, literalTopic, parseDraft, rephraseCommand, STUDY_REQUEST, studyEntry, studyOf, type RephraseCommand, type TutorCommand } from './tutor-commands';
import { currentRephrase, studyPoint, useRephrases } from './pending-rephrase';
import { ExampleGuide } from './worked-example';
import { providerRecipients } from './attachments-view';
import { EmptyState } from './ui';
import { InlineMarkdown, TutorMarkdown } from './tutor-markdown';
import { Icon } from './icons';
import { PreparationLog } from './preparation-conversation';
import { NotebookCitations, NotebookContext, SaveTutorSelection } from './notebook-context';
import { WebSuggestions } from './web-search';

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

/** What a reading is shown as once done: a repository path, a past conversation or a node. */
function readSourceLabel(source: string): string {
  return source.startsWith('repository:') ? source.slice(11) : source.startsWith('storico:') ? `Storico: ${source.slice(8)}` : `Nodo ${source}`;
}

/** The same, while the Tutor is still reading it. */
function sourceBeingRead(source: string): string {
  if (source.startsWith('quaderno:')) return source.slice('quaderno:'.length);
  if (source.startsWith('web:')) return 'risorse sul web';
  return source.startsWith('repository:') ? source.slice(11) : source.startsWith('storico:') ? source.slice(8) : `il nodo ${source}`;
}

/** Whether the log scrolls in its own box (the docked desktop layout) rather than with the screen (a phone). */
function docked(log: HTMLElement): boolean {
  return getComputedStyle(log).overflowY !== 'visible';
}

function showEnd(log: HTMLElement | null, conversation: HTMLElement | null): void {
  if (!log) return;
  if (docked(log)) log.scrollTop = log.scrollHeight;
  else conversation?.scrollIntoView({ block: 'end' });
}

function focusPassage(target: HTMLElement): void {
  // When the recovery button gets focus, keep the reason for retrying in view too.
  const heading = target.closest<HTMLElement>('[role="alert"]') ?? target;
  heading.scrollIntoView({ block: 'start' });
  // Under a sticky session header (the page scrolls, as on a phone) the heading stays visible just below it.
  const header = heading.closest('.roadmap-study-view')?.querySelector('.roadmap-session-header');
  if (header && header.getBoundingClientRect().bottom > heading.getBoundingClientRect().top) {
    heading.style.scrollMarginTop = `${Math.ceil(header.getBoundingClientRect().height) + 8}px`;
    heading.scrollIntoView({ block: 'start' });
  }
  target.focus({ preventScroll: true });
}

/** The phone layout, as in the stylesheet: the chat's nodes control moves into the session header. */
const PHONE = '(max-width: 700px)';
function subscribePhone(notify: () => void): () => void {
  const media = window.matchMedia(PHONE);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
}

/** The slot of the session header where, on a phone, the conversation puts the control of the chat's nodes. */
export function chatNodesSlotId(projectId: string): string {
  return `study-chat-nodes-${projectId}`;
}

/** A message that was not delivered, with the very command that failed. */
interface UnsentMessage { command: SendTutorMessageRequest; retryable: boolean }

/** The session a tab keeps showing after another tab moved the project elsewhere: its conversation as last seen, kept up to date, read-only. */
export interface AwayView { readonly sessionId: string; readonly nodeId: string; readonly conversation: NonNullable<ProjectSnapshot['conversation']> }

/** The draft of a chat on a node. A draft saved before ONECHAT, under the session's key, moves once to the node the chat is on. */
function readDraft({ key, legacyKey }: { key: string; legacyKey: string }): string {
  try {
    const draft = window.sessionStorage.getItem(key);
    if (draft !== null) return draft;
    const legacy = window.sessionStorage.getItem(legacyKey);
    if (legacy === null) return '';
    window.sessionStorage.setItem(key, legacy);
    window.sessionStorage.removeItem(legacyKey);
    return legacy;
  } catch { return ''; }
}

function readDraftQuestion(key: string) {
  try { return window.sessionStorage.getItem(`question:${key}`); } catch { return null; }
}

/** `holdStart` keeps the Tutor's first turn from starting (V10: the «se… allora» box comes first when it is due). */
export function TutorConversation({ snapshot, provisionals: projectProvisionals, away, onFollow, onVerify, practice, holdStart = false, cards, start, notebook }: {
  snapshot: ProjectSnapshot; provisionals: readonly ProvisionalDisplay[]; away: AwayView | null; onFollow: (stale: boolean) => void; holdStart?: boolean;
  onVerify(request: VerificationRequest): void;
  practice: StudyPracticeActions;
  /** The blocks of the thread that are not messages (today's review, the pretest, a change to the roadmap): at its end, above the composer. */
  cards?: ReactNode;
  /** What stands in the thread while no node is in study. */
  start?: ReactNode;
  notebook?: { launch: Ref<(text: string, reference: NotebookPassage) => void>; onSend(): void };
}) {
  // What is being written belongs to the active session, never to the one this tab keeps showing read-only.
  const provisionals = away ? [] : projectProvisionals;
  const client = useMemo(() => new MentatClient(), []);
  // The message being written survives leaving the conversation (the map, a node, a reload): it is kept per session in this tab, and per
  // node of a chat (ONECHAT): a real change of node gets a fresh composer, as a new session did.
  const draftSession = away?.sessionId ?? snapshot.focus.activeSessionId ?? '';
  const { key: draftKey, legacyKey: legacyDraftKey } = draftKeys(draftSession, snapshot.focus.sessions.find((session) => session.sessionId === draftSession)?.nodeId ?? '');
  const [text, setText] = useState(() => readDraft({ key: draftKey, legacyKey: legacyDraftKey }));
  const [draftQuestion, setDraftQuestion] = useState(() => readDraftQuestion(draftKey));
  const previousQuestionButton = useRef<HTMLButtonElement>(null);
  const textKey = useRef(draftKey);
  useEffect(() => {
    if (textKey.current !== draftKey) return;
    try {
      const save = text && !isVerificationDraft(text);
      if (save) window.sessionStorage.setItem(draftKey, text);
      else window.sessionStorage.removeItem(draftKey);
      if (save && draftQuestion) window.sessionStorage.setItem(`question:${draftKey}`, draftQuestion);
      else window.sessionStorage.removeItem(`question:${draftKey}`);
    } catch { /* the draft stays only on screen */ }
  }, [draftKey, text, draftQuestion]);
  // After the saving effect, so the text of the section left is never saved under the new one.
  useEffect(() => {
    if (textKey.current === draftKey) return;
    textKey.current = draftKey;
    setText(readDraft({ key: draftKey, legacyKey: legacyDraftKey }));
    setDraftQuestion(readDraftQuestion(draftKey));
    setFiles([]);
    setReplyTo(null);
    setActiveOption(null);
  }, [draftKey, draftSession, legacyDraftKey]);
  const composerText = useRef('');
  composerText.current = text;
  const [unsent, setUnsent] = useState<readonly UnsentMessage[]>([]);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [showEarlier, setShowEarlier] = useState(false);
  const [files, setFiles] = useState<readonly File[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [disclosures, setDisclosures] = useState<readonly ProviderDisclosure[] | null>(null);
  const startingSession = useRef<string | null>(null);
  const failedMessages = useRef<SendTutorMessageRequest[]>([]);
  const retryTurnCommand = useRef<RetryTutorRequest | null>(null);
  const stopCommand = useRef<StopTutorRequest | null>(null);
  const rephrases = useRephrases(draftSession);
  const [activeOption, setActiveOption] = useState<TutorCommand | null>(null);
  const [stopping, setStopping] = useState(false);
  const [waitingAfter, setWaitingAfter] = useState<number | null>(null);
  // The log shown so far: the snapshot carries only the latest page, so what scrolled out of it and the older pages the learner asked for are kept here,
  // with the cursor of the page before the oldest one kept.
  const [loaded, setLoaded] = useState<{ sessionId: string | null; entries: Conversation['entries']; cursor: number | undefined } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // The open question the next message answers, cited above the composer.
  const [replyTo, setReplyTo] = useState<{ entryId: string; text: string } | null>(null);
  // DOCK: «Chiedi un esercizio» pressed while a question waits for the learner: the dock asks first, and the request leaves only once confirmed.
  const [confirmingExercise, setConfirmingExercise] = useState(false);
  const [practiceTopic, setPracticeTopic] = useState<string>();
  const confirmFirst = useRef<HTMLButtonElement>(null);
  const askExerciseButton = useRef<HTMLButtonElement>(null);
  const composer = useComposer(text);
  const scroller = useRef<HTMLDivElement>(null);
  // Whether the learner is at the end of the log: only then does new content scroll it.
  const atEnd = useRef(true);
  const conversationRef = useRef<HTMLElement>(null);
  const opening = useRef(false);
  const sessionId = away?.sessionId ?? snapshot.focus.activeSessionId;
  const shown = away ? away.conversation : snapshot.conversation;
  const conversation = shown?.sessionId === sessionId ? shown.entries : [];
  const loadedBefore = loaded?.sessionId === sessionId ? loaded.entries.filter((entry) => !conversation.length || entry.seq < conversation[0]!.seq) : [];
  const olderCursor = loaded?.sessionId === sessionId ? loaded.cursor : shown?.sessionId === sessionId ? shown.olderCursor : undefined;
  // An older question stays open in the page that was loaded: it closes when an entry answers it, here or in another tab, and stays closed
  // when the answer scrolls out of the latest page: the answers are read from everything loaded, not from the latest page alone.
  const answered = new Set([...(loaded?.sessionId === sessionId ? loaded.entries : []), ...conversation].flatMap((entry) => (entry.replyToEntryId ? [entry.replyToEntryId] : [])));
  const everyEntry = [...loadedBefore.map((entry) => (entry.open && answered.has(entry.entryId) ? { ...entry, open: undefined } : entry)), ...conversation];
  const concepts = snapshot.roadmap?.status === 'approved' ? snapshot.roadmap.proposal?.concepts ?? [] : [];
  const nodeTitle = (nodeId: string | undefined) => concepts.find((concept) => concept.id === nodeId)?.title ?? nodeId;
  // ONECHAT: a chat that crossed nodes is in sections, one per run of entries of a node. A section's heading stands once the page that
  // starts it is loaded: the first section's with the start of the log, a later one's once an entry before it is loaded.
  const sections = shown?.sessionId === sessionId ? shown.sections ?? [] : [];
  const firstLoadedSeq = everyEntry[0]?.seq;
  const sectionLoaded = (seq: number) => olderCursor === undefined || (seq > 0 && firstLoadedSeq !== undefined && seq > firstLoadedSeq);
  const items = [
    ...everyEntry.map((entry) => ({ seq: entry.seq, entry, resumption: undefined, section: undefined })),
    ...(shown?.sessionId === sessionId ? shown.resumptions ?? [] : []).map((resumption) => ({ seq: resumption.seq, entry: undefined, resumption, section: undefined })),
    ...sections.filter((section) => sectionLoaded(section.seq)).map((section) => ({ seq: section.seq, entry: undefined, resumption: undefined, section })),
  ].sort((first, second) => first.seq - second.seq);
  const activeSession = snapshot.focus.sessions.find((session) => session.sessionId === snapshot.focus.activeSessionId);
  const activeNodeId = activeSession?.nodeId;
  const activeTitle = nodeTitle(activeNodeId);
  // A stopped turn leaves a marker in the log, not a new message that replaces the current question.
  const latest = everyEntry.findLast((entry) => !entry.interrupted && studyEntry(entry));
  const responding = waitingAfter !== null || (shown?.sessionId === sessionId && shown.status === 'responding');
  const ofThisChat = chatExercise(snapshot, sessionId, sections.at(-1)?.seq ?? 0);
  const exercise = away ? undefined : snapshot.exercises?.findLast(ofThisChat);
  const studyTarget = exercise?.sessionId && activeSession?.kind === 'study' && snapshot.roadmap?.status === 'approved'
    ? snapshot.roadmap.proposal?.targets.find((target) => target.id === exercise.targetId && target.revision === exercise.targetRevision)
    : undefined;
  // Earlier outcomes of the same conversation stay reachable, and contestable like the current one.
  const earlier = away ? [] : (snapshot.exercises ?? []).filter((entry) => ofThisChat(entry) && entry.phase === 'evaluated' && entry.exerciseId !== exercise?.exerciseId);
  const exerciseBlocking = exercise !== undefined && exercise.phase !== 'evaluated' && exercise.phase !== 'error';
  const exerciseInFlight = exerciseBlocking || shown?.exerciseInFlight === true;
  // The exercise the learner worked on while this conversation was open: its outcome takes the focus when it arrives. An outcome already
  // there when the conversation opens is a record: its focus scrolled the log up to it, away from the last message, which then was not followed.
  const [workedOn, setWorkedOn] = useState<string>();
  if (exercise && exerciseBlocking && workedOn !== exercise.exerciseId) setWorkedOn(exercise.exerciseId);
  const latestTutorEntry = conversation.findLast(canRephrase);
  // A question in an explanation counts for clarification, but does not by itself require confirmation before an exercise.
  const currentQuestion = latest?.author === 'tutor' && (latest.action === 'ask' || latest.hasQuestion) ? latest : undefined;
  const waitingQuestion = currentQuestion?.action === 'ask' ? currentQuestion : everyEntry.findLast((entry) => entry.open);
  const reserving = practice.gate.kind === 'preparing';
  const askBlocked = pending || practice.reserved || practice.busy || !!practice.recovery || shown?.commentingExercise === true;
  if (confirmingExercise && (!waitingQuestion || exerciseBlocking || askBlocked)) setConfirmingExercise(false);
  if (practiceTopic !== undefined && practice.reserved) setPracticeTopic(undefined);
  useEffect(() => { if (confirmingExercise) confirmFirst.current?.focus(); }, [confirmingExercise]);
  useEffect(() => {
    if (waitingAfter !== null && (snapshot.conversation?.status === 'failed'
      || (snapshot.asOfSeq > waitingAfter && snapshot.conversation?.nextStep)
      || conversation.some((entry) => entry.author === 'tutor' && entry.seq > waitingAfter))) setWaitingAfter(null);
  }, [conversation, snapshot.asOfSeq, snapshot.conversation?.nextStep, snapshot.conversation?.status, waitingAfter]);
  // The Tutor opens a chat, and each section the chat moves to (ONECHAT): it starts when the current section has no entry yet.
  const sectionStart = sections.at(-1)?.seq ?? 0;
  const parsed = parseDraft(text);
  const draftTarget = latest?.hasQuestion ? latest : waitingQuestion;
  // A later clarification may ask another question without carrying the activity label.
  // A reload may also have paged the original question out of the log; its id is still
  // checked by the server when the learner explicitly chooses to answer it.
  const newQuestion = draftTarget && draftTarget.seq > sectionStart ? draftTarget : undefined;
  const originalId = newQuestion && draftQuestion !== newQuestion.entryId && !replyTo && text.trim() && parsed.kind === 'text' ? draftQuestion : null;
  const draftOrigin = originalId ? everyEntry.find((entry) => entry.entryId === originalId) : undefined;
  const previousQuestion = draftOrigin
    ? draftOrigin.open && newQuestion && draftOrigin.seq < newQuestion.seq ? draftOrigin : undefined
    : originalId && olderCursor !== undefined ? { entryId: originalId, text: 'domanda precedente non caricata' } : undefined;
  const requests = rephrases.pending.filter(({ request }) => request.expectedActivationVersion === snapshot.focus.activationVersion);
  const commandPending = requests.some(({ request }) => rephrases.sending.has(request.commandId));
  const failure = requests.find(({ request }) => rephrases.sending.get(request.commandId) === 'retrying')
    ?? requests.find(({ request }) => !rephrases.sending.has(request.commandId));
  const failedRequest = failure?.request;
  const clarification = currentRephrase(rephrases.point, everyEntry, sectionStart);
  const showReturn = clarification && !away && activeSession?.kind === 'study' && !exerciseInFlight && !responding
    && !commandPending && !failure && !confirmingExercise && parsed.kind === 'text';
  const failedCommand = failedRequest && rephraseCommand(failedRequest.choice);
  const study = !away && activeSession?.kind === 'study';
  const activityReady = !pending && !responding && !commandPending && !failure && !exerciseInFlight && !confirmingExercise && shown?.status === 'idle';
  const section = { sessionId: draftSession, expectedActivationVersion: snapshot.focus.activationVersion, conceptId: activeNodeId ?? '' };
  const anchor = study && !exerciseInFlight && activeNodeId && shown?.sessionId === draftSession && shown.turnId ? { ...section, afterTurnId: shown.turnId } : null;
  const verifyEntry = verificationEntry(snapshot);
  const assessmentBlock = verifyEntry === 'assessment' ? 'Concludi la prova prima di chiedere una spiegazione più semplice.' : undefined;
  const simplifyBlock = !study ? 'Puoi chiedere parole più semplici nella chat di studio.' : assessmentBlock
    ?? (responding ? 'Aspetta che il Tutor finisca di rispondere.' : commandPending ? 'Invio in corso.'
      : failure ? 'Prima riprova o annulla la richiesta precedente.' : undefined);
  const teachBack = useTeachBack({ client, projectId: snapshot.projectId, section, title: activeTitle ?? '',
    ready: activityReady, anchor, guideReady: !!verifyEntry && verifyEntry !== 'assessment', focusComposer: () => composer.current?.focus(),
    follow: ({ teachBack }) => {
      atEnd.current = true;
      if ('reference' in teachBack && teachBack.reference) notebook?.onSend();
    } });
  useImperativeHandle(teachBack.available ? notebook?.launch : null, () =>
    (text, reference) => teachBack.open({ text, reference, strategy: 'spiega' }));
  const notes = useContext(NotebookContext);
  const teaching = parsed.kind === 'command' && parsed.command.choice === 'teachback';
  const verifying = parsed.kind === 'command' && parsed.command.choice === 'verify';
  const recalling = parsed.kind === 'command' && parsed.command.choice === 'recall';
  const guiding = parsed.kind === 'command' && parsed.command.choice === 'socratic';
  const practicing = parsed.kind === 'command' && parsed.command.choice === 'practice';
  const projecting = parsed.kind === 'command' && parsed.command.choice === 'project';
  const opensDialog = verifying || recalling || projecting || guiding || practicing;
  const studyCommand = parsed.kind === 'command' ? studyOf(parsed.command.choice) : null;
  const verifyAnchor = verifyEntry !== 'assessment' && teachBack.available ? verifyEntry : null;
  const localAnchor = activityReady && !practice.locked && !away ? verifyAnchor : null;
  const spontaneous = useSpontaneousRecall(localAnchor, composer);
  const [capstone, setCapstone] = useState<{ anchor: VerifyAnchor; topic?: string } | null>(null);
  // A task belongs to the study section, not to one Tutor turn. Another tab can start
  // and finish an ordinary turn without discarding the editor's unsaved work.
  if (capstone && (!study || exerciseInFlight || practice.reserved || verifyEntry === 'assessment'
    || shown?.sessionId !== draftSession || snapshot.roadmap?.status !== 'approved'
    || !currentContext(capstone.anchor, { ...section, afterTurnId: capstone.anchor.afterTurnId,
      projectId: snapshot.projectId, roadmapVersion: snapshot.roadmap.version, snapshotId: snapshot.repositorySource?.snapshot.snapshotId }))) {
    setCapstone(null);
  }
  const target = parsed.kind === 'text' || away ? null
    : commandPending || failedCommand
      ? { kind: 'unavailable' as const, reason: commandPending ? 'Invio in corso.' : 'Prima riprova o annulla la richiesta precedente.' }
      : practicing ? study && activityReady && !practice.locked ? { kind: 'practice' as const }
        : { kind: 'unavailable' as const, reason: practice.recovery ? 'Verifica l’invio precedente prima di scegliere un altro esercizio.'
          : practice.message ?? 'Aspetta la fine del turno prima di scegliere un esercizio.' }
      : studyCommand && verifyEntry === 'assessment'
        ? { kind: 'unavailable' as const, reason: snapshot.exercisePreparations?.some((entry) => entry.pendingSessionId === draftSession)
          ? 'Il Tutor sta preparando un esercizio. Puoi lasciare la richiesta in bozza.'
          : `Concludi la prova prima di chiedere ${STUDY_REQUEST[studyCommand]}.` }
      : verifying ? verifyAnchor ? { kind: 'verify' as const }
        : { kind: 'unavailable' as const, reason: verifyEntry === 'assessment' ? 'Concludi la prova in corso prima di aprire la verifica privata.'
          : !study ? 'La verifica privata si usa nello studio di un nodo.' : 'Termina il turno o verifica l’invio precedente prima di aprire la verifica privata.' }
      : (projecting || recalling) && responding && practice.gate.kind === 'unavailable'
        ? { kind: 'unavailable' as const, reason: practice.gate.reason }
      : projecting ? localAnchor ? { kind: 'project' as const }
        : { kind: 'unavailable' as const, reason: verifyEntry === 'assessment' ? 'Concludi la prova in corso prima di aprire il compito finale.'
          : !study ? 'Apri il compito finale mentre studi un nodo.'
          : practice.locked ? 'Concludi l’esercizio, l’allenamento o la prenotazione prima del compito finale.'
          : 'Termina il turno o verifica l’invio precedente prima del compito finale.' }
      : recalling ? localAnchor ? { kind: 'recall' as const }
        : { kind: 'unavailable' as const, reason: verifyEntry === 'assessment' ? 'Concludi la prova in corso prima del richiamo a memoria.'
          : !study ? 'Il richiamo a memoria si usa nello studio di un nodo.'
          : practice.locked ? 'Concludi l’esercizio, l’allenamento o la prenotazione prima del richiamo a memoria.'
          : 'Termina il turno o verifica l’invio precedente prima del richiamo a memoria.' }
      : guiding ? verifyAnchor ? { kind: 'socratic' as const }
        : { kind: 'unavailable' as const, reason: verifyEntry === 'assessment' ? 'Concludi la prova in corso prima di aprire la guida.'
          : !study ? 'La guida si usa nello studio di un nodo.' : 'Termina il turno o verifica l’invio precedente prima di aprire la guida.' }
      : teaching ? teachBack.available ? { kind: 'teachback' as const }
        : { kind: 'unavailable' as const, reason: exerciseInFlight ? 'Concludi l’esercizio prima di aprire Teach Back.'
          : !study ? 'Teach Back si usa nello studio di un nodo.' : 'Termina il turno o verifica l’invio precedente prima di aprire Teach Back.' }
      : commandTarget({ entries: studyCommand && replyTo ? everyEntry.filter((entry) => entry.entryId === replyTo.entryId) : everyEntry,
        sectionStart, study, responding, exerciseInFlight, studyCommand });
  const active = parsed.kind === 'menu' && target?.kind === 'ready' && activeOption && parsed.commands.includes(activeOption) ? activeOption : undefined;
  const startKey = `${sessionId ?? ''}:${sectionStart}`;
  useEffect(() => {
    if (holdStart || exerciseBlocking || !sessionId || snapshot.conversation?.sessionId !== sessionId || snapshot.conversation.status !== 'idle' || snapshot.conversation.entries.some((entry) => entry.seq > sectionStart) || snapshot.conversation.nextStep || startingSession.current === startKey) return;
    startingSession.current = startKey;
    setPending(true);
    void client.startTutor(snapshot.projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: snapshot.focus.activationVersion })
      .then((receipt) => { setWaitingAfter(receipt.seq); })
      .catch((error: unknown) => {
        if (error instanceof MentatApiError && error.code === 'conflict') return;
        setMessage('Non è stato possibile avviare il Tutor.');
      })
      .finally(() => setPending(false));
  }, [client, exerciseBlocking, holdStart, sectionStart, sessionId, snapshot.conversation, snapshot.focus.activationVersion, snapshot.projectId, startKey]);
  useEffect(() => { setWaitingAfter(null); setMessage(''); setUnsent([]); setReplyTo(null); setConfirmingExercise(false); }, [sessionId]);
  // Each snapshot replaces the latest page: what it pushed out is kept, as long as the pages touch (otherwise the log would have a hole).
  useEffect(() => {
    if (!sessionId || shown?.sessionId !== sessionId || !shown.entries.length) return;
    setLoaded((current) => {
      const first = shown.entries[0]!.seq;
      if (current?.sessionId !== sessionId || (current.entries.at(-1)?.seq ?? first) < first) return { sessionId, entries: shown.entries, cursor: shown.olderCursor };
      return { sessionId, entries: [...current.entries.filter((entry) => entry.seq < first), ...shown.entries], cursor: shown.olderCursor === undefined ? undefined : current.cursor };
    });
  }, [sessionId, shown]);
  // The question stops being open when it is answered (here or in another tab): it is no longer cited.
  useEffect(() => {
    if (replyTo && everyEntry.some((entry) => entry.entryId === replyTo.entryId && !entry.open)) setReplyTo(null);
  }, [everyEntry, replyTo]);
  const firstAttachment = !snapshot.hadAttachments;
  useEffect(() => {
    if (!firstAttachment) return;
    let mounted = true;
    void client.getProviderDisclosures().then((items) => { if (mounted) setDisclosures(items); }).catch(() => undefined);
    return () => { mounted = false; };
  }, [client, firstAttachment]);

  async function showOlder() {
    if (!sessionId || olderCursor === undefined || loadingOlder) return;
    setLoadingOlder(true);
    setMessage('');
    try {
      const page = await client.getConversationPage(snapshot.projectId, { sessionId, before: olderCursor });
      setLoaded((current) => ({ sessionId, entries: [...page.entries, ...(current?.sessionId === sessionId ? current.entries : conversation)], cursor: page.olderCursor }));
    } catch {
      setMessage('Non è stato possibile caricare i messaggi precedenti. Riprova.');
    } finally { setLoadingOlder(false); }
  }
  type Destination = { kind: 'section' | 'entry'; seq: number } | { kind: 'study' | 'help'; seq: number; requestSeq: number };
  const [jumpTo, setJumpTo] = useState<Destination | null>(null);
  const [sectionsOpen, setSectionsOpen] = useState(false);
  // On a phone the control lives in the session header (its slot, rendered by the study view), not in the log.
  const phone = useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE).matches, () => false);
  const [headSlot, setHeadSlot] = useState<HTMLElement | null>(null);
  useEffect(() => { setHeadSlot(document.getElementById(chatNodesSlotId(snapshot.projectId))); }, [snapshot.projectId]);
  async function showLocation(destination: Destination) {
    setSectionsOpen(false);
    const before = destination.kind === 'section' ? destination.seq : destination.seq + 1;
    if (sessionId && !sectionLoaded(before) && olderCursor !== undefined) {
      setLoadingOlder(true);
      setMessage('');
      try {
        let pages: Conversation['entries'] = [];
        let cursor: number | undefined = olderCursor;
        while (cursor !== undefined && (before === 0 || (pages[0]?.seq ?? cursor) >= before)) {
          const page = await client.getConversationPage(snapshot.projectId, { sessionId, before: cursor });
          pages = [...page.entries, ...pages];
          cursor = page.olderCursor;
        }
        setLoaded((current) => ({ sessionId, entries: [...pages, ...(current?.sessionId === sessionId ? current.entries : conversation)], cursor }));
      } catch {
        setMessage('Non è stato possibile caricare i messaggi precedenti. Riprova.');
        return;
      } finally { setLoadingOlder(false); }
    }
    atEnd.current = false;
    setJumpTo(destination);
  }
  useEffect(() => {
    if (jumpTo === null) return;
    setJumpTo(null);
    if ('requestSeq' in jumpTo && (!showReturn || clarification.requestSeq !== jumpTo.requestSeq)) return;
    const heading = document.getElementById(`tutor-${jumpTo.kind === 'section' ? 'section' : 'entry'}-${sessionId ?? ''}-${jumpTo.seq}`);
    if (!heading) return;
    if ('requestSeq' in jumpTo) rephrases.navigate(jumpTo.requestSeq, jumpTo.kind);
    focusPassage(heading);
  }, [jumpTo, sessionId, showReturn, clarification, rephrases]);
  async function send(value: string, optionFor?: string) {
    if (exerciseBlocking || !sessionId || !value.trim()) return;
    if (!optionFor && previousQuestion) {
      previousQuestionButton.current?.focus();
      return;
    }
    const replyToEntryId = optionFor ?? replyTo?.entryId;
    // The learner's own message is always followed, wherever the log was scrolled.
    atEnd.current = true;
    setPending(true);
    setMessage('');
    const selected = files;
    let command: SendTutorMessageRequest;
    try {
      const attachments = await Promise.all(selected.map(async (file) => ({ name: file.name, contentBase64: toBase64(new Uint8Array(await file.arrayBuffer())) })));
      // A failed command is reused (same commandId) only for the very same request: same text and the same files, by name and by content.
      const previous = failedMessages.current.find((entry) => entry.sessionId === sessionId && entry.expectedActivationVersion === snapshot.focus.activationVersion && entry.text === value
        && JSON.stringify(entry.attachments ?? []) === JSON.stringify(attachments) && entry.replyToEntryId === replyToEntryId);
      command = previous ?? { commandId: newCommandId(), sessionId, expectedActivationVersion: snapshot.focus.activationVersion, text: value, ...(attachments.length ? { attachments } : {}), ...(replyToEntryId ? { replyToEntryId } : {}) };
    } catch {
      setMessage('Non è stato possibile leggere i file allegati.');
      setPending(false);
      return;
    }
    await deliver(command, value, selected.length > 0, optionFor === undefined);
  }
  /** A shortcut is its own message, not an answer. Keep the written draft, files and quoted question. */
  async function sendShortcut(value: typeof EXERCISE_REQUEST_MESSAGE | typeof HINT_REQUEST_MESSAGE) {
    if (exerciseBlocking || !sessionId) return;
    atEnd.current = true;
    setPending(true);
    setMessage('');
    await deliver({ commandId: newCommandId(), sessionId, expectedActivationVersion: snapshot.focus.activationVersion, text: value }, value, false, false);
  }
  /** DOCK: «Rispondi prima» leaves the exercise for later and turns to the question, cited above the composer when it is an open one. */
  function answerFirst() {
    setConfirmingExercise(false);
    if (waitingQuestion?.open) setReplyTo({ entryId: waitingQuestion.entryId, text: waitingQuestion.text });
    composer.current?.focus();
  }
  async function resend(entry: UnsentMessage) {
    if (exerciseBlocking) return;
    setPending(true);
    setMessage('');
    // A retryable failure keeps its command; one the server refused is a new request with the same content.
    await deliver(entry.retryable ? entry.command : { ...entry.command, commandId: newCommandId() }, entry.command.text, false, false);
  }
  /**
   * Sends one prepared command. Every failed message keeps its own command: it goes back to the composer when this is free,
   * otherwise it stays in the list of unsent messages, so concurrent failures never lose a message.
   */
  async function deliver(command: SendTutorMessageRequest, value: string, withFiles: boolean, fromComposer: boolean) {
    setUnsent((list) => list.filter((entry) => entry.command.commandId !== command.commandId));
    setConfirmingExercise(false);
    if (fromComposer) setText((current) => current === value ? '' : current);
    try {
      await client.sendTutorMessage(snapshot.projectId, command);
      if (command.replyToEntryId) setReplyTo((current) => current?.entryId === command.replyToEntryId ? null : current);
      failedMessages.current = failedMessages.current.filter((entry) => entry.commandId !== command.commandId);
      if (withFiles) {
        setFiles([]);
        if (fileInput.current) fileInput.current.value = '';
      }
    } catch (error) {
      if (error instanceof MentatApiError && error.code === 'stale') onFollow(true);
      if (error instanceof MentatApiError && error.code === 'conflict' && command.replyToEntryId) setReplyTo((current) => current?.entryId === command.replyToEntryId ? null : current);
      const retryable = !(error instanceof MentatApiError) || error.status >= 500;
      if (retryable && !failedMessages.current.some((entry) => entry.commandId === command.commandId)) failedMessages.current.push(command);
      if (fromComposer && (composerText.current === '' || composerText.current === value)) {
        composerText.current = value;
        setText(value);
      } else setUnsent((list) => [...list.filter((entry) => entry.command.commandId !== command.commandId), { command, retryable }]);
      setMessage(error instanceof MentatApiError && error.code === 'attachment_refused' ? error.message : 'Il messaggio non è stato inviato. Riprova.');
    } finally { setPending(false); }
  }
  async function retryTurn() {
    const failedTurnId = shown?.turnId;
    if (!sessionId || !failedTurnId || pending || responding) return;
    atEnd.current = true;
    setPending(true);
    setMessage('');
    try {
      const previous = retryTurnCommand.current;
      const command = previous && previous.failedTurnId === failedTurnId && previous.sessionId === sessionId && previous.expectedActivationVersion === snapshot.focus.activationVersion
        ? previous : { commandId: newCommandId(), sessionId, expectedActivationVersion: snapshot.focus.activationVersion, failedTurnId };
      retryTurnCommand.current = command;
      const receipt = await client.retryTutor(snapshot.projectId, command);
      retryTurnCommand.current = null;
      setWaitingAfter(receipt.seq);
    } catch (error) {
      setMessage(error instanceof MentatApiError && error.status === 409
        ? 'La chat è cambiata. Controlla la risposta da riprovare.' : 'Non è stato possibile riprovare. Riprova.');
    } finally { setPending(false); }
  }
  async function stopTurn() {
    const turnId = snapshot.conversation?.turnId;
    if (!sessionId || !turnId || !responding || stopping) return;
    setStopping(true);
    setMessage('');
    try {
      const previous = stopCommand.current;
      const command = previous?.turnId === turnId ? previous : { commandId: newCommandId(), sessionId, turnId, expectedActivationVersion: snapshot.focus.activationVersion };
      stopCommand.current = command;
      await client.stopTutor(snapshot.projectId, command);
      stopCommand.current = null;
    } catch {
      setMessage('Non è stato possibile fermare il Tutor. Riprova.');
    } finally { setStopping(false); }
  }
  async function rephrase(entryId: string, command: RephraseCommand, draft?: { topic?: string; guided?: true }) {
    if (!sessionId || exerciseInFlight || away) return;
    const { choice } = command;
    const topic = draft?.topic;
    const previous = requests.find(({ request }) => request.entryId === entryId && request.choice === choice && request.topic === topic && request.guided === draft?.guided);
    if (previous && rephrases.sending.has(previous.request.commandId)) return;
    if ((draft || previous) && responding) return;
    const request = previous?.result === 'uncertain' ? previous.request
      : { commandId: newCommandId(), sessionId, expectedActivationVersion: snapshot.focus.activationVersion, entryId, choice,
          ...(topic === undefined ? {} : { topic }), ...(draft?.guided ? { guided: true as const } : {}) };
    // Chained clarifications keep their origin until the Tutor asks a new question, e.g. on resumption.
    const continuing = clarification && !replyTo && (!currentQuestion || currentQuestion.seq <= clarification.answer);
    const point = previous ? previous.origin : continuing ? clarification.origin
      : studyPoint(everyEntry, sectionStart, replyTo?.entryId, shown?.olderOpenQuestionSeq);
    rephrases.begin(request, point, previous !== undefined);
    setMessage('');
    try {
      const receipt = await client.rephraseTutorEntry(snapshot.projectId, request);
      rephrases.finish(request.commandId, receipt.seq);
      if (textKey.current === draftKey) setWaitingAfter(receipt.seq);
    } catch (error) {
      if (error instanceof MentatApiError && error.code === 'stale') {
        rephrases.finish(request.commandId, 'discard');
        // The rejected topic belongs to the original node, never to the session we are about to follow.
        if (topic) {
          const restored = literalTopic(topic);
          if (textKey.current === draftKey) setText((current) => current || restored);
          try {
            if (!sessionStorage.getItem(draftKey)) sessionStorage.setItem(draftKey, restored);
          } catch { /* the draft stays only on screen */ }
        }
        onFollow(true);
        return;
      }
      // Authentication and access checks can reject the retry before looking up the original receipt.
      const refused = error instanceof MentatApiError && error.status < 500
        && !(previous?.result === 'uncertain' && (error.status === 401 || error.status === 403));
      rephrases.finish(request.commandId, refused ? 'refused' : 'uncertain');
    }
  }
  function sendCommand() {
    if (parsed.kind !== 'command' || !target || target.kind === 'unavailable') return;
    if (parsed.command.choice === 'practice') {
      practice.reset();
      atEnd.current = true;
      setPracticeTopic(parsed.topic ?? '');
      return;
    }
    setText('');
    if (parsed.command.choice === 'verify') {
      if (verifyAnchor) onVerify({ anchor: verifyAnchor, topic: parsed.topic, composer });
    } else if (parsed.command.choice === 'recall') {
      if (localAnchor) spontaneous.open(localAnchor, parsed.topic);
    } else if (parsed.command.choice === 'project') {
      if (localAnchor) setCapstone({ anchor: localAnchor, topic: parsed.topic });
    } else if (parsed.command.choice === 'socratic') {
      const point = !parsed.topic && studyPoint(everyEntry, sectionStart, replyTo?.entryId ?? draftQuestion ?? undefined);
      const question = point && point.question && everyEntry.find((entry) => entry.seq === point.seq);
      teachBack.guide(question ? { title: nodeTitle(question.questionNodeId) ?? activeTitle ?? '',
        question: { entryId: question.entryId, text: question.questionText ?? question.text, ...(question.options ? { options: question.options } : {}) } }
        : { title: activeTitle ?? '', topic: parsed.topic });
    } else if (parsed.command.choice === 'teachback') teachBack.open(parsed.command.token === 'feynman'
      ? { strategy: 'critico', choice: parsed.topic } : { topic: parsed.topic });
    else if (target.kind === 'ready') void rephrase(target.entry.entryId, parsed.command, { topic: parsed.topic, guided: studyCommand === 'example' ? true : undefined });
  }
  function completeCommand(command: TutorCommand) {
    setText(commandDraft(command));
    setActiveOption(null);
    composer.current?.focus();
  }
  function cancelCommand() {
    setText(cancelledDraft(text));
    setActiveOption(null);
    composer.current?.focus();
  }
  function discardFailedCommand() {
    if (!failedRequest) return;
    const { commandId, topic } = failedRequest;
    rephrases.finish(commandId, 'discard');
    if (topic) setText((current) => current || literalTopic(topic));
    composer.current?.focus();
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (parsed.kind === 'text') void send(text);
    else sendCommand();
  }
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) {
      if (event.key === 'Escape') event.stopPropagation();
      return;
    }
    if (event.altKey && event.key === '.') {
      event.preventDefault();
      void stopTurn();
      return;
    }
    const sends = event.key === 'Enter' && !(event.shiftKey && !event.ctrlKey && !event.metaKey);
    if (parsed.kind === 'text') {
      if (!sends) return;
      event.preventDefault();
      void send(text);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelCommand();
      return;
    }
    if (parsed.kind === 'menu' && target?.kind === 'ready' && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const count = parsed.commands.length;
      const index = active ? parsed.commands.indexOf(active) : -1;
      const next = index < 0 ? (event.key === 'ArrowDown' ? 0 : count - 1) : (index + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
      setActiveOption(parsed.commands[next]!);
      return;
    }
    if (!sends) return;
    event.preventDefault();
    if (active) completeCommand(active);
    else sendCommand();
  }
  const composerId = `tutor-message-${snapshot.projectId}`;
  useLayoutEffect(() => {
    if (active) document.getElementById(commandOptionId(`${composerId}-command`, active))?.scrollIntoView({ block: 'nearest' });
  }, [active, composerId]);
  const fileInputId = `tutor-attachments-${snapshot.projectId}`;
  const lastEntry = items.at(-1)?.entry;
  // A stopped turn is idle too. Do not send the learner back to an interruption marker or an older explanation.
  const reply = !responding && shown?.status === 'idle' && lastEntry?.author === 'tutor' && !lastEntry.interrupted ? lastEntry : undefined;
  const followKey = `${items.length}:${lastEntry?.entryId ?? ''}:${lastEntry?.text.length ?? 0}:${responding}:${provisionals.map((provisional) => `${provisional.state}:${provisional.text.length}`).join()}:${exercise?.exerciseId ?? ''}:${exercise?.phase ?? ''}`;
  useLayoutEffect(() => {
    if (atEnd.current) showEnd(scroller.current, conversationRef.current);
  }, [followKey]);
  // Another session is another conversation: it opens on its last message too, wherever the one before was left.
  useLayoutEffect(() => {
    atEnd.current = true;
    opening.current = true;
    showEnd(scroller.current, conversationRef.current);
  }, [sessionId]);
  // The log gets its size when the study view opens, after the first render, and the view takes the focus at its top: the first measure
  // after an opening always shows the end. An item can grow after it is shown (a diagram that arrives after its text): the log follows that too.
  useEffect(() => {
    const element = scroller.current;
    const conversation = conversationRef.current;
    if (!element || !conversation) return;
    const observer = new ResizeObserver(() => {
      if (opening.current) atEnd.current = true;
      opening.current = false;
      if (atEnd.current) showEnd(element, conversation);
    });
    observer.observe(element);
    observer.observe(conversation);
    for (const child of element.children) observer.observe(child);
    return () => observer.disconnect();
  }, [sessionId, followKey]);
  useEffect(() => {
    const onScroll = () => {
      const element = scroller.current;
      const conversation = conversationRef.current;
      if (!element || !conversation || docked(element)) return;
      atEnd.current = conversation.getBoundingClientRect().bottom - window.innerHeight < 80;
    };
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => window.removeEventListener('scroll', onScroll, { capture: true });
  }, []);
  // An outcome stands where its exercise was given: what the Tutor and the learner write after it goes below it, at the end and in view.
  // An exercise still to answer is the thing to do, so it closes the log.
  const exercisePlace = exercise && !exerciseBlocking ? exercise.administeredSeq ?? Infinity : Infinity;
  // Resume the original question, not a second Tutor turn. Its confirmed reply closes both views, also after a reload.
  const resume = exercise?.phase === 'evaluated' && !responding && !shown?.commentingExercise
    && shown?.pausedQuestion?.exerciseId === exercise.exerciseId ? shown.pausedQuestion : undefined;
  function prepareCodeQuestion(question: string) {
    if (textKey.current !== draftKey || !composer.current) return 'Torna alla conversazione di questo esercizio.';
    const combined = [text, question].filter(Boolean).join('\n\n');
    if (combined.length > 10_000) return 'La domanda e il testo già in chat superano 10.000 caratteri. Riduci la bozza.';
    setText(combined);
    requestAnimationFrame(() => { composer.current?.focus(); composer.current?.scrollIntoView({ block: 'nearest' }); });
    return undefined;
  }
  const explanations = new Map<string, Conversation['entries'][number]>();
  for (const entry of everyEntry) {
    if (entry.author === 'learner' && entry.teachBack) explanations.set(entry.entryId, entry);
  }
  const original = teachBack.available && latest?.teachBack && 'role' in latest.teachBack ? explanations.get(latest.teachBack.entryId) : undefined;
  const answerableQuestion = latest?.action === 'ask' && latest.seq > sectionStart && study && !exerciseInFlight && !responding
    ? latest : undefined;
  const guidedQuestion = latest?.teachBack && 'questionSeq' in latest.teachBack ? latest.teachBack.questionSeq : undefined;
  const returnPoint = latest?.teachBack && latest.seq > sectionStart && study && !exerciseInFlight && !responding
    ? guidedQuestion && guidedQuestion > sectionStart ? { seq: guidedQuestion, question: true }
      : studyPoint(everyEntry, sectionStart, replyTo?.entryId ?? draftQuestion ?? undefined)
    : null;
  function answerOptions(entry: Conversation['entries'][number]) {
    return entry.options && <div className="tutor-options" aria-label="Opzioni di risposta">{entry.options.map((option, index) => <button key={option} type="button" data-testid={`tutor-option-${entry.entryId}-${index}`} onClick={() => void send(option, entry.entryId)}><span><InlineMarkdown text={option} /></span></button>)}</div>;
  }
  function teachBackAction() {
    if (!original?.teachBack || 'role' in original.teachBack || !latest?.teachBack || !('role' in latest.teachBack)) return null;
    const { role } = latest.teachBack;
    if (role === 'socratic' || original.teachBack.strategy === 'socratic') return null;
    if (role !== 'critico') {
      if (notes?.error) return <button className="small" type="button" onClick={() => void notes.refresh()}>Riprova a caricare il Notebook</button>;
      if (notes && !notes.current) return <span role="status">Controllo il collegamento al Notebook…</span>;
      const { topic, strategy } = original.teachBack;
      const link = notes?.byEntry.get(original.entryId)?.find((item) => item.explanation);
      const reference = link && { sourceId: link.sourceId, version: link.version, start: link.start, end: link.end };
      return <button data-testid="teach-back-revise" className="small" type="button" onClick={() => teachBack.open({ topic, strategy, text: original.text, reference }, latest.text)}>Rivedi la spiegazione</button>;
    }
    if (!('move' in latest.teachBack) || latest.teachBack.turnId !== (shown?.studyTurnId ?? shown?.turnId)) return null;
    const { move } = latest.teachBack;
    if (move === 'invito' || move === 'riformula') {
      return <button data-testid="teach-back-choose" className="small" type="button" onClick={() => teachBack.open({ strategy: 'critico' })}>Indica la scelta</button>;
    }
    if (!isCriticFocus(move)) return null;
    const { choiceEntryId } = original.teachBack;
    const choice = choiceEntryId ? explanations.get(choiceEntryId) : original;
    return choice && <button data-testid="teach-back-defend" className="small" type="button" onClick={() => teachBack.answer(choice.text, latest.text)}>Rispondi al Critico</button>;
  }
  function teachBackNote(tag: NonNullable<Conversation['entries'][number]['teachBack']>) {
    if (!('role' in tag)) return tag.strategy === 'socratic' ? <p className="tutor-note">Guida · Dimmelo</p>
      : <p className="tutor-note">Teach Back{tag.topic && <> · {tag.topic}</>}</p>;
    if (tag.role === 'socratic') return <p className="tutor-note">Spiegazione richiesta</p>;
    const choice = explanations.get(tag.entryId)?.teachBack;
    return <p className="tutor-note">{roleLabel(tag.role)}{choice && 'strategy' in choice ? ' · scelto da te' : choice ? ' · scelto dal Tutor' : null}</p>;
  }
  const logOf = (shownItems: typeof items) => <ArtifactsReadOnly.Provider value={away !== null || spontaneous.reading}><div className="tutor-log" aria-live="polite" aria-relevant="additions text">
    {shownItems.map(({ seq, entry, resumption, section }) => section ? <h3 key={`section:${seq}`} id={`tutor-section-${sessionId ?? ''}-${seq}`} tabIndex={-1} className="tutor-section-heading" data-testid="tutor-section-heading">{nodeTitle(section.nodeId)}</h3> : resumption ? <p key={`resumption:${seq}`} role="separator" className="tutor-separator"><em>Ripresa · in pausa dal {new Date(resumption.suspendedAt).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' })}</em></p> : entry && <div key={entry.entryId} id={`tutor-entry-${sessionId ?? ''}-${seq}`} className="tutor-entry" data-entry-id={entry.entryId} tabIndex={-1} data-author={entry.author} data-interrupted={entry.interrupted || undefined} style={entry.interrupted ? { opacity: 0.65 } : undefined}>
      {entry.author === 'tutor' && entry.rephraseOf && <RephrasedFrom isolated={isolatedOf(entry)}
        sourceSeq={entry.rephraseSourceSeq} loading={loadingOlder} onOriginal={(seq) => void showLocation({ kind: 'entry', seq })}
        original={everyEntry.find((other) => other.entryId === entry.rephraseOf)?.text} />}
      {entry.teachBack && teachBackNote(entry.teachBack)}
      {entry.activityLabel && <p className="tutor-note">Tecnica scelta · {entry.activityLabel}</p>}
      {entry.author === 'tutor'
        ? <div className="tutor-text"><strong>Tutor:</strong> {entry.example || (entry.teachBack && 'role' in entry.teachBack && entry.teachBack.role !== 'allievo')
          ? <span style={{ whiteSpace: 'pre-wrap' }}>{entry.text}</span>
          : <TutorMarkdown text={entry.text} literalParagraph={!!entry.teachBack} />}</div>
        : <p className="tutor-text"><strong>Tu:</strong> <span style={{ whiteSpace: 'pre-wrap' }}>{entry.replyToEntryId && everyEntry.find((question) => question.entryId === entry.replyToEntryId)?.options?.includes(entry.text)
          ? <InlineMarkdown text={entry.text} /> : entry.text}</span></p>}
      {entry.simplified && <p className="tutor-note">Confronta con l’originale. Le condizioni e il risultato sono gli stessi?</p>}
      {entry.interrupted && <p className="tutor-note" data-tone="danger">risposta interrotta{entry.interruptionReason && ` · ${entry.interruptionReason}`}</p>}
      {entry.delivery === 'queued' && <p className="tutor-note">{entry.deliveryNote ?? (exerciseBlocking ? 'arriverà dopo l’esercizio' : 'in coda')}</p>}
      {entry.citations && <CodeCitations citations={entry.citations} projectId={snapshot.projectId} scope={entry.entryId} />}
      {entry.artifacts && <PrepareCodeQuestion.Provider value={away || exerciseBlocking || !sessionId ? null : prepareCodeQuestion}>
        <ArtifactSession.Provider value={entry.sessionId}>
          <EntryArtifacts artifacts={entry.artifacts} projectId={snapshot.projectId} />
        </ArtifactSession.Provider>
      </PrepareCodeQuestion.Provider>}
      <WebSuggestions entry={entry} />
      <NotebookCitations entryId={entry.entryId} />
      {entry.example && sessionId && study && seq > sectionStart && !exerciseInFlight && verifyEntry !== 'assessment'
        && <ExampleGuide client={client} projectId={snapshot.projectId} sessionId={sessionId} entryId={entry.entryId} onFollow={onFollow}
          seq={seq} version={snapshot.focus.activationVersion} example={entry.example} older={seq < (conversation[0]?.seq ?? Infinity)} />}
      {entry === latest && returnPoint && (original || returnPoint.question) && <div className="teach-actions">
        {teachBackAction()}
        {returnPoint.question && <button data-testid="teach-back-return" className="small ghost" type="button" disabled={loadingOlder} onClick={() => void showLocation({ kind: 'entry', seq: returnPoint.seq })}>Riprendi la domanda</button>}
      </div>}
      {entry.open && (returnPoint?.seq === seq || answerableQuestion === entry) && answerOptions(entry)}
      {entry.open && <p className="open-question"><em>domanda aperta</em>{!exerciseBlocking && !away && <> <button type="button" className="small" data-testid={`tutor-reply-${entry.entryId}`} aria-label={`Rispondi alla domanda: ${entry.text}`} onClick={() => { setReplyTo({ entryId: entry.entryId, text: entry.text }); composer.current?.focus(); }}>Rispondi</button></>}</p>}
      {canRephrase(entry) && !exerciseInFlight && !away && <RephraseControl entryId={entry.entryId} latest={entry.entryId === latestTutorEntry?.entryId}
        simplifyBlock={simplifyBlock ?? (seq <= sectionStart ? 'Per una spiegazione più semplice, torna a questa sezione.'
          : foreignQuestion(entry) ? 'Apri l’altro nodo per semplificare questa domanda.' : undefined)}
        onChoose={(command) => void rephrase(entry.entryId, command)} />}
    </div>)}
  </div></ArtifactsReadOnly.Provider>;
  // The block moves above the log's end when the first entry after the outcome arrives (often the Tutor's return turn): the key lets React
  // move it among the scroller's children instead of remounting it, which would close what the learner opened in it (reference answer,
  // contestation being written).
  const exerciseBlock = <Fragment key="exercise-block">
    {earlier.length > 0 && <section className="tutor-earlier" data-testid="exercise-history" aria-label="Esiti precedenti">
      <button type="button" className="ghost small" data-testid="tutor-earlier-outcomes-toggle" aria-expanded={showEarlier} onClick={() => setShowEarlier(!showEarlier)}><Icon name="chevronRight" />Esiti precedenti ({earlier.length})</button>
      {showEarlier && earlier.map((entry) => <ExercisePanel key={entry.exerciseId} exercise={entry} client={client} />)}
    </section>}
    {exercise && <ExercisePanel key={exercise.exerciseId} exercise={exercise} client={client} requiredLevel={studyTarget?.requiredLevel} focusOnOpen={exerciseBlocking || workedOn === exercise.exerciseId}
      providerBusy={providerBusyNotice(provisionals, 'workId' in exercise ? exercise.workId : undefined)} />}
  </Fragment>;
  const itemsAfter = items.filter((item) => item.seq > exercisePlace);
  // The provider sentence is small print, said once a file is chosen: two lines, the rest behind «Mostra tutto» only when it does not fit.
  const note = useRef<HTMLParagraphElement>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteClamped, setNoteClamped] = useState(false);
  const noteText = !exerciseBlocking && firstAttachment && files.length > 0 ? `Il contenuto verrà inviato a: ${disclosures === null ? 'informativa non disponibile' : providerRecipients(disclosures)}. Solo file di testo UTF-8: fino a 1 MB per file, 10 file per messaggio, 20 MB di allegati attivi nel progetto.` : '';
  useLayoutEffect(() => {
    const element = note.current;
    setNoteClamped(element !== null && !noteOpen && element.scrollHeight > element.clientHeight + 1);
  }, [noteText, noteOpen]);
  // TUTORPREP: once the roadmap is approved the preparation conversation stays readable at the top of the first study conversation (and
  // where no node is in study yet), above the start of its log.
  const firstStudySessionId = snapshot.focus.sessions.filter((session) => session.kind === 'study').sort((first, second) => first.startedAt.localeCompare(second.startedAt))[0]?.sessionId;
  const preparationHistory = !away && snapshot.roadmap?.status === 'approved' && snapshot.preparation?.entries.length && (!sessionId || sessionId === firstStudySessionId)
    ? <section className="preparation-history" aria-label="Conversazione della preparazione" data-testid="preparation-history">
      <PreparationLog projectId={snapshot.projectId} conversation={snapshot.preparation} client={client} />
      <p role="separator" className="tutor-separator"><em>Fine della preparazione · roadmap approvata</em></p>
    </section> : null;
  const sectionsControl = sessionId && sections.length > 1 ? <div className="tutor-sections"
    onBlur={(event) => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setSectionsOpen(false);
    }}
    onKeyDown={(event) => {
      if (event.key !== 'Escape' || !sectionsOpen) return;
      event.preventDefault();
      setSectionsOpen(false);
      event.currentTarget.querySelector('button')?.focus();
    }}>
    <button type="button" className="ghost small tutor-sections-toggle" data-testid="tutor-sections-toggle" aria-label={`Nodi della chat (${sections.length})`} aria-expanded={sectionsOpen} aria-controls={`tutor-sections-${sessionId}`} onClick={() => setSectionsOpen((open) => !open)}><Icon name="map" />Nodi ({sections.length})</button>
    <nav id={`tutor-sections-${sessionId}`} className="tutor-sections-list" data-open={sectionsOpen || undefined} aria-label="Nodi della chat">
      <ol>{sections.map((section) => <li key={section.seq}><button type="button" className="ghost small" data-testid="tutor-section-link"
        aria-current={section === sections.at(-1) ? 'step' : undefined} disabled={loadingOlder} onClick={() => void showLocation({ kind: 'section', seq: section.seq })}>{nodeTitle(section.nodeId)}</button></li>)}</ol>
    </nav>
  </div> : null;
  const reads = shown?.reads?.filter((read) => !provisionals.some((item) => item.state === 'reading' && item.turnId === read.turnId)) ?? [];
  const sources = [...new Set(reads.flatMap((read) => read.sources).filter((source) => !source.startsWith('quaderno:') && !source.startsWith('web:')))];
  const retryBlocked = !!shown?.studyTurnId && verifyEntry === 'assessment';
  const turnFailureNotice = !away && snapshot.conversation?.status === 'failed' && <div role="alert" className="tutor-callout" data-tone="danger">
    <Icon name="error" />
    <p>{snapshot.conversation.message}.{snapshot.conversation.unavailability === 'reconnect_required' && <> <a href="/account" data-testid="tutor-failure-account">Account</a></>}</p>
    {retryBlocked && <p>Concludi la prova prima di riprovare.</p>}
    <button type="button" data-testid="tutor-retry-turn" disabled={pending || responding || retryBlocked} aria-busy={pending} onClick={() => void retryTurn()}><Icon name="repeat" />Riprova</button>
  </div>;
  return <section ref={conversationRef} className="tutor-conversation" aria-label="Conversazione di studio"
    onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !spontaneous.reading) return;
      event.preventDefault();
      spontaneous.back();
    }}>
    {teachBack.dialog}
    {spontaneous.dialog}
    {capstone && <CapstoneDialog {...capstone} anchor={localAnchor ?? capstone.anchor} snapshot={snapshot} close={() => {
      setCapstone(null);
      requestAnimationFrame(() => composer.current?.focus());
    }} />}
    {practiceTopic !== undefined && !away && <PracticePicker snapshot={snapshot} practice={practice} topic={practiceTopic} question={!!waitingQuestion}
      onStart={() => setText('')} close={() => { practice.reset(); setPracticeTopic(undefined); if (!practice.locked) composer.current?.focus(); }} />}
    <h2 className="visually-hidden">Conversazione</h2>
    {!spontaneous.reading && <SaveTutorSelection />}
    {phone && headSlot && sectionsControl ? createPortal(sectionsControl, headSlot) : sectionsControl}
    {away && <div role="alert" className="tutor-callout" data-tone="warning"><Icon name="alert" /><p>La sessione è passata a {activeTitle} in un’altra scheda.</p> <button type="button" className="primary" data-testid="tutor-follow-active-session" onClick={() => onFollow(false)}>Vai alla sessione attiva</button></div>}
    {!phone && turnFailureNotice}
    {!sessionId ? <div className="tutor-scroll">{preparationHistory}{cards && <div className="tutor-cards">{cards}</div>}{start ?? <EmptyState icon="map" title="Scegli un nodo dalla mappa per iniziare." />}</div> : <>
      <div className="tutor-scroll" ref={scroller} role={spontaneous.reading ? 'region' : undefined}
        aria-label={spontaneous.reading ? 'Messaggi da rileggere' : undefined} tabIndex={spontaneous.reading ? 0 : undefined}
        onScroll={(event) => {
          const element = event.currentTarget;
          atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
          element.toggleAttribute('data-follow-end', atEnd.current);
        }}>
        {olderCursor !== undefined ? <div className="tutor-older"><button type="button" className="ghost small" data-testid="tutor-show-older" disabled={loadingOlder} aria-busy={loadingOlder} onClick={() => void showOlder()}>Mostra messaggi precedenti</button></div> : preparationHistory}
        <fieldset className="tutor-history" disabled={spontaneous.reading || !!spontaneous.dialog}>
        {items.length === 0 && olderCursor === undefined && !responding && provisionals.length === 0 && !exercise && !away && <EmptyState icon="chat" title="Nessun messaggio ancora">
          <p>Scrivi al Tutor cosa vuoi capire o da dove vuoi partire: ti segue su questo nodo e propone le prove quando sei pronto.</p>
        </EmptyState>}
        {logOf(itemsAfter.length > 0 ? items.filter((item) => item.seq <= exercisePlace) : items)}
        {itemsAfter.length > 0 && exerciseBlock}
        {itemsAfter.length > 0 && logOf(itemsAfter)}
        {sources.length > 0 && <details className="tutor-reads">
          <summary data-testid={`tutor-reads-${reads[0]!.turnId}`}>Ha letto {sources.length} {sources.length === 1 ? 'fonte' : 'fonti'} <span aria-hidden="true">▸</span></summary>
          <ul>{sources.map((source) => <li key={source}>{readSourceLabel(source)}</li>)}</ul>
        </details>}
        {provisionals.filter((provisional) => provisional.state === 'reading').map((provisional) => <div key={`${provisional.turnId}:reads`} className="tutor-reading" role="status">
          {[...new Set(provisional.sources)].map((source) => <p key={source}>Sto leggendo {sourceBeingRead(source)}…</p>)}
        </div>)}
        {provisionals.filter((provisional) => provisional.turnId !== null).map((provisional) => provisional.state === 'provider_busy'
          ? <p key={`${provisional.turnId}:busy`} role="status">{provisional.text}</p>
          : provisional.state === 'revising'
          ? <p key={provisional.turnId} role="status" className="tutor-typing"><span className="tutor-typing-dots" aria-hidden="true"><i /><i /><i /></span>Il Tutor sta riformulando…</p>
          : provisional.text ? <div key={provisional.turnId} className="tutor-provisional" aria-hidden="true"><strong>Tutor:</strong> <TutorMarkdown text={provisional.text} /></div> : null)}
        {!away && !exerciseBlocking && !responding && latest?.author === 'tutor' && latest.action === 'ask' && !latest.open && answerOptions(latest)}
        {responding && <p role="status" className="tutor-typing"><span className="tutor-typing-dots" aria-hidden="true"><i /><i /><i /></span>Il Tutor sta rispondendo…</p>}
        {study && practiceTopic === undefined && (reserving || practice.recovery || practice.busy || practice.refusal) && <PracticeNotice practice={practice} />}
        {!away && !exerciseBlocking && sessionId && activeSession?.kind === 'study' && <WaitingPracticePanel key={sessionId} projectId={snapshot.projectId} sessionId={sessionId}
          turnId={shown?.turnId ?? undefined} waiting={shown?.status === 'responding'} client={client} requested={practice.refresh} onQuestion={practice.setTraining}
          focusPractice={(target) => { atEnd.current = false; focusPassage(target); }}
          focusComposer={() => composer.current?.focus()} onReply={reply ? () => void showLocation({ kind: 'entry', seq: reply.seq }) : undefined} />}
        {itemsAfter.length === 0 && exerciseBlock}
        {!away && !exerciseBlocking && shown?.turnId && snapshot.preparationStops?.some((stop) => stop.tutorTurnId === shown.turnId) &&
          <p role="status" className="tutor-note">Mentat non è riuscito a preparare l’esercizio. Puoi continuare la chat o scegliere «Prepara un nuovo esercizio» nel pannello degli esercizi.</p>}
        {resume && <section className="open-question" aria-label="Domanda da riprendere">
          <strong>Riprendiamo la domanda</strong>
          <TutorMarkdown text={resume.text} />
          {resume.options?.map((option) => <button key={option} data-testid="tutor-resume-option" type="button" onClick={() => void send(option, resume.entryId)}><InlineMarkdown text={option} /></button>)}
          <button type="button" data-testid="tutor-resume-reply" className="small" onClick={() => { setReplyTo({ entryId: resume.entryId, text: resume.text }); composer.current?.focus(); }}>Rispondi</button>
        </section>}
        {cards && !exercise && <div className="tutor-cards">{cards}</div>}
        {phone && turnFailureNotice}
        </fieldset>
      </div>
      <div className="tutor-dock">
        {exerciseInFlight && !away && teachBack.refusedGuide && teachBack.trigger}
        {message && <p role="alert" className="tutor-composer-alert">{message} <a href="/account" data-testid="tutor-error-account">Controlla modelli e provider</a></p>}
        {spontaneous.strip}
        {!exerciseBlocking && <form className="tutor-composer" onSubmit={submit} hidden={spontaneous.reading}><fieldset className="tutor-composer-fields" disabled={away !== null}>
          {showReturn && <div className="tutor-return" role="group" aria-label={`${clarification.paused ? 'Chiarimento in pausa' : 'Chiarimento'} su ${activeTitle}`} data-testid="tutor-return">
            <span>{clarification.paused ? 'In pausa' : activeTitle}</span>
            <button type="button" className="ghost small" data-testid="tutor-return-back" disabled={loadingOlder}
              onClick={() => void showLocation({ kind: 'study', seq: clarification.origin.seq, requestSeq: clarification.requestSeq })}>
              {clarification.origin.question ? 'Torna alla domanda' : 'Torna al messaggio'}
            </button>
            {clarification.paused && <button type="button" className="small" data-testid="tutor-return-review" disabled={loadingOlder} aria-label="Rivedi il chiarimento"
              onClick={() => void showLocation({ kind: 'help', seq: clarification.answer, requestSeq: clarification.requestSeq })}>Rivedi</button>}
            <button type="button" className="ghost small" data-testid="tutor-return-close" aria-label="Chiudi il chiarimento"
              onClick={() => { rephrases.navigate(clarification.requestSeq, 'close'); composer.current?.focus(); }}><Icon name="x" /></button>
          </div>}
          {replyTo && <p className="tutor-reply-to" aria-label="Domanda a cui rispondi"><Icon name="chat" /><span className="tutor-reply-text">Rispondi a: «{replyTo.text}»</span> <button type="button" className="ghost small" data-testid="tutor-reply-cancel" onClick={() => setReplyTo(null)}>Annulla</button></p>}
          {previousQuestion && newQuestion && <div className="tutor-exercise-confirm" role="group" aria-label="Destinazione della bozza">
            <p>La bozza era per «{previousQuestion.text}». La nuova domanda è «{newQuestion.text}». A quale rispondi?</p>
            <div className="tutor-exercise-confirm-actions">
              <button data-testid="tutor-draft-previous" ref={previousQuestionButton} type="button" onClick={() => { setReplyTo({ entryId: previousQuestion.entryId, text: previousQuestion.text }); composer.current?.focus(); }}>Alla precedente</button>
              <button data-testid="tutor-draft-latest" type="button" onClick={() => {
                if (newQuestion.open) setReplyTo({ entryId: newQuestion.entryId, text: newQuestion.text });
                else setDraftQuestion(newQuestion.entryId);
                composer.current?.focus();
              }}>Alla nuova</button>
            </div>
          </div>}
          {confirmingExercise && <div role="alertdialog" id={`${composerId}-exercise-confirm`} className="tutor-exercise-confirm" data-testid="tutor-exercise-confirm" aria-labelledby={`${composerId}-exercise-confirm-text`}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              setConfirmingExercise(false);
              askExerciseButton.current?.focus();
            }}>
            <p id={`${composerId}-exercise-confirm-text`}>Il Tutor ti ha fatto una domanda a cui non hai ancora risposto. Vuoi comunque un esercizio?</p>
            <div className="tutor-exercise-confirm-actions">
              <button ref={confirmFirst} type="button" className="primary" data-testid="tutor-exercise-answer-first" onClick={answerFirst}>Rispondi prima</button>
              <button type="button" data-testid="tutor-exercise-confirm-send" disabled={askBlocked} onClick={() => void sendShortcut(EXERCISE_REQUEST_MESSAGE)}>Chiedi l’esercizio</button>
            </div>
          </div>}
          {failure && failedRequest && failedCommand && !away && !exerciseInFlight && <FailedCommand command={failedCommand} topic={failedRequest.topic} original={everyEntry.find((entry) => entry.entryId === failedRequest.entryId)?.text}
            status={rephrases.sending.has(failedRequest.commandId) ? 'retrying' : failure.result} disabled={responding || commandPending}
            blockedReason={failedCommand.choice === 'simplify' ? assessmentBlock : undefined}
            onRetry={() => void rephrase(failedRequest.entryId, failedCommand, failedRequest)} onDiscard={discardFailedCommand} />}
          {parsed.kind !== 'text' && target && <CommandPanel id={`${composerId}-command`} parsed={parsed} target={target} active={active} replying={replyTo !== null || currentQuestion !== undefined || waitingQuestion !== undefined} withFiles={files.length > 0}
            onComplete={completeCommand} onCancel={cancelCommand} />}
          <label htmlFor={composerId} className="visually-hidden">Messaggio al Tutor</label>
          <div className="tutor-composer-box">
            {files.length > 0 && <ul className="tutor-files" aria-label="File da inviare">{files.map((file, index) => <li key={`${index}:${file.name}`}><Icon name="link" />{file.name}</li>)}</ul>}
            <div className="tutor-composer-row">
              <textarea ref={composer} id={composerId} data-testid="tutor-message" rows={1} placeholder={away ? undefined : activeSession?.kind === 'study' ? 'Scrivi al Tutor o digita /' : 'Scrivi al Tutor…'}
                aria-describedby={parsed.kind === 'text' || away ? `${composerId}-hint` : `${composerId}-command-status`} value={text} onChange={(event) => {
                  if (!text.trim()) setDraftQuestion(replyTo?.entryId ?? (draftTarget && draftTarget.seq > sectionStart ? draftTarget.entryId : null));
                  setText(event.target.value); setActiveOption(null);
                }} onKeyDown={keyDown}
                aria-autocomplete="list" aria-controls={parsed.kind === 'menu' && target?.kind === 'ready' ? `${composerId}-command-list` : undefined} aria-activedescendant={active ? commandOptionId(`${composerId}-command`, active) : undefined} />
              {/* The real file input stays in the DOM (visually hidden, still focusable); its label is the visible icon button. */}
              <div className="tutor-attach">
                <input ref={fileInput} id={fileInputId} className="visually-hidden" data-testid="tutor-attachments" type="file" multiple onChange={(event) => setFiles([...(event.target.files ?? [])])} />
                <label htmlFor={fileInputId} className="tutor-attach-button" title="Allega file di testo"><Icon name="link" /><span className="visually-hidden">Allega file di testo</span></label>
              </div>
              {/* TAUGHT: asking for an exercise is an ordinary message of the learner; the Tutor answers it (explaining first a target not covered yet). */}
              {/* While the Tutor comments an outcome the next exercise waits for it (TAUGHT): the button says so instead of asking. */}
              <button ref={askExerciseButton} type="button" className="tutor-exercise-button" data-testid="tutor-ask-exercise" title={askBlocked ? practice.message ?? 'Attendi la conferma.' : 'Chiedi un esercizio'} disabled={askBlocked}
                aria-expanded={waitingQuestion ? confirmingExercise : undefined} aria-controls={confirmingExercise ? `${composerId}-exercise-confirm` : undefined}
                onClick={() => { if (waitingQuestion) setConfirmingExercise(true); else void sendShortcut(EXERCISE_REQUEST_MESSAGE); }}><Icon name="target" /><span className="visually-hidden">{shown?.commentingExercise ? 'Chiedi un esercizio: il Tutor sta commentando la tua risposta' : 'Chiedi un esercizio'}</span></button>
              <div className="tutor-composer-actions">
                {responding && !away && <button type="button" className="ghost" data-testid="tutor-stop" aria-keyshortcuts="Alt+." disabled={stopping} aria-busy={stopping} onClick={() => void stopTurn()}><Icon name="x" />Ferma</button>}
                <button type="submit" className="tutor-send" data-testid="tutor-send" disabled={parsed.kind === 'text' ? !text.trim() : parsed.kind !== 'command' || !target || target.kind === 'unavailable'} aria-haspopup={opensDialog ? 'dialog' : undefined} aria-busy={(pending && text === '') || commandPending}><Icon name="arrowRight" />{teaching || opensDialog ? 'Apri' : 'Invia'}</button>
              </div>
            </div>
          </div>
          <div className="tutor-composer-meta">
            {study && <StudyCoachButton client={client} projectId={snapshot.projectId}
              chat={{ sessionId: activeSession.sessionId, activationVersion: snapshot.focus.activationVersion, conceptId: activeNodeId,
                turnId: shown?.sessionId === activeSession.sessionId ? shown.turnId : undefined, ready: activityReady }} />}
            {study && <ArtifactLibraryButton key={snapshot.projectId} client={client} projectId={snapshot.projectId} />}
            {study && !exerciseInFlight && teachBack.trigger}
            {!away && !responding && waitingQuestion && activeSession?.kind === 'study' && <button data-testid="tutor-hint" className="ghost small" type="button" disabled={pending} onClick={() => void sendShortcut(HINT_REQUEST_MESSAGE)}>Un indizio</button>}
            {text.length > 0 && <span className="tutor-composer-count" aria-hidden="true">{text.length} {text.length === 1 ? 'carattere' : 'caratteri'}</span>}
            <p id={`${composerId}-hint`} className="tutor-composer-hint">Invio per inviare · Maiusc+Invio per andare a capo · Ctrl/⌘+Invio per inviare sempre · Alt+. per fermare il Tutor{study && ' · / per i comandi'}</p>
          </div>
          {unsent.length > 0 && <ul className="tutor-unsent" aria-label="Messaggi non inviati">{unsent.map((entry) => <li key={entry.command.commandId}>
            <span style={{ whiteSpace: 'pre-wrap' }}>{entry.command.text}</span> <button type="button" className="small" data-testid={`tutor-resend-${entry.command.commandId}`} aria-label={`Reinvia il messaggio: ${entry.command.text}`} disabled={pending} onClick={() => void resend(entry)}><Icon name="repeat" />Reinvia</button>
          </li>)}</ul>}
        </fieldset></form>}
        {noteText && <div className="tutor-smallprint">
          <p ref={note} id={`${fileInputId}-note`} className="tutor-attach-note" data-open={noteOpen || undefined}>{noteText}</p>
          {(noteClamped || noteOpen) && <button type="button" className="ghost small tutor-note-toggle" data-testid="tutor-attach-note-toggle" aria-expanded={noteOpen} aria-controls={`${fileInputId}-note`} onClick={() => setNoteOpen((open) => !open)}>{noteOpen ? 'Mostra meno' : 'Mostra tutto'}</button>}
        </div>}
      </div>
    </>}
  </section>;
}
