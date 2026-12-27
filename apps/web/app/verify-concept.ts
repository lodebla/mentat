import { isTutorTopic, type Conversation, type ExerciseView, type ProjectSnapshot } from '@mentat/contract';
import { currentDraft, type Anchor } from './teach-back';
import { unrevealedStudy } from './tutor-commands';
import { evidence, substantive } from './verify-evidence';
import { advance, begin, type Case, type Entry, type Path, type PathEvent, type Start } from './verify-path';

export type VerifySource = Pick<ProjectSnapshot, 'projectId' | 'roadmap' | 'exercises' | 'studyLevels' | 'repositorySource'>;
export type Advice = 'none' | Start;
export type Subject = { kind: 'node'; id: string; title: string } | { kind: 'own'; title: string; context: string };
export type VerifyState =
  | { phase: 'search'; query: string }
  | { phase: 'plan'; subject: Subject; advice: Advice; start: Start }
  | { phase: 'run'; subject: Subject; firstCase: Case; path: Path };
export type VerifyEvent =
  | { type: 'search'; query: string }
  | { type: 'choose'; id: string }
  | { type: 'own'; context: string }
  | { type: 'start'; start: Start }
  | { type: 'confirm'; firstCase: Case; entry: Entry }
  | { type: 'respond'; event: PathEvent }
  | { type: 'change' };
export type VerifyAnchor = Anchor & { projectId: string; roadmapVersion: number; snapshotId?: string };

type Evaluated = Extract<ExerciseView, { phase: 'evaluated' }>;

function proposal(source: VerifySource) {
  return source.roadmap?.status === 'approved' ? source.roadmap.proposal : null;
}

function normalize(text: string) {
  return text.toLowerCase().normalize('NFC').replace(/\s+/g, ' ').trim();
}

export function verificationEntry(snapshot: ProjectSnapshot): VerifyAnchor | 'assessment' | null {
  const { conversation, focus, roadmap } = snapshot;
  const active = focus.sessions.find((session) => session.sessionId === focus.activeSessionId);
  if (active?.kind !== 'study' || !active.nodeId || roadmap?.status !== 'approved' || conversation?.sessionId !== active.sessionId) return null;
  if (conversation.exerciseInFlight || snapshot.pretest?.status === 'running' || snapshot.testOut?.status === 'running'
    || snapshot.exercises?.some((entry) => entry.sessionId && entry.phase !== 'evaluated' && entry.phase !== 'error')
    || snapshot.exercisePreparations?.some((entry) => entry.status === 'pending' && (entry.pendingTestOut || entry.pendingSessionId === active.sessionId))) return 'assessment';
  if (conversation.status !== 'idle' || !conversation.turnId) return null;
  return {
    sessionId: active.sessionId, expectedActivationVersion: focus.activationVersion, conceptId: active.nodeId,
    afterTurnId: conversation.studyTurnId ?? conversation.turnId, projectId: snapshot.projectId, roadmapVersion: roadmap.version,
    snapshotId: snapshot.repositorySource?.snapshot.snapshotId,
  };
}

export function verificationLabels(roadmap: VerifySource['roadmap']) {
  const nodes = roadmap?.proposal?.concepts ?? [];
  const titles = new Map(nodes.map((node) => [node.id, node.title]));
  const firstByCue = new Map<string, string>();
  const labels = new Map<string, string>();
  for (const [i, node] of nodes.entries()) {
    const after = node.prerequisiteIds.map((id) => titles.get(id)!).sort((a, b) => normalize(a).localeCompare(normalize(b))).join(', ');
    const cue = JSON.stringify([normalize(node.title), normalize(after)]);
    const first = firstByCue.get(cue);
    if (first !== undefined) {
      labels.delete(first);
    } else {
      firstByCue.set(cue, node.id);
      labels.set(node.id, `Nodo ${i + 1}${after ? ` · dopo ${after}` : ''}`);
    }
  }
  return labels;
}

export function matches(source: VerifySource, query: string): readonly { id: string; title: string }[] {
  const concepts = proposal(source)?.concepts ?? [];
  const wanted = query.trim();
  if (!wanted) return concepts;
  if (!isTutorTopic(wanted)) return [];
  const key = normalize(wanted);
  return concepts.filter((concept) => normalize(concept.title).includes(key));
}

export function suggest(source: VerifySource, subject: Subject): Advice {
  if (subject.kind === 'own') return 'none';
  const revisions = new Map<string, string>();
  for (const target of proposal(source)?.targets ?? []) {
    if (target.conceptId === subject.id) revisions.set(target.id, target.revision);
  }
  const copy = source.repositorySource?.snapshot.snapshotId;
  const sameCopy = (snapshotId?: string) => snapshotId === undefined || snapshotId === copy;
  const latest = source.exercises?.findLast((exercise): exercise is Evaluated => exercise.phase === 'evaluated' && !exercise.contestation
    && exercise.sessionId != null && exercise.projectId === source.projectId && revisions.get(exercise.targetId) === exercise.targetRevision
    && sameCopy(exercise.evidence.snapshotId) && sameCopy(exercise.item?.snapshotId));
  if (!latest) return 'none';
  if (latest.answer.kind === 'dont_know' || (latest.evidence.outcome === 'fail' && latest.item?.level === 1)) return 'recognize';
  const veryHard = latest.difficulty.status === 'recorded' && latest.difficulty.value === 'very_hard';
  const canTryCase = latest.evidence.outcome === 'pass' && !veryHard && !latest.evidence.afterClarification
    && !latest.clarifications?.length && (latest.item?.level ?? 0) >= 2 && (source.studyLevels?.[latest.targetId] ?? 0) >= 2;
  return canTryCase ? 'apply' : 'recall';
}

function plan(subject: Subject, advice: Advice): VerifyState {
  return { phase: 'plan', subject, advice, start: advice === 'none' ? 'recall' : advice };
}

function planNode(source: VerifySource, { id, title }: { id: string; title: string }) {
  const subject: Subject = { kind: 'node', id, title };
  return plan(subject, suggest(source, subject));
}

export function openVerification(source: VerifySource, topic?: string): VerifyState {
  const query = topic?.trim() ?? '';
  const found = matches(source, query);
  const only = found.length === 1 ? found[0] : undefined;
  return query && only && normalize(only.title) === normalize(query) ? planNode(source, only) : { phase: 'search', query };
}

export function transition(state: VerifyState, event: VerifyEvent, source: VerifySource): VerifyState {
  switch (state.phase) {
    case 'search': {
      if (event.type === 'search') return { phase: 'search', query: event.query };
      if (event.type === 'choose') {
        const node = matches(source, state.query).find((concept) => concept.id === event.id);
        return node && verificationLabels(source.roadmap).has(node.id) ? planNode(source, node) : state;
      }
      if (event.type !== 'own') return state;
      const title = state.query.trim();
      const context = event.context.trim();
      const distinct = isTutorTopic(title) && isTutorTopic(context) && normalize(title) !== normalize(context);
      return distinct ? plan({ kind: 'own', title, context }, 'none') : state;
    }
    case 'plan':
      if (event.type === 'change') return { phase: 'search', query: '' };
      if (event.type === 'start') return { ...state, start: event.start };
      if (event.type === 'confirm') return {
        phase: 'run', subject: state.subject, firstCase: event.firstCase, path: begin(state.start, event.firstCase, event.entry),
      };
      return state;
    case 'run': {
      if (event.type !== 'respond') return state;
      const path = advance(state.path, event.event, state.firstCase);
      return path === state.path ? state : { ...state, path };
    }
  }
}

export function currentContext(original: VerifyAnchor, current: VerifyAnchor | null) {
  return current !== null && currentDraft(original, current) && original.projectId === current.projectId
    && original.roadmapVersion === current.roadmapVersion && original.snapshotId === current.snapshotId;
}

export function currentVerification(original: VerifyAnchor, current: VerifyAnchor | null, state: VerifyState, source: VerifySource) {
  return currentContext(original, current) && (state.phase !== 'plan' || state.advice === suggest(source, state.subject));
}

export type TabMark = { available: false } | { available: true; turn: string | null };
type TutorEntry = Conversation['entries'][number];

function guiding(entry: TutorEntry) {
  return entry.action !== 'ask' || !!entry.hint || !!entry.options?.length || !!entry.artifacts?.length || !!entry.rephraseOf || !!entry.teachBack
    || !!entry.citations?.length || !!entry.webResources?.length;
}

export function markKey(anchor: VerifyAnchor, subject: { kind: 'node'; id: string } | { kind: 'own' }) {
  return `mentat:verify:${anchor.sessionId}:${subject.kind === 'node' ? `node:${subject.id}` : 'own'}`;
}

export function startEntry(entries: readonly TutorEntry[], anchor: VerifyAnchor, subject: Subject, mark: TabMark): Entry {
  for (let i = entries.length - 1; i >= 0; i--) {
    const last = entries[i]!;
    if (last.author !== 'tutor' || unrevealedStudy(last)) continue;
    const guide = last.teachBack && 'role' in last.teachBack && last.teachBack.role === 'socratic' ? last.teachBack : null;
    const about = guide ? guide.conceptId : last.questionNodeId ?? last.nodeId ?? anchor.conceptId;
    const feedback = subject.kind === 'own' ? !!last.feedbackNodeId : last.feedbackNodeId === subject.id;
    if (feedback || (guiding(last) && (subject.kind === 'own' || about === subject.id))) return 'recent';
    if (!guide) break;
  }
  if (!mark.available) return 'unavailable';
  return mark.turn === anchor.afterTurnId ? 'recent' : 'fresh';
}

export function exposed(path: Path) {
  if (path.phase === 'extend') return path.extra.copied;
  if (path.phase !== 'question' || path.copied) return true;
  if (path.pairedWith) return false;
  return evidence(path).kind === 'guided' || path.previous.some(({ answer }) => substantive(answer));
}
