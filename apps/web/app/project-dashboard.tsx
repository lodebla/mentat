'use client';

import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { PROVIDER_ROLE_NAMES, type NextNodeRequest, type ProjectEvent, type CreateProjectRequest, type ProjectSnapshot, type ProjectSummary, type ProvisionalProjectEvent, type ProviderDisclosure, type RepositoryImportReportView, type ReviewPlanView, type Session, type SessionClosure, type TesterViewState } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId, observeProjectArchiveConflicts, type ProjectsSubscription } from '@mentat/sdk';
import { CloseAccountView } from './account-boundary';
import { CapstoneAccount, pruneCapstoneDrafts } from './capstone-storage';
import { GoalDraftSchema, readTabDraft, saveTabDraft } from './preparation-draft';
import { PreparationSteps } from './performance-editor';
import { applyProvisionalEvent, clearProjectProvisionals, clearWorkProvisional, expireProvisionals, provisionalKey, reconcileProvisionals, type ProvisionalDisplay } from './provisional-state';
import { RoadmapReview } from './roadmap-review';
import { PreparationConversation } from './preparation-conversation';
import { TutorDraftContext, TutorDrafts } from './tutor-drafts';
import { learnerError } from './learner-error';
import { RoadmapMap } from './roadmap-map';
import type { AwayView } from './tutor-conversation';
import { ExampleDrafts } from './worked-example';
import { PretestPanel } from './assessment-panels';
import { SearchExclusion } from './search-exclusion';
import { WebSearchSettings } from './web-search';
import { StudyCoachButton } from './study-coach';
import { ArtifactLibraryButton } from './artifact-library';
import { LearnMentat } from './learn-mentat';
import { TesterElo, TesterEloCalibration } from './tester-elo';
import { TesterSelections } from './tester-selections';
import { TesterOperations } from './tester-operations';
import { TesterReviewerCalibration } from './tester-reviewer-calibration';
import { TesterMemory } from './tester-memory';
import { nextEloRevisions, type EloReadingSignal } from './tester-elo-events';
import { nextPoolRevisions } from './tester-pool-events';
import { TesterPoolDiagnostics } from './tester-pool-diagnostics';
import { TesterPool } from './tester-pool';
import { ProgressReadingPanel } from './progress-reading';
import { PersonalDashboardPanel } from './personal-dashboard';
import { CostsPanel } from './costs-reading';
import { LeaveExerciseDialog } from './leave-exercise-dialog';
import { providerRecipients } from './attachments-view';
import { projectListChanges, refreshesSnapshot, type DashboardSnapshot } from './dashboard-events';
import { ReviewSession } from './review-session';
import { nextStudyStep, suspendedStudySession } from './session-choice';
import { TodayPlan } from './today-plan';
import { RepositoryUpdate } from './repository-update';
import { ArchivedProjects, ArchiveProjectControl } from './project-archive';
import { ProjectOverview } from './project-overview';
import { QaSurface, useQaLog } from './qa-panel';
import { announceCurrentNodes, announceCurrentProject, announceProjects } from './app-shell';
import { Badge, Callout, Disclosure, Field, TabPanel, Tabs, type TabItem } from './ui';
import { Icon } from './icons';
import { openWorkspace, projectHomeHash, restoreWorkspaceHash, workspaceHash, workspaceScreen, type WorkspaceTab } from './workspace-nav';
import { projectState } from './project-state';
import { ProjectNotebook, type NotebookRevision } from './notebook-context';
import { NotebookPage } from './notebook-page';

const WORKSPACE_TABS: readonly TabItem[] = [
  { id: 'percorso', label: 'Roadmap', icon: 'map', testId: 'workspace-tab-percorso' },
  { id: 'notebook', label: 'Notebook', icon: 'book', testId: 'workspace-tab-notebook' },
  { id: 'ripasso', label: 'Ripasso', icon: 'repeat', testId: 'workspace-tab-ripasso' },
  { id: 'progressi', label: 'Progressi', icon: 'chart', testId: 'workspace-tab-progressi' },
  { id: 'obiettivi', label: 'Competenze', icon: 'target', testId: 'workspace-tab-obiettivi' },
  { id: 'repository', label: 'Repository', icon: 'branch', testId: 'workspace-tab-repository' },
  { id: 'sessioni', label: 'Sessioni', icon: 'clock', testId: 'workspace-tab-sessioni' },
];

const PROGRESS_VIEWS: readonly TabItem[] = [
  { id: 'progressi', label: 'Lettura', testId: 'progress-view-lettura' },
  { id: 'esperienza', label: 'Esperienza e affidabilità', testId: 'progress-view-esperienza' },
  { id: 'costi', label: 'Consumi', testId: 'progress-view-costi' },
];

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

function parseWorkspaceHash(hash: string): { projectId: string; tab: WorkspaceTab } | 'new-project' | null {
  if (hash === '#new-project') return 'new-project';
  const repository = new RegExp(`^#repository-(${UUID})$`, 'i').exec(hash);
  if (repository) return { projectId: repository[1]!, tab: 'repository' };
  // «Roadmap» may carry the view open over it (`:studio`, `:mappa`, `:nodo/<id>`): the map reads it, the page is the same.
  const project = new RegExp(`^#project-(${UUID})(?:-(notebook|ripasso|progressi|esperienza|costi|obiettivi|sessioni)(?:/[^#]*)?|:.*)?$`, 'i').exec(hash);
  if (project) return { projectId: project[1]!, tab: (project[2] as WorkspaceTab | undefined) ?? 'percorso' };
  return null;
}

interface PendingFocusCommand {
  readonly commandId: string;
  readonly expectedActivationVersion: number;
  readonly nodeId: string;
  readonly sessionId?: string;
  readonly newChat?: true;
  readonly access?: 'recommendation' | 'learner_request';
  readonly dontKnowExerciseId?: string;
}

interface FocusAttempt {
  readonly command: PendingFocusCommand;
  readonly confirmation: string;
  confirmed: boolean;
  onConfirmation?: (message: string) => void;
}

function isPendingCommand(value: unknown): value is CreateProjectRequest {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const goal = candidate.goal;
  if (typeof goal !== 'object' || goal === null) return false;
  const values = goal as Record<string, unknown>;
  return typeof candidate.commandId === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidate.commandId)
    && (candidate.scorePredictions === undefined || candidate.scorePredictions === true)
    && typeof candidate.topic === 'string'
    && typeof values.expectedKnowledge === 'string'
    && typeof values.expectedCapabilities === 'string';
}

function restorePendingCommand(storageKey: string, recoverOtherTab: boolean): CreateProjectRequest | null {
  try {
    // Keep a durable copy per command. A reload prefers this tab's command; a reopened browser can still recover one.
    const own = sessionStorage.getItem(storageKey);
    const ownKey = own && localStorage.getItem(`${storageKey}.${own}`) !== null ? `${storageKey}.${own}` : null;
    if (!recoverOtherTab && !ownKey) return null;
    const key = ownKey ?? Object.keys(localStorage).find((candidate) => candidate.startsWith(`${storageKey}.`)) ?? storageKey;
    const stored = localStorage.getItem(key);
    if (!stored) return null;
    const value: unknown = JSON.parse(stored);
    if (isPendingCommand(value)) {
      if (key === storageKey) {
        localStorage.setItem(`${storageKey}.${value.commandId}`, stored);
        localStorage.removeItem(storageKey);
      }
      sessionStorage.setItem(storageKey, value.commandId);
      return value;
    }
    localStorage.removeItem(key);
  } catch {
    return null;
  }
  return null;
}

function savePendingCommand(storageKey: string, command: CreateProjectRequest): void {
  try {
    localStorage.setItem(`${storageKey}.${command.commandId}`, JSON.stringify(command));
    sessionStorage.setItem(storageKey, command.commandId);
  } catch {
    // The current page can still retry the in-memory command if browser storage is unavailable.
  }
}

function clearPendingCommand(storageKey: string, commandId: string): void {
  try {
    localStorage.removeItem(`${storageKey}.${commandId}`);
    sessionStorage.removeItem(storageKey);
  } catch {
    // The persisted copy is best-effort; command receipts remain authoritative on the server.
  }
}

function pendingCommandStorageKey(accountId: string): string {
  return `mentat.pending-project-command.${accountId}`;
}

interface ProjectDashboardProps {
  readonly account: Session;
  readonly initialProjects: readonly ProjectSummary[];
  readonly localRepositoriesEnabled: boolean;
  readonly testerViewEnabled: boolean;
}

function summaryFromSnapshot(snapshot: ProjectSnapshot): ProjectSummary {
  return {
    projectId: snapshot.projectId,
    topic: snapshot.topic,
    status: snapshot.status,
    asOfSeq: snapshot.asOfSeq,
    ...(snapshot.archivedAt !== undefined ? { archivedAt: snapshot.archivedAt } : {}),
  };
}

/** A node as the learner knows it: its title in the roadmap. The identifier shows only when the roadmap has no node with it. */
function nodeName(snapshot: ProjectSnapshot, nodeId: string | undefined): string {
  const title = snapshot.roadmap?.proposal?.concepts.find((concept) => concept.id === nodeId)?.title;
  return title ? `«${title}»` : nodeId ?? 'sconosciuto';
}

function providerDisclosureText(disclosures: readonly ProviderDisclosure[] | null): string {
  if (disclosures === null) return 'informativa non disponibile';
  if (disclosures.length === 0) return 'nessun provider configurato';
  return disclosures.map((item) => `${item.provider} ${item.model} (${PROVIDER_ROLE_NAMES[item.role]})`).join(', ');
}

export default function ProjectDashboard({ account, initialProjects, localRepositoriesEnabled, testerViewEnabled }: ProjectDashboardProps) {
  const closeAccountView = useContext(CloseAccountView)!;
  const client = useMemo(() => new MentatClient({ async fetch(input, init) {
    if (typeof input !== 'string' || (input !== '/api/projects' && !input.startsWith('/api/projects?'))) return fetch(input, init);
    const headers = new Headers(init?.headers);
    headers.set('x-mentat-account', account.accountId);
    const response = await fetch(input, { ...init, headers });
    if (response.status === 401 || response.headers.get('x-mentat-account-changed') === '1') closeAccountView();
    return response;
  } }), [account.accountId, closeAccountView]);
  const [drafts] = useState(() => new TutorDrafts());
  const [projects, setProjects] = useState<readonly ProjectSummary[]>(initialProjects);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  useEffect(() => { announceProjects(projects); }, [projects]);
  const [testerView, setTesterView] = useState<TesterViewState | null>(null);
  const qa = useQaLog(testerView?.active === true);
  // I20: the project whose sheet (study, outcome) is open; the QA surface moves inside it, since the rest of the page is inert.
  const [dialogProject, setDialogProject] = useState<string | null>(null);
  const { fact: qaFact, resync: qaResync } = qa;
  // Per project, how many events that can change the tester Elo panels arrived: the panels load again when it moves.
  const [eloRevisions, setEloRevisions] = useState<ReadonlyMap<string, number>>(new Map());
  const [poolRevisions, setPoolRevisions] = useState<ReadonlyMap<string, number>>(new Map());
  const [projectSnapshots, setProjectSnapshots] = useState<ReadonlyMap<string, DashboardSnapshot>>(() => new Map());
  const [notebookRevisions, setNotebookRevisions] = useState<ReadonlyMap<string, NotebookRevision>>(() => new Map());
  const invalidateNotebook = useCallback((projectId: string, status?: NotebookRevision['status']) => {
    setNotebookRevisions(current => {
      const previous = current.get(projectId);
      const version = previous?.version ?? 0;
      return new Map(current).set(projectId, {
        version: !status || status === 'ready' ? version + 1 : version,
        status: status ?? previous?.status ?? 'ready',
      });
    });
  }, []);
  const snapshotsRef = useRef(projectSnapshots);
  snapshotsRef.current = projectSnapshots;
  // The session this tab keeps showing, read-only, after another tab moved the project to a different node.
  const [away, setAway] = useState<ReadonlyMap<string, AwayView>>(() => new Map());
  // T19: the closure cards of the sessions ended while this tab was open, by session; the study view showing that session turns into its card.
  const [closures, setClosures] = useState<ReadonlyMap<string, SessionClosure>>(() => new Map());
  const ownFocusCommands = useRef(new Set<string>());
  const [provisionalTurns, setProvisionalTurns] = useState<ReadonlyMap<string, ProvisionalDisplay>>(() => new Map());
  const [resumeRequest, setResumeRequest] = useState<{ projectId: string; exerciseId: string; nonce: number } | null>(null);
  const [reviewFocus, setReviewFocus] = useState<{ projectId: string; plan: ReviewPlanView }>();
  // V11: the reviews «Non ora» hid in this visit; a new load of the page is a new visit and shows them again.
  const [notNow, setNotNow] = useState<ReadonlySet<string>>(() => new Set());
  const [leaving, setLeaving] = useState<{ projectId: string; nodeId: string; sessionId?: string; access?: 'recommendation' | 'learner_request'; exerciseId: string; expectedActivationVersion: number; onConfirmation?: (message: string) => void; newChat?: true } | null>(null);
  // «Parti da qui», «Studia questo nodo» and «Prosegui comunque» open the study view when the confirmed focus reaches `atVersion` on that node, never from the command's answer.
  const [studyRequest, setStudyRequest] = useState<{ projectId: string; nodeId: string; atVersion: number } | null>(null);
  // I11: «vai al nodo» of the personal dashboard is `#nodo/<projectId>/<nodeId>`: the roadmap of that project opens the node by its id.
  const [nodeRequest, setNodeRequest] = useState<{ projectId: string; nodeId: string } | null>(null);
  const goalKey = `mentat.project-draft.${account.accountId}`;
  const [goals, setGoals] = useState({ topic: '', expectedKnowledge: '', expectedCapabilities: '' });
  const [goalsSaved, setGoalsSaved] = useState(true);
  const { topic, expectedKnowledge, expectedCapabilities } = goals;
  function editGoals(next: typeof goals) {
    setGoals(next);
    setGoalsSaved(saveTabDraft(goalKey, next.topic || next.expectedKnowledge || next.expectedCapabilities ? next : null));
  }
  const [nodeIds, setNodeIds] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [pending, setPending] = useState<CreateProjectRequest | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  // The workspace in view (project and tab) follows the address; the composer opens on demand once projects exist.
  const [view, setView] = useState<{ projectId: string | null; tab: WorkspaceTab }>({ projectId: null, tab: 'percorso' });
  const [composerOpen, setComposerOpen] = useState(false);
  // The place of «Oggi» an address asked for: it takes the focus once the page shows it.
  const [arrival, setArrival] = useState<{ place: 'today' | 'composer'; nonce: number } | null>(null);
  const [learnOpen, setLearnOpen] = useState(false);
  // One stream for every project of the page (HTTP/1.1 gives a page six connections per origin).
  const streams = useRef<ProjectsSubscription | null>(null);
  const archivedProjects = useRef(new Set<string>());
  const [archiveRevision, setArchiveRevision] = useState(0);
  const minimumSnapshotSeq = useRef(new Map<string, number>());
  const [repositoryUrls, setRepositoryUrls] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [localProject, setLocalProject] = useState<string | null>(null);
  const [localRepositories, setLocalRepositories] = useState<readonly string[] | null>(null);
  const [localSelection, setLocalSelection] = useState('');
  const [localProviders, setLocalProviders] = useState<readonly ProviderDisclosure[] | null>(null);
  const [localError, setLocalError] = useState(false);
  const [repositoryBusy, setRepositoryBusy] = useState<string | null>(null);
  const [repositoryReportReasons, setRepositoryReportReasons] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [repositoryReports, setRepositoryReports] = useState<ReadonlyMap<string, RepositoryImportReportView>>(() => new Map());
  const [repositoryReferences, setRepositoryReferences] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [repositoryPrivate, setRepositoryPrivate] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [repositoryTokens, setRepositoryTokens] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [providerDisclosures, setProviderDisclosures] = useState<readonly ProviderDisclosure[] | null>(null);
  // The instance runs some roles on the requester's own ChatGPT subscription and this account has not linked one.
  const [chatGptMissing, setChatGptMissing] = useState(false);
  const chatGptMissingRef = useRef(false);
  chatGptMissingRef.current = chatGptMissing;
  const [repositoryHistory, setRepositoryHistory] = useState<ReadonlyMap<string, { events: readonly ProjectEvent[]; nextBefore: number | null }>>(() => new Map());
  const pendingFocusCommands = useRef(new Map<string, FocusAttempt>());
  const staleFocusProjects = useRef(new Set<string>());
  const active = useRef(false);
  /** Attachments the loaded snapshots already list, or whose refresh is on its way. */
  const knownAttachments = useRef(new Set<string>());
  const attachmentsSeq = useRef(new Map<string, number>());
  const pendingStorageKey = pendingCommandStorageKey(account.accountId);

  useEffect(() => {
    let mounted = true;
    void client.getProviderDisclosures().then(async (items) => {
      if (!mounted) return;
      setProviderDisclosures(items);
      // Subscription roles run on a ChatGPT link: the requester's own, or the administrator's when the instance extends providers.
      // With neither, every call fails, so the page says so up front.
      if (!items.some((item) => item.accessMode === 'subscription')) return;
      const status = await client.getPersonalProviderStatus();
      if (mounted) setChatGptMissing(status.state === 'not_connected');
    }).catch(() => undefined);
    return () => { mounted = false; };
  }, [client]);

  // Before the layout effect below that reads the view from the hash.
  useLayoutEffect(() => { restoreWorkspaceHash(); }, []);

  useEffect(() => {
    const readNodeRequest = () => {
      const match = /^#nodo\/([^/]+)\/(.+)$/.exec(window.location.hash);
      if (!match) return;
      setNodeRequest({ projectId: match[1]!, nodeId: decodeURIComponent(match[2]!) });
      // The hash is consumed: the same link opens the node again, and a reload does not.
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    };
    readNodeRequest();
    window.addEventListener('hashchange', readNodeRequest);
    return () => window.removeEventListener('hashchange', readNodeRequest);
  }, []);

  useEffect(() => {
    const draft = readTabDraft(goalKey, GoalDraftSchema);
    const restored = restorePendingCommand(pendingStorageKey, !draft);
    if (restored) {
      setPending(restored);
      setGoals({ topic: restored.topic, ...restored.goal });
      setMessage('Il comando precedente non è stato confermato. Puoi riprenderlo con lo stesso identificatore.');
    } else if (draft) setGoals(draft);
    setHydrated(true);
  }, [goalKey, pendingStorageKey]);

  const applySnapshot = useCallback((snapshot: ProjectSnapshot) => {
    for (const attachment of snapshot.attachments ?? []) knownAttachments.current.add(attachment.attachmentId);
    if (archivedProjects.current.has(snapshot.projectId)) return;
    if (snapshot.asOfSeq < (minimumSnapshotSeq.current.get(snapshot.projectId) ?? 0)) return;
    const summary = summaryFromSnapshot(snapshot);
    // An update keeps the project where it is in the list: moved to the top, the menu changed order under the learner's finger.
    setProjects((current) => {
      const existing = current.find((project) => project.projectId === summary.projectId);
      if (!existing) return [summary, ...current];
      return existing.asOfSeq > summary.asOfSeq ? current : current.map((project) => (project.projectId === summary.projectId ? summary : project));
    });
    setProjectSnapshots((current) => {
      const existing = current.get(snapshot.projectId);
      if (existing && existing.asOfSeq > snapshot.asOfSeq) return current;
      return new Map(current).set(snapshot.projectId, snapshot);
    });
    setProvisionalTurns((current) => reconcileProvisionals(current, snapshot));
  }, []);

  // «Inizia» and «Sessione lampo» of «Oggi» lead to the session in the project: its snapshot is read again and the review gets the focus.
  const startedFromToday = useCallback(async (projectId: string) => {
    const snapshot = await client.getProject(projectId);
    if (archivedProjects.current.has(projectId)) return;
    applySnapshot(snapshot);
    openWorkspace(projectId, 'ripasso');
    // The review section renders once the snapshot is applied and its tab is shown: the focus waits for it, for a few frames.
    let frames = 0;
    const focusReview = () => {
      const section = document.getElementById(`review-${projectId}`);
      if (section) section.focus();
      else if (++frames < 60) window.requestAnimationFrame(focusReview);
    };
    window.requestAnimationFrame(focusReview);
  }, [applySnapshot, client]);

  const reloadTesterReadings = useCallback((signal: EloReadingSignal) => {
    setEloRevisions((current) => nextEloRevisions(current, signal));
    setPoolRevisions((current) => nextPoolRevisions(current, signal));
  }, []);

  // The receipt, a stream fact, a rejected command and a fresh list can all report the same archiving.
  const forgetArchivedProject = useCallback((projectId: string) => {
    if (archivedProjects.current.has(projectId)) return;
    archivedProjects.current.add(projectId);
    pendingFocusCommands.current.delete(projectId);
    setLeaving((current) => current?.projectId === projectId ? null : current);
    setStudyRequest((current) => current?.projectId === projectId ? null : current);
    setResumeRequest((current) => current?.projectId === projectId ? null : current);
    setNodeRequest((current) => current?.projectId === projectId ? null : current);
    setReviewFocus((current) => current?.projectId === projectId ? undefined : current);
    streams.current?.unfollow(projectId);
    setProjects((current) => current.filter((project) => project.projectId !== projectId));
    setProjectSnapshots((current) => {
      const next = new Map(current);
      next.delete(projectId);
      return next;
    });
    setProvisionalTurns((current) => clearProjectProvisionals(current, projectId));
    setRepositoryReports((current) => {
      const next = new Map(current);
      next.delete(projectId);
      return next;
    });
    setArchiveRevision((current) => current + 1);
    const target = parseWorkspaceHash(window.location.hash);
    if (target !== null && target !== 'new-project' && target.projectId === projectId) {
      window.history.replaceState(null, '', '#today');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      setMessage('Il progetto è stato archiviato: lo trovi in «Progetti archiviati».');
    }
  }, []);

  // One read of a project at a time: events arriving meanwhile ask for one more read after it, never a pile of parallel reads
  // that would hold the learner's commands back (HTTP/1.1 gives a page six connections per origin, one held by the stream).
  const refreshing = useRef(new Map<string, { again: boolean; failure: string }>());
  const refreshProject = useCallback((projectId: string, failure: string) => {
    const running = refreshing.current.get(projectId);
    if (running) { running.again = true; running.failure = failure; return; }
    const state = { again: false, failure };
    refreshing.current.set(projectId, state);
    const read = () => {
      void client.getProject(projectId)
        .then((snapshot) => {
          if (!active.current) return;
          // Events applied while it was read moved the shown snapshot past it: it is discarded, so it is read again, or what it was read
          // for (the coverage an explanation added, a preparation's end) would wait for an unrelated refresh.
          if (snapshot.asOfSeq < (snapshotsRef.current.get(projectId)?.asOfSeq ?? 0)) state.again = true;
          applySnapshot(snapshot);
        }, () => { if (active.current && !archivedProjects.current.has(projectId)) setMessage(state.failure); })
        .finally(() => {
          if (state.again && active.current && !archivedProjects.current.has(projectId)) { state.again = false; read(); } else refreshing.current.delete(projectId);
        });
    };
    read();
  }, [applySnapshot, client]);

  const applyEvent = useCallback((event: ProjectEvent) => {
    reloadTesterReadings({ kind: 'event', projectId: event.projectId, type: event.type });
    if (event.type === 'project_archived') {
      forgetArchivedProject(event.projectId);
      return;
    }
    if (event.type === 'session_support_deleted' || event.type === 'project_support_deleted') {
      minimumSnapshotSeq.current.set(event.projectId, Math.max(
        minimumSnapshotSeq.current.get(event.projectId) ?? 0, event.seq,
      ));
      pendingFocusCommands.current.delete(event.projectId);
      // The conversation a tab kept showing read-only is a copy of what was just erased: it goes with it.
      setAway((current) => { if (!current.has(event.projectId)) return current; const next = new Map(current); next.delete(event.projectId); return next; });
      setProjectSnapshots((current) => {
        const next = new Map(current);
        next.delete(event.projectId);
        return next;
      });
      setProvisionalTurns((current) => clearProjectProvisionals(current, event.projectId));
      void client.getProject(event.projectId).then((snapshot) => {
        if (active.current) applySnapshot(snapshot);
      }).catch(() => {
        if (active.current) setMessage('Il supporto è stato cancellato. Ricarica per riallineare il progetto.');
      });
      setMessage('Il supporto è stato cancellato su richiesta.');
      return;
    }
    if (event.seq < (minimumSnapshotSeq.current.get(event.projectId) ?? 0)) return;
    if (event.type === 'exercise_evaluation_completed' || event.type === 'exercise_evaluation_contested' ||
        event.type === 'roadmap_patch_applied' || (event.type === 'study_coach_changed' && !event.causedBy)) {
      window.dispatchEvent(new CustomEvent('mentat:study-results', { detail: event.projectId }));
    }
    if (
      event.type === 'project_creation_accepted'
      || event.type === 'project_created'
      || event.type === 'project_creation_failed'
      || event.type === 'repository_import_accepted'
      || event.type === 'repository_reference_selection_required'
      || event.type === 'repository_redirect_required'
      || event.type === 'repository_import_failed'
      || event.type === 'repository_import_succeeded'
      || event.type === 'repository_import_cancelled'
      || event.type === 'repository_update_accepted'
      || event.type === 'repository_update_completed'
      || event.type === 'repository_update_failed'
      || event.type === 'repository_references_refreshed'
      || event.type === 'repository_reference_refresh_failed'
      || event.type === 'repository_credential_disconnected'
      || event.type === 'repository_credential_connected'
      || event.type === 'performances_confirmed'
      || event.type === 'performance_proposal_accepted'
      || event.type === 'performance_proposal_completed'
      || event.type === 'performance_proposal_failed'
      || event.type === 'roadmap_generation_accepted'
      || event.type === 'roadmap_generation_completed'
      || event.type === 'roadmap_generation_failed'
      || event.type === 'roadmap_approved'
      || event.type === 'roadmap_patch_requested'
      || event.type === 'roadmap_patch_proposed'
      || event.type === 'roadmap_patch_applied'
      || event.type === 'roadmap_patch_failed'
      || event.type === 'project_search_exclusion_changed'
    ) {
      applySnapshot(event.data);
      const confirmedTurnId = event.refs.turnId;
      if (confirmedTurnId) {
        setProvisionalTurns((current) => {
          const next = new Map(current);
          next.delete(provisionalKey(event.projectId, 'turn', confirmedTurnId));
          return next;
        });
      }
      if (event.type.startsWith('repository_') && event.type !== 'repository_import_accepted' && event.refs.workId) {
        const workId = event.refs.workId;
        setProvisionalTurns((current) => {
          const next = new Map(current);
          next.delete(provisionalKey(event.projectId, 'work', workId));
          return next;
        });
      }
      if (event.type === 'project_creation_accepted') {
        setMessage(`Progetto in creazione: ${event.data.topic}.`);
      } else if (event.type === 'project_created') {
        setMessage(`Progetto creato: ${event.data.topic}.`);
      } else if (event.type === 'project_creation_failed') {
        setMessage(`Creazione non riuscita: ${event.data.topic}.`);
      } else if (event.type === 'repository_import_accepted') {
        setMessage('Importazione del repository accettata.');
      } else if (event.type === 'repository_reference_selection_required') {
        setMessage('Scegli un branch, tag o commit per continuare l’importazione.');
      } else if (event.type === 'repository_redirect_required') {
        setMessage('Il repository si è spostato. Scegli se usare il nuovo indirizzo.');
      } else if (event.type === 'repository_import_failed') {
        setMessage(learnerError(event.data.repositoryImport?.errorCode, event.data.repositoryImport?.message));
      } else if (event.type === 'repository_import_cancelled' && event.data.repositoryUpdate?.operation === 'exclusions'
        && event.data.repositoryUpdate.updateId === event.refs.repositoryImportId) {
        setMessage('Applicazione delle esclusioni annullata dal learner.');
      } else if (event.type === 'repository_import_cancelled') {
        setMessage(event.data.repositoryImport?.message ?? 'Importazione annullata dal learner.');
      } else if (event.type === 'repository_update_accepted') {
        setMessage('Aggiornamento del repository accettato.');
      } else if (event.type === 'repository_update_completed' || event.type === 'repository_update_failed') {
        setMessage((event.data.repositoryUpdate?.message ?? 'Aggiornamento del repository concluso.').replaceAll('`', ''));
      } else if (event.type === 'repository_reference_refresh_failed') {
        setMessage('Non è stato possibile verificare i nuovi riferimenti. Il resoconto della copia resta disponibile.');
      } else if (event.type === 'performances_confirmed' || event.type === 'roadmap_approved' || event.type === 'roadmap_patch_applied') {
        if (event.type === 'roadmap_approved') drafts.closePreparation(event.projectId);
        setMessage('');
      } else if (event.type === 'performance_proposal_accepted' || event.type === 'performance_proposal_completed'
        || event.type === 'roadmap_generation_accepted' || event.type === 'roadmap_generation_completed') {
        // The step's own card says it, where the learner is looking: the page does not say it a second time.
      } else if (event.type === 'performance_proposal_failed') {
        if (chatGptMissingRef.current) setMessage('La proposta non è partita: collega il tuo account ChatGPT in Account › Modelli e provider.');
      } else if (event.type === 'roadmap_generation_failed') {
        if (chatGptMissingRef.current) setMessage('La roadmap non è partita: collega il tuo account ChatGPT in Account › Modelli e provider.');
      } else if (event.type === 'roadmap_patch_requested') {
        setMessage('Modifica della roadmap in preparazione.');
      } else if (event.type === 'roadmap_patch_proposed') {
        setMessage('La modifica della roadmap è pronta da esaminare.');
      } else if (event.type === 'roadmap_patch_failed') {
        setMessage('La modifica della roadmap non è riuscita.');
      } else if (event.type === 'project_search_exclusion_changed') {
        setMessage('Preferenza di ricerca salvata.');
      } else {
        setMessage('Repository importato e snapshot disponibile.');
      }
      return;
    }
    if (event.type === 'study_coach_changed' || event.type === 'waiting_practice_changed'
      || event.type === 'exercise_item_retired' || event.type === 'exercise_target_review_required') {
      window.dispatchEvent(new CustomEvent('mentat:study-preferences', { detail: event.projectId }));
    }
    if (event.type === 'notebook_changed') {
      invalidateNotebook(event.projectId);
      return;
    }
    if (event.type === 'conversation_updated') {
      if (event.data.sessionId !== null) {
        const sessionId = event.data.sessionId;
        if (event.data.olderCursor !== undefined && event.refs.artifactId) {
          window.dispatchEvent(new CustomEvent('mentat:older-artifact', {
            detail: { projectId: event.projectId, sessionId, artifactId: event.refs.artifactId, seq: event.seq },
          }));
        }
        setAway((current) => {
          const shown = current.get(event.projectId);
          return shown?.sessionId === sessionId ? new Map(current).set(event.projectId, { ...shown, conversation: event.data }) : current;
        });
      }
      // A confirmed upload adds attachments the event's conversation only names by id: the project snapshot carries the list.
      const unknown = event.data.entries.flatMap((entry) => entry.attachmentIds ?? []).filter((attachmentId) => !knownAttachments.current.has(attachmentId));
      if (unknown.length > 0) {
        for (const attachmentId of unknown) knownAttachments.current.add(attachmentId);
        void client.getProject(event.projectId).then((snapshot) => {
          // Only the attachment list is taken: later events may already have moved the loaded snapshot past this one.
          if (!active.current || snapshot.asOfSeq < (attachmentsSeq.current.get(snapshot.projectId) ?? 0)) return;
          attachmentsSeq.current.set(snapshot.projectId, snapshot.asOfSeq);
          for (const attachment of snapshot.attachments ?? []) knownAttachments.current.add(attachment.attachmentId);
          setProjectSnapshots((current) => {
            const existing = current.get(snapshot.projectId);
            return existing ? new Map(current).set(snapshot.projectId, { ...existing, ...(snapshot.attachments ? { attachments: snapshot.attachments } : {}), ...(snapshot.hadAttachments ? { hadAttachments: snapshot.hadAttachments } : {}) }) : current;
          });
        }).catch(() => {
          for (const attachmentId of unknown) knownAttachments.current.delete(attachmentId);
        });
      }
      // TAUGHT: a delivered explanation or artifact of the Tutor in the study session may cover targets, and so may any learner message,
      // the reply to a question of the Tutor (D27) that may be older than the entries this event carries; «Mettiti alla prova» reads the
      // covered ones from the project snapshot, so it is read again through the one coalesced read, whose sequence guard keeps an older
      // answer from replacing a newer one.
      const added = event.data.entries.find((entry) => entry.entryId === event.refs.entryId);
      if (added && event.data.sessionId !== null && event.data.sessionId === snapshotsRef.current.get(event.projectId)?.focus.activeSessionId
          && (added.author !== 'tutor' || (!added.interrupted && (added.action === 'explain' || added.action === 'artifact')))) {
        refreshProject(event.projectId, 'Ricarica il progetto per vedere gli obiettivi pronti per la prova.');
      }
      setProjectSnapshots((current) => {
        const existing = current.get(event.projectId);
        if (!existing || existing.asOfSeq > event.seq) return current;
        // TUTORPREP: the preparation conversation is no session of the focus; its events update it on its own, the first one opens it.
        const preparation = event.data.sessionId !== null && event.data.sessionId !== existing.focus.activeSessionId
          && (event.data.sessionId === existing.preparation?.sessionId || (!existing.preparation && existing.roadmap?.status !== 'approved'));
        return new Map(current).set(event.projectId, { ...existing, ...(event.data.sessionId === existing.focus.activeSessionId ? { conversation: event.data } : {}), ...(preparation ? { preparation: event.data } : {}), asOfSeq: event.seq });
      });
      if (event.refs.turnId && (event.data.status !== 'responding' || event.refs.nextTurnId || event.data.entries.some((entry) => entry.entryId === event.refs.entryId && entry.author === 'tutor'))) {
        const turnId = event.refs.turnId;
        setProvisionalTurns((current) => {
          const next = new Map(current);
          next.delete(provisionalKey(event.projectId, 'turn', turnId));
          next.delete(`${provisionalKey(event.projectId, 'turn', turnId)}:reads`);
          next.delete(`${provisionalKey(event.projectId, 'turn', turnId)}:busy`);
          return next;
        });
      }
      return;
    }
    if (event.type === 'session_ended') {
      const closure = event.data;
      setClosures((current) => new Map(current).set(closure.sessionId, closure));
      // The Notebook also hosts the Tutor, but does not render the map's closure card.
      // Stop using the ended session even if the follow-up read fails.
      setProjectSnapshots((current) => {
        const existing = current.get(event.projectId);
        if (!existing || existing.focus.activeSessionId !== closure.sessionId || existing.focus.activationVersion >= closure.activationVersion) return current;
        const sessions = existing.focus.sessions.map((session) => session.sessionId === closure.sessionId
          ? { ...session, status: 'suspended' as const, suspendedAt: closure.endedAt } : session);
        const focus = { ...existing.focus, sessions, activeSessionId: null, activationVersion: closure.activationVersion };
        return new Map(current).set(event.projectId, { ...existing, focus, conversation: undefined, asOfSeq: Math.max(existing.asOfSeq, event.seq) });
      });
      // A Tutor turn of the ended session can no longer commit: its provisional text goes, and the snapshot is read again below.
      setProvisionalTurns((current) => new Map([...current].filter(([key]) => !key.startsWith(`${event.projectId}:turn:`))));
    }
    if (event.type === 'session_switched') {
      const shown = snapshotsRef.current.get(event.projectId);
      const shownSession = shown?.focus.sessions.find((session) => session.sessionId === shown.focus.activeSessionId);
      const ownFocus = event.causedBy && ownFocusCommands.current.has(event.causedBy);
      if (shown?.conversation && shownSession && shown.conversation.sessionId === shownSession.sessionId && event.data.activeSessionId !== shownSession.sessionId
          && !ownFocus) {
        const left = { sessionId: shownSession.sessionId, nodeId: shownSession.nodeId, conversation: shown.conversation };
        setAway((current) => current.has(event.projectId) ? current : new Map(current).set(event.projectId, left));
      } else {
        setAway((current) => {
          if (current.get(event.projectId)?.sessionId !== event.data.activeSessionId) return current;
          const next = new Map(current);
          next.delete(event.projectId);
          return next;
        });
      }
      setProvisionalTurns((current) => new Map([...current].filter(([key]) => !key.startsWith(`${event.projectId}:turn:`))));
      setProjects((current) => current.map((project) => project.projectId === event.projectId
        ? { ...project, asOfSeq: Math.max(project.asOfSeq, event.seq) }
        : project));
      setProjectSnapshots((current) => {
        const existing = current.get(event.projectId);
        if (!existing || existing.asOfSeq > event.seq) return current;
        return new Map(current).set(event.projectId, { ...existing, focus: event.data, asOfSeq: event.seq });
      });
      refreshProject(event.projectId, 'Ricarica il progetto per ritrovare la conversazione.');
      const attempt = pendingFocusCommands.current.get(event.projectId);
      if (attempt && event.causedBy === attempt.command.commandId) {
        attempt.confirmed = true;
        setMessage(attempt.confirmation);
        attempt.onConfirmation?.(attempt.confirmation);
      } else if (!ownFocus && !staleFocusProjects.current.has(event.projectId)) {
        const activeSession = event.data.sessions.find((session) => session.sessionId === event.data.activeSessionId);
        const title = activeSession && snapshotsRef.current.get(event.projectId)?.roadmap?.proposal?.concepts.find((concept) => concept.id === activeSession.nodeId)?.title;
        // A review announces itself in its own panel: the page line stays quiet instead of naming a study session.
        setMessage(activeSession?.kind === 'review' ? '' : activeSession ? `Ora stai studiando «${title ?? activeSession.nodeId}».` : 'Sessione didattica aggiornata.');
      }
      return;
    }
    if (event.type === 'test_out_started' || event.type === 'pretest_started') {
      setProjectSnapshots((current) => {
        const existing = current.get(event.projectId);
        if (!existing || existing.asOfSeq >= event.seq) return current;
        const assessment = event.type === 'test_out_started' ? { testOut: event.data } : { pretest: event.data };
        return new Map(current).set(event.projectId, { ...existing, ...assessment, asOfSeq: event.seq });
      });
    }
    if (event.type === 'exercise_administered' || event.type === 'exercise_answer_submitted' || event.type === 'exercise_difficulty_closed' ||
        event.type === 'exercise_evaluation_completed' || event.type === 'exercise_evaluation_failed' || event.type === 'exercise_evaluation_retried' || event.type === 'exercise_evaluation_contested' ||
        event.type === 'exercise_clarification_requested' || event.type === 'exercise_clarification_answered') {
      setProjectSnapshots((current) => {
        const existing = current.get(event.projectId);
        if (!existing || existing.asOfSeq > event.seq) return current;
        // A verdict can end the assessment or offer help. Read both together before the panel advances.
        if ((event.type === 'exercise_evaluation_completed' || event.type === 'exercise_evaluation_failed') &&
            (existing.pretest?.currentExerciseId === event.data.exerciseId || existing.testOut?.currentExerciseId === event.data.exerciseId)) return current;
        const exercises = [...(existing.exercises ?? [])];
        const index = exercises.findIndex((exercise) => exercise.exerciseId === event.data.exerciseId);
        if (index === -1) exercises.push(event.data);
        else exercises[index] = event.data;
        const focus = event.type === 'exercise_evaluation_contested' && existing.asOfSeq < event.seq
          ? { ...existing.focus, pendingContestations: [...(existing.focus.pendingContestations ?? []), event.data.targetId] }
          : existing.focus;
        return new Map(current).set(event.projectId, { ...existing, exercises, focus, asOfSeq: event.seq });
      });
    }
    if (event.type === 'exercise_evaluation_completed' || event.type === 'exercise_evaluation_failed' || event.type === 'exercise_evaluation_retried') {
      const workId = event.refs.workId;
      if (workId) setProvisionalTurns((current) => clearWorkProvisional(current, event.projectId, workId));
    }
    if (refreshesSnapshot(event.type)) refreshProject(event.projectId, 'L’attività è stata aggiornata; ricarica per riallineare la sessione in pausa.');
  }, [applySnapshot, client, drafts, forgetArchivedProject, invalidateNotebook, refreshProject, reloadTesterReadings]);
  const applyProvisional = useCallback((event: ProvisionalProjectEvent) => {
    setProvisionalTurns((current) => applyProvisionalEvent(current, event));
  }, []);
  // A wait is announced once and never revoked by the server: the notice leaves with the deadline it carries.
  useEffect(() => {
    const deadlines = [...provisionalTurns.values()].flatMap((provisional) => provisional.expiresAt === undefined ? [] : [provisional.expiresAt]);
    if (deadlines.length === 0) return;
    const deadline = Math.min(...deadlines);
    const timer = setTimeout(() => setProvisionalTurns((current) => expireProvisionals(current, Math.max(Date.now(), deadline))), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [provisionalTurns]);
  const markStreamReconnecting = useCallback((projectIds: readonly string[]) => {
    setProvisionalTurns((current) => {
      const next = new Map(current);
      for (const [key, value] of current) {
        if (projectIds.some((projectId) => key.startsWith(`${projectId}:`))) next.set(key, { ...value, state: 'reconnecting' });
      }
      return next;
    });
  }, []);
  const loadSnapshot = useCallback((projectId: string) => {
    void client.getProject(projectId).then((snapshot) => {
      if (active.current) applySnapshot(snapshot);
    }).catch(() => {
      if (active.current && !archivedProjects.current.has(projectId)) setMessage('Non è stato possibile recuperare gli obiettivi del progetto. Ricarica la pagina.');
    });
  }, [applySnapshot, client]);

  const refreshTesterView = useCallback(async () => {
    try {
      setTesterView(await client.getTesterView());
    } catch {
      setTesterView(null);
    }
  }, [client]);

  const subscribeProject = useCallback((projectId: string, after: number) => {
    if (active.current) streams.current?.follow(projectId, after);
  }, []);

  useEffect(() => {
    if (testerViewEnabled) void refreshTesterView();
  }, [refreshTesterView, testerViewEnabled]);

  useEffect(() => {
    if (testerView?.active) void refreshTesterView();
  }, [projects, refreshTesterView, testerView?.active]);
  useEffect(() => {
    active.current = true;
    const subscription = client.subscribeProjects({
      onFact: (event) => { qaFact(event); applyEvent(event); },
      onProvisional: applyProvisional,
      onResync: (projectId, event) => {
        qaResync(projectId, event.reason);
        window.dispatchEvent(new CustomEvent('mentat:study-results', { detail: projectId }));
        // The stream drops its cursor on reset. A missed removal or exercise can already
        // have invalidated the lesson, even if the request for the new snapshot fails.
        invalidateNotebook(projectId, 'pending');
        void client.getProject(projectId, { includeArchived: true }).then((snapshot) => {
          if (!active.current || archivedProjects.current.has(projectId)) return;
          if (snapshot.archivedAt) { forgetArchivedProject(projectId); return; }
          applySnapshot(snapshot);
          // A missed notebook_changed is not part of the project snapshot.
          invalidateNotebook(projectId, 'ready');
          // The snapshot may hold facts no event announces (the stream restarts from its cursor): the tester Elo panels read again.
          reloadTesterReadings({ kind: 'resync', projectId });
          subscribeProject(projectId, snapshot.asOfSeq);
        }).catch(() => {
          if (!active.current || archivedProjects.current.has(projectId)) return;
          invalidateNotebook(projectId, 'failed');
          setMessage('La vista non è aggiornata. Ricarica la pagina per riallinearla.');
        });
      },
      onClientOutdated: () => {
        if (active.current) setMessage('È disponibile una nuova versione. Ricarica la pagina per continuare.');
      },
      // A server shutdown never arrives here: the stream opens again by itself.
      onClosed: () => {
        if (active.current) setMessage('L’account è in chiusura; il flusso è stato terminato.');
      },
      onError: markStreamReconnecting,
    });
    streams.current = subscription;
    const stopObserving = observeProjectArchiveConflicts(forgetArchivedProject);
    // Oldest first (the list is newest first): beyond the stream's cap the projects followed earliest leave it, so the newest stay.
    void pruneCapstoneDrafts(account.accountId, { client, projects: initialProjects });
    for (const project of initialProjects.toReversed()) {
      if (archivedProjects.current.has(project.projectId)) continue;
      subscribeProject(project.projectId, project.asOfSeq);
      loadSnapshot(project.projectId);
    }
    let generation = 0;
    const refreshProjects = () => {
      if (document.visibilityState !== 'visible') return;
      const request = ++generation;
      void refreshTesterView();
      // Beyond the stream cap the list may be the first evidence of archiving. Absence alone is not evidence.
      void client.listProjects({ includeArchived: true }).then((listed) => {
        if (!active.current || request !== generation) return;
        void pruneCapstoneDrafts(account.accountId, { client, projects: listed });
        const changes = projectListChanges(listed, projectsRef.current, archivedProjects.current);
        for (const projectId of changes.withdrawn) forgetArchivedProject(projectId);
        setProjects(changes.active);
        for (const project of changes.active.toReversed()) {
          subscribeProject(project.projectId, project.asOfSeq);
          loadSnapshot(project.projectId);
        }
      }).catch(() => undefined);
    };
    document.addEventListener('visibilitychange', refreshProjects);
    return () => {
      active.current = false;
      generation++;
      stopObserving();
      document.removeEventListener('visibilitychange', refreshProjects);
      subscription.close();
      streams.current = null;
    };
  }, [account.accountId, applyEvent, applyProvisional, applySnapshot, client, forgetArchivedProject, initialProjects, invalidateNotebook, loadSnapshot, markStreamReconnecting, qaFact, qaResync, refreshTesterView, reloadTesterReadings, subscribeProject]);


  async function toggleTesterView() {
    if (!testerView) return;
    setBusy(true);
    try {
      setTesterView(await client.setTesterView({ active: !testerView.active }));
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile cambiare la vista tester.');
    } finally {
      setBusy(false);
    }
  }

  /** The tab leaves the session it kept showing read-only: from now on it follows the active one (after a refused stale command it says so). */
  function followActiveSession(projectId: string, stale: boolean) {
    setAway((current) => { if (!current.has(projectId)) return current; const next = new Map(current); next.delete(projectId); return next; });
    if (stale) setMessage('Questa scheda non era aggiornata. La vista passa alla sessione attiva.');
    void client.getProject(projectId).then(applySnapshot).catch(() => setMessage('Ricarica il progetto per ritrovare la sessione attiva.'));
  }

  /** Requests a node change and resolves with the last outcome shown to the learner. `newChat`: «Nuova chat» on the node (ONECHAT). */
  async function changeFocus(projectId: string, nodeId: string, sessionId?: string, access?: 'recommendation' | 'learner_request', dontKnowExerciseId?: string, expectedActivationVersion?: number, onConfirmation?: (message: string) => void, newChat?: true): Promise<string> {
    const snapshot = projectSnapshots.get(projectId);
    const destinationNodeId = nodeId.trim();
    if (!snapshot || !destinationNodeId || archivedProjects.current.has(projectId)) return '';
    const version = expectedActivationVersion ?? snapshot.focus.activationVersion;
    staleFocusProjects.current.delete(projectId);
    let outcome = '';
    const report = (text: string) => { outcome = text; setMessage(text); };
    // A change refused for good leaves no request to open the study view behind it; an unknown outcome keeps it for the same command's retry.
    const dropStudyRequest = () => setStudyRequest((current) => current?.projectId === projectId ? null : current);

    let attempt = pendingFocusCommands.current.get(projectId);
    const prior = attempt?.command;
    if (!attempt || !prior || (expectedActivationVersion !== undefined && prior.expectedActivationVersion !== version)
      || snapshot.focus.activationVersion > prior.expectedActivationVersion + 1
      || prior.nodeId !== destinationNodeId || prior.sessionId !== sessionId || prior.newChat !== newChat || prior.access !== access || prior.dontKnowExerciseId !== dontKnowExerciseId) {
      const titleOf = (nodeId: string) => snapshot.roadmap?.proposal?.concepts.find((concept) => concept.id === nodeId)?.title ?? nodeId;
      const left = snapshot.focus.sessions.find((session) => session.status === 'active');
      const leftTitle = left ? titleOf(left.nodeId) : null;
      // The active study chat moves to the node unless another chat is resumed or a new one started (ONECHAT): nothing is paused then.
      const moving = left?.kind === 'study' && !sessionId && !newChat;
      attempt = {
        command: {
          commandId: newCommandId(), expectedActivationVersion: version, nodeId: destinationNodeId,
          ...(sessionId ? { sessionId } : {}), ...(newChat ? { newChat } : {}), ...(access ? { access } : {}), ...(dontKnowExerciseId ? { dontKnowExerciseId } : {}),
        },
        confirmation: leftTitle && !moving ? `Sessione su ${leftTitle} in pausa: la ritrovi in «Sessioni».` : `Ora stai studiando «${titleOf(destinationNodeId)}».`,
        confirmed: false,
      };
    }
    if (onConfirmation) attempt.onConfirmation = onConfirmation;
    const { command } = attempt;
    pendingFocusCommands.current.set(projectId, attempt);
    ownFocusCommands.current.add(command.commandId);
    setAway((current) => { if (!current.has(projectId)) return current; const next = new Map(current); next.delete(projectId); return next; });
    setBusy(true);
    if (!attempt.confirmed) report(`Attivazione di «${snapshot.roadmap?.proposal?.concepts.find((concept) => concept.id === destinationNodeId)?.title ?? destinationNodeId}»…`);
    try {
      await client.activateSession(projectId, command);
      if (archivedProjects.current.has(projectId)) return '';
      pendingFocusCommands.current.delete(projectId);
      report(attempt.confirmation);
      attempt.onConfirmation?.(attempt.confirmation);
    } catch (error) {
      if (archivedProjects.current.has(projectId)) return '';
      if (attempt.confirmed) {
        report(attempt.confirmation);
      } else if (error instanceof MentatApiError && error.code === 'stale') {
        pendingFocusCommands.current.delete(projectId);
        staleFocusProjects.current.add(projectId);
        dropStudyRequest();
        report('Questa scheda non era aggiornata. La sessione precedente è in sola lettura; riallineamento in corso.');
        try {
          applySnapshot(await client.getProject(projectId));
        } catch {
          if (!archivedProjects.current.has(projectId)) report('Questa scheda non era aggiornata. Ricarica per riallineare la sessione attiva.');
        }
      } else if (error instanceof MentatApiError && error.code === 'conflict') {
        pendingFocusCommands.current.delete(projectId);
        const conflictType = error.details && 'conflictType' in error.details ? error.details.conflictType : null;
        const exerciseId = error.details && 'factId' in error.details ? error.details.factId : null;
        if (conflictType === 'exercise_answer_required' && typeof exerciseId === 'string') {
          // Opening the window records nothing: the learner decides there.
          setLeaving({ projectId, nodeId: destinationNodeId, ...(sessionId ? { sessionId } : {}), ...(access ? { access } : {}), exerciseId, expectedActivationVersion: version, ...(onConfirmation ? { onConfirmation } : {}), ...(newChat ? { newChat } : {}) });
        } else dropStudyRequest();
        report(conflictType === 'exercise_answer_required'
          ? 'Rispondi all’esercizio aperto o scegli «Non lo so» prima di cambiare nodo.'
          : error.message);
      } else {
        if (error instanceof MentatApiError && error.status < 500) dropStudyRequest();
        report(error instanceof MentatApiError ? error.message : 'Il cambio non è stato confermato. Riprova lo stesso comando.');
      }
    } finally {
      setBusy(false);
    }
    return outcome;
  }

  /**
   * The one entry of every Roadmap action into the shared node change (ONECHAT): the active study chat moves to the node; with no study
   * chat active, the chat suspended on that node is resumed (the latest), never duplicated, otherwise a new one starts.
   */
  function chooseNode(snapshot: ProjectSnapshot, nodeId: string, access?: 'recommendation' | 'learner_request', next?: Omit<NextNodeRequest, 'commandId'>, onConfirmation?: (message: string) => void, newChat?: true): Promise<string> {
    const chatActive = snapshot.focus.sessions.some((session) => session.status === 'active' && session.kind === 'study');
    const suspended = chatActive || newChat ? undefined : suspendedStudySession(snapshot.focus.sessions, nodeId);
    return changeFocus(snapshot.projectId, nodeId, suspended?.sessionId, access, next?.dontKnowExerciseId, next?.expectedActivationVersion, onConfirmation, newChat);
  }

  function openStudy(snapshot: ProjectSnapshot, nodeId: string, access: 'recommendation' | 'learner_request', onConfirmation?: (message: string) => void): Promise<string> {
    const { activationVersion, activeSessionId, sessions } = snapshot.focus;
    const studying = sessions.some((session) => session.sessionId === activeSessionId && session.kind === 'study' && session.nodeId === nodeId);
    // Only the confirmed study focus at this exact version opens the conversation. A review on the same node is a different session.
    setStudyRequest({ projectId: snapshot.projectId, nodeId, atVersion: studying ? activationVersion : activationVersion + 1 });
    return studying ? Promise.resolve('') : chooseNode(snapshot, nodeId, access, undefined, onConfirmation);
  }

  function submitNodeFocus(event: FormEvent<HTMLFormElement>, projectId: string) {
    event.preventDefault();
    void changeFocus(projectId, nodeIds.get(projectId) ?? '');
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const command = pending ?? {
      commandId: newCommandId(),
      topic: topic.trim(),
      scorePredictions: true as const,
      goal: {
        expectedKnowledge: expectedKnowledge.trim(),
        expectedCapabilities: expectedCapabilities.trim(),
      },
    };
    if (!command.topic || !command.goal.expectedKnowledge || !command.goal.expectedCapabilities) {
      // The two questions open with the topic: the person is led to the first empty answer.
      setComposerOpen(true);
      const missing = !command.topic ? 'project-topic' : !command.goal.expectedKnowledge ? 'expected-knowledge' : 'expected-capabilities';
      window.requestAnimationFrame(() => document.getElementById(missing)?.focus());
      return;
    }
    savePendingCommand(pendingStorageKey, command);
    setPending(command);
    setBusy(true);
    setMessage('Invio del comando…');
    try {
      const receipt = await client.createProject(command);
      clearPendingCommand(pendingStorageKey, command.commandId);
      setPending(null);
      editGoals({ topic: '', expectedKnowledge: '', expectedCapabilities: '' });
      // The emptied fields are not mistakes: the reset clears their «already touched» validity.
      form.reset();
      setMessage('Comando accettato. Creazione del progetto in corso.');
      subscribeProject(receipt.projectId, receipt.seq - 1);
      setComposerOpen(false);
      openWorkspace(receipt.projectId);
    } catch (error) {
      if (error instanceof MentatApiError && (error.code === 'stale' || error.code === 'conflict' || error.code === 'command_id_reused')) {
        clearPendingCommand(pendingStorageKey, command.commandId);
        setPending(null);
        setMessage(error.code === 'stale'
          ? 'Questa scheda non era aggiornata. Lo stato è stato rifiutato; ricarica prima di riprovare.'
          : error.code === 'command_id_reused'
            ? 'Questo identificatore è già stato usato con dati diversi. La bozza non è stata applicata.'
            : 'Conflitto: lo stato già confermato ha priorità. La bozza non è stata applicata.');
      } else {
        const detail = error instanceof MentatApiError ? error.message : 'Il comando non è stato confermato. Riprova.';
        setMessage(detail);
      }
    } finally {
      setBusy(false);
    }
  }
  function setRepositoryUrl(projectId: string, url: string) {
    setRepositoryUrls((current) => new Map(current).set(projectId, url));
  }

  async function showLocalRepositories(projectId: string) {
    setLocalProject(projectId);
    setLocalSelection('');
    setLocalProviders(null);
    setLocalError(false);
    setLocalRepositories(null);
    try {
      await Promise.all([
        client.listLocalRepositories().then((listing) => setLocalRepositories(listing.repositories)),
        client.getProviderDisclosures().then((providers) => setLocalProviders(providers)),
      ]);
    } catch {
      setLocalError(true);
      setMessage('Impossibile caricare cartelle e informativa provider. Riprova.');
    }
  }

  async function startRepositoryImport(projectId: string, url: string, reference?: string) {
    const repositoryUrl = url.trim();
    if (!repositoryUrl || repositoryBusy !== null) return;
    // Remote content may only leave after the learner has seen the provider disclosure; local folders load their own.
    if (!repositoryUrl.startsWith('local:') && providerDisclosures === null) {
      setMessage('Informativa provider non disponibile: ricarica la pagina prima di importare.');
      return;
    }
    const selectedReference = reference?.trim();
    setRepositoryBusy(projectId);
    setMessage('Invio del comando di importazione…');
    try {
      const snapshot = projectSnapshots.get(projectId);
      const isPrivate = !repositoryUrl.startsWith('local:') && (repositoryPrivate.get(projectId) ?? snapshot?.repositoryImport?.private ?? false);
      const token = repositoryTokens.get(projectId) ?? '';
      if (isPrivate && token) {
        await client.saveGitCredential({ sourceId: projectId, origin: new URL(repositoryUrl).origin, token });
        setRepositoryTokens((current) => new Map(current).set(projectId, ''));
      }
      const receipt = await client.importRepository(projectId, {
        commandId: newCommandId(),
        url: repositoryUrl,
        ...(selectedReference ? { reference: selectedReference } : {}),
        ...(isPrivate ? { private: true } : {}),
      });
      setMessage('Importazione accettata. Attendo la conferma del worker.');
      subscribeProject(projectId, receipt.seq - 1);
    } catch (error) {
      setMessage(learnerError(error instanceof MentatApiError ? error.code : null));
    } finally {
      setRepositoryBusy(null);
    }
  }
  async function disconnectRepositoryCredential(projectId: string, sourceId: string) {
    setRepositoryBusy(projectId);
    try {
      const result = await client.disconnectGitCredential(sourceId);
      setMessage(result.message);
      applySnapshot(await client.getProject(projectId));
    } catch (error) {
      setMessage(learnerError(error instanceof MentatApiError ? error.code : null));
    } finally {
      setRepositoryBusy(null);
    }
  }
  async function reconnectRepositoryCredential(projectId: string, sourceId: string, url: string) {
    const token = repositoryTokens.get(projectId) ?? '';
    if (!token) return;
    setRepositoryBusy(projectId);
    try {
      await client.saveGitCredential({ sourceId, origin: new URL(url).origin, token });
      setRepositoryTokens((current) => new Map(current).set(projectId, ''));
      applySnapshot(await client.getProject(projectId));
      setMessage('Credenziale Git collegata.');
    } catch (error) {
      setMessage(learnerError(error instanceof MentatApiError ? error.code : null));
    } finally {
      setRepositoryBusy(null);
    }
  }


  async function cancelRepositoryImport(projectId: string) {
    setRepositoryBusy(projectId);
    try {
      await client.cancelRepositoryImport(projectId, { commandId: newCommandId() });
    } catch (error) {
      setMessage(learnerError(error instanceof MentatApiError ? error.code : null));
    } finally {
      setRepositoryBusy(null);
    }
  }
  async function loadRepositoryHistory(projectId: string, before?: number) {
    try {
      const page = await client.getProjectEventHistory(projectId, before, 100);
      const events = page.events.filter((event) =>
        event.type === 'repository_import_succeeded' || event.type === 'repository_import_failed'
        || event.type === 'repository_import_cancelled' || event.type === 'repository_redirect_required'
        || event.type === 'repository_reference_selection_required'
        || event.type === 'repository_update_completed' || event.type === 'repository_update_failed');
      setRepositoryHistory((current) => new Map(current).set(projectId, {
        events: before === undefined ? events : [...(current.get(projectId)?.events ?? []), ...events],
        nextBefore: page.nextBefore,
      }));
    } catch (error) {
      setMessage(learnerError(error instanceof MentatApiError ? error.code : null));
    }
  }


  async function loadRepositoryReport(projectId: string, reason: string) {
    try {
      const report = await client.getRepositoryImportReport(projectId, reason || undefined);
      setRepositoryReports((current) => new Map(current).set(projectId, report));
    } catch (error) {
      setMessage(learnerError(error instanceof MentatApiError ? error.code : null));
    }
  }

  // The page in view: an address that names a project shows that project alone; every other address is «Oggi», the home of all projects.
  const currentProject = view.projectId === null ? null : projects.find((project) => project.projectId === view.projectId) ?? null;
  const firstRun = projects.length === 0;
  // The page's status line sits where the work is: under the project header, or under the band of «Oggi».
  const statusLine = <p role="status" aria-live="polite" className="page-status">{message}</p>;
  const today = (
    <TodayPlan client={client} projects={projects} snapshots={projectSnapshots} onStarted={startedFromToday}
      notNow={notNow} onNotNow={(key) => setNotNow((current) => new Set(current).add(key))}
      onResumeStudy={(projectId, nodeId, sessionId) => {
        // The study is shown only once the change is confirmed (also after «Non lo so» in the window of an open exercise).
        void changeFocus(projectId, nodeId, sessionId, undefined, undefined, undefined, () => { window.location.hash = `project-${projectId}:studio`; });
      }} />
  );
  const composerExpanded = composerOpen || firstRun || pending !== null
    || topic.trim() !== '' || expectedKnowledge !== '' || expectedCapabilities !== '';

  // The status line speaks of the project in view («Ora stai studiando…»): it does not follow the learner to another page.
  const shownProject = useRef<string | null>(null);
  shownProject.current = view.projectId;
  useLayoutEffect(() => {
    const readView = () => {
      const parsed = parseWorkspaceHash(window.location.hash);
      const target = parsed !== null && parsed !== 'new-project' ? parsed.projectId : null;
      if (shownProject.current !== null && shownProject.current !== target) setMessage('');
      if (parsed !== null && parsed !== 'new-project') {
        setView((current) => {
          // A project opens from its top, and so does each of its tabs: the place reached in one tab means nothing in another. The
          // readings inside «Progressi» are one tab: moving between them keeps the place.
          const page = (tab: WorkspaceTab) => (tab === 'esperienza' || tab === 'costi' ? 'progressi' : tab);
          if (current.projectId !== parsed.projectId || page(current.tab) !== page(parsed.tab)) window.scrollTo({ top: 0 });
          return parsed;
        });
        setArrival(null);
        return;
      }
      setView((current) => {
        if (current.projectId === null) return current;
        // «Oggi» is a page of its own: it opens from its top, like a project does.
        window.scrollTo({ top: 0 });
        return { projectId: null, tab: 'percorso' };
      });
      if (parsed === 'new-project') setComposerOpen(true);
      // «Nuovo progetto» and «Oggi» are places of the same page: the one the address asks for takes the focus.
      setArrival(parsed === 'new-project' ? { place: 'composer', nonce: Date.now() } : window.location.hash === '#today' ? { place: 'today', nonce: Date.now() } : null);
    };
    readView();
    window.addEventListener('hashchange', readView);
    window.addEventListener('popstate', readView);
    return () => {
      window.removeEventListener('hashchange', readView);
      window.removeEventListener('popstate', readView);
    };
  }, []);
  useEffect(() => {
    if (!arrival || view.projectId !== null) return;
    if (arrival.place === 'composer') {
      document.getElementById('new-project')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      document.getElementById('project-topic')?.focus({ preventScroll: true });
      return;
    }
    // «Oggi» is the top of its page. From the top nothing moves it while the plan and the sessions load: put on the heading, a phone
    // was carried 700 px down, kept level with a lower row that the loading pushed away.
    window.scrollTo({ top: 0 });
    document.querySelector<HTMLElement>('[data-testid="today-plan"] h2')?.focus({ preventScroll: true });
  }, [arrival, view.projectId]);
  // The two questions open under the topic: the whole form, down to «Crea progetto», comes into view with them.
  useEffect(() => {
    if (composerOpen) document.getElementById('new-project')?.scrollIntoView({ block: 'nearest' });
  }, [composerOpen]);

  // Study, node and exercise requests open in «Roadmap», where the study view lives; a review focus opens «Ripasso».
  // «Roadmap» already shown, even under a view such as `:nodo/<id>`, stays as it is: a new address would close that view.
  useEffect(() => {
    const target = studyRequest?.projectId ?? nodeRequest?.projectId ?? resumeRequest?.projectId;
    if (!target || window.location.hash === workspaceHash(target) || workspaceScreen(target) !== '') return;
    openWorkspace(target, 'percorso');
  }, [studyRequest, nodeRequest, resumeRequest]);
  useEffect(() => {
    if (reviewFocus) openWorkspace(reviewFocus.projectId, 'ripasso');
  }, [reviewFocus]);
  const currentProjectId = currentProject?.projectId ?? null;
  useEffect(() => { announceCurrentProject(currentProjectId); }, [currentProjectId]);
  // The roadmap approved in this view turns the page into the study page: its primary command takes the focus.
  const currentRoadmapStatus = currentProjectId ? projectSnapshots.get(currentProjectId)?.roadmap?.status ?? null : null;
  const seenRoadmap = useRef<{ projectId: string | null; status: string | null }>({ projectId: null, status: null });
  useEffect(() => {
    // On reload or reconnect the approval event may have happened while the dashboard was gone.
    if (currentProjectId && currentRoadmapStatus === 'approved') drafts.closePreparation(currentProjectId);
    const previous = seenRoadmap.current;
    seenRoadmap.current = { projectId: currentProjectId, status: currentRoadmapStatus };
    if (previous.projectId !== currentProjectId || previous.status !== 'proposed' || currentRoadmapStatus !== 'approved') return;
    window.scrollTo({ top: 0 });
    document.querySelector<HTMLElement>(`[data-testid="project-overview-study-${currentProjectId}"]`)?.focus({ preventScroll: true });
  }, [currentProjectId, currentRoadmapStatus, drafts]);
  // The command palette lists the nodes of the project in view: titles only, read from the approved roadmap.
  const currentConcepts = currentProjectId ? projectSnapshots.get(currentProjectId)?.roadmap?.proposal?.concepts : undefined;
  const nodesSignature = currentConcepts?.map((concept) => `${concept.id}\u0000${concept.title}`).join('\u0001') ?? '';
  useEffect(() => {
    announceCurrentNodes(nodesSignature ? nodesSignature.split('\u0001').map((entry) => { const [nodeId, title] = entry.split('\u0000'); return { nodeId: nodeId!, title: title! }; }) : []);
  }, [nodesSignature]);

  return (
    <CapstoneAccount.Provider value={account.accountId}><TutorDraftContext.Provider value={drafts}><main className="dashboard workspace">
      {leaving && (
        <LeaveExerciseDialog
          busy={busy}
          onBack={() => { setStudyRequest(null); setResumeRequest({ projectId: leaving.projectId, exerciseId: leaving.exerciseId, nonce: Date.now() }); setLeaving(null); }}
          onDontKnow={() => { const choice = leaving; setLeaving(null); void changeFocus(choice.projectId, choice.nodeId, choice.sessionId, choice.access, choice.exerciseId, choice.expectedActivationVersion, choice.onConfirmation, choice.newChat); }}
        />
      )}
      <h1 className="visually-hidden">Mentat</h1>
      {account.isTestAccount && <p className="page-note">Account di prova: resta escluso da Qualità, Contenuti e metriche di prodotto.</p>}
      {chatGptMissing && (
        <Callout tone="warning" icon="key" testId="chatgpt-missing" className="chatgpt-missing" title="Collega il tuo account ChatGPT"
          action={<a className="button primary" href="/account#provider" data-testid="chatgpt-missing-link">Collega ChatGPT</a>}>
          I modelli di questa istanza usano l’abbonamento ChatGPT di chi li usa: finché non colleghi il tuo, Tutor, roadmap ed esercizi non possono partire.
        </Callout>
      )}
      {currentProject === null && (
      <div className="home-band" data-first-run={firstRun || undefined}>
      {!firstRun && today}

      <section id="new-project" className="composer" aria-labelledby="new-project-title" data-expanded={composerExpanded || undefined}>
        <div className="composer-head">
          <span className="composer-icon" aria-hidden="true"><Icon name="plus" /></span>
          <div>
            <h2 id="new-project-title">Inizia un progetto</h2>
            {composerExpanded && <p className="composer-lede">Un argomento e due risposte: Mentat prepara competenze, roadmap ed esercizi.</p>}
          </div>
        </div>
        <form onSubmit={submit} noValidate={!composerExpanded}>
          <Field id="project-topic" label="Argomento" count={(pending?.topic ?? topic).length} max={100}>
            <input
              id="project-topic"
              data-testid="project-topic"
              name="topic"
              value={pending?.topic ?? topic}
              onChange={(event) => editGoals({ ...goals, topic: event.target.value })}
              onFocus={() => setComposerOpen(true)}
              disabled={!hydrated || busy || pending !== null}
              required
              maxLength={100}
              placeholder="Es. SQL per l’analisi dei dati"
              autoComplete="off"
            />
          </Field>
          {composerExpanded && (
            <fieldset disabled={!hydrated || busy || pending !== null} className="composer-questions">
              <legend>Conversazione iniziale</legend>
              <Field id="expected-knowledge" label="Cosa ti aspetti di sapere?" count={(pending?.goal.expectedKnowledge ?? expectedKnowledge).length} max={5000}
                hint="Concetti e idee che vuoi capire.">
                <textarea
                  id="expected-knowledge"
                  data-testid="expected-knowledge"
                  name="expectedKnowledge"
                  value={pending?.goal.expectedKnowledge ?? expectedKnowledge}
                  onChange={(event) => editGoals({ ...goals, expectedKnowledge: event.target.value })}
                  aria-describedby="expected-knowledge-hint"
                  required
                  maxLength={5000}
                />
              </Field>
              <Field id="expected-capabilities" label="Cosa ti aspetti di saper fare?" count={(pending?.goal.expectedCapabilities ?? expectedCapabilities).length} max={5000}
                hint="Un compito da svolgere da solo. Per esempio, confrontare due soluzioni e spiegare quale scegliere.">
                <textarea
                  id="expected-capabilities"
                  data-testid="expected-capabilities"
                  name="expectedCapabilities"
                  value={pending?.goal.expectedCapabilities ?? expectedCapabilities}
                  onChange={(event) => editGoals({ ...goals, expectedCapabilities: event.target.value })}
                  aria-describedby="expected-capabilities-hint"
                  required
                  maxLength={5000}
                />
              </Field>
            </fieldset>
          )}
          {!goalsSaved && <p role="alert">Il browser non può salvare la bozza. Copia le risposte prima di uscire.</p>}
          {goalsSaved && pending === null && (topic || expectedKnowledge || expectedCapabilities) && <p className="setup-meta">Bozza salvata in questa scheda. Non ancora inviata.</p>}
          <div className="button-row composer-actions">
            {/* With projects open the composer is a side door: its submit stays quiet until a topic is typed, so the project's own next step is the one primary. */}
            <button type="submit" data-testid="create-project" disabled={!hydrated || busy} aria-busy={busy || undefined}
              data-quiet={projects.length > 0 && pending === null && topic.trim() === '' ? '' : undefined}>
              {pending ? 'Riprova creazione' : 'Crea progetto'}
            </button>
            {composerOpen && projects.length > 0 && pending === null && topic === '' && expectedKnowledge === '' && expectedCapabilities === '' && (
              <button type="button" className="ghost" data-testid="composer-close" onClick={() => setComposerOpen(false)}>Annulla</button>
            )}
          </div>
        </form>
        <a data-testid="start-from-path" className="ghost small composer-alt" href="/marketplace"><Icon name="map" />Inizia da un percorso condiviso</a>
        <button type="button" className="ghost small composer-alt" data-testid="composer-learn-mentat" aria-expanded={learnOpen} onClick={() => setLearnOpen((open) => !open)}>
          <Icon name={learnOpen ? 'chevronDown' : 'book'} />Oppure studia il codice di Mentat
        </button>
        {learnOpen && (
          <LearnMentat
            client={client}
            disclosureText={providerDisclosureText(providerDisclosures)}
            disclosuresReady={providerDisclosures !== null}
            onAccepted={(receipt) => { setMessage('Comando accettato. Importazione del repository in corso.'); subscribeProject(receipt.projectId, receipt.seq - 1); setLearnOpen(false); setComposerOpen(false); openWorkspace(receipt.projectId); }}
            onMessage={setMessage}
          />
        )}
      </section>
      {firstRun && today}
      {!firstRun && (
        <section className="home-projects" aria-labelledby="home-projects-title">
          <h2 id="home-projects-title">I tuoi progetti</h2>
          <ul className="home-project-list">
            {projects.map((project) => {
              const state = projectState(project.status, projectSnapshots.get(project.projectId));
              return (
                <li key={project.projectId}>
                  <a className="home-project" href={projectHomeHash(project.projectId)} data-testid={`home-project-${project.projectId}`}>
                    <span className="home-project-main">
                      <span className="home-project-title">{project.topic}</span>
                      <span className="home-project-next">{state.next ?? 'Lavoro in corso: per ora non serve fare nulla.'}</span>
                    </span>
                    <Badge tone={state.tone} dot>{state.label}</Badge>
                    <Icon name="chevronRight" />
                  </a>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      </div>
      )}
      {currentProject === null && statusLine}
      {currentProject !== null && (
        <ExampleDrafts key={currentProject.projectId} sessionId={projectSnapshots.get(currentProject.projectId)?.focus.activeSessionId}>
          {[currentProject].map((project) => {
            const snapshot = projectSnapshots.get(project.projectId);
            // The hash is client-only. A cold study link needs its snapshot before we know which surface to show.
            if (!snapshot && workspaceScreen(project.projectId) === 'studio') {
              return <div key={project.projectId} role="status">{message || 'Apertura dello studio…'}</div>;
            }
            const repositorySource = snapshot?.repositorySource ?? null;
            const repositoryImport = snapshot?.repositoryImport ?? null;
            const repositoryUrl = repositoryUrls.get(project.projectId) ?? repositoryImport?.url ?? '';
            const repositoryReference = repositoryReferences.get(project.projectId) ?? '';
            const selectedReason = repositoryReportReasons.get(project.projectId) ?? '';
            const repositoryReport = repositoryReports.get(project.projectId);
            const isPrivate = repositoryPrivate.get(project.projectId) ?? repositoryImport?.private ?? false;
            const excludedEntries = repositoryReport && repositoryReport.snapshotId === repositorySource?.snapshot.snapshotId
              ? repositoryReport.entries : repositorySource?.snapshot.importReport.excluded ?? [];
            const provisionals = [...provisionalTurns].filter(([key]) => key.startsWith(`${project.projectId}:`));
            const setup = snapshot?.roadmap?.status !== 'approved';
            const tabs = snapshot ? WORKSPACE_TABS.filter((item) => (item.id !== 'obiettivi' || !setup) && (!['repository', 'notebook'].includes(item.id) || snapshot.status === 'ready')) : [];
            const progressView = view.tab === 'esperienza' || view.tab === 'costi' ? view.tab : 'progressi';
            const requested: WorkspaceTab = progressView === 'progressi' ? view.tab : 'progressi';
            const tab: WorkspaceTab = view.projectId === project.projectId && tabs.some((item) => item.id === requested) ? requested : 'percorso';
            const step = tab === 'percorso' && snapshot?.roadmap?.status === 'approved' && snapshot.roadmap.proposal
              ? nextStudyStep(snapshot.roadmap.proposal.concepts, snapshot.focus, snapshot.pretest) : null;
            return (
              <section key={project.projectId} className="project-workspace" aria-labelledby={`project-title-${project.projectId}`} data-testid={`project-workspace-${project.projectId}`}>
                <header className="project-head">
                  <div className="project-head-main">
                    <h2 id={`project-title-${project.projectId}`} className="project-title">{project.topic}</h2>
                    <div className="project-meta-row">
                      {(() => { const state = projectState(project.status, snapshot); return <Badge tone={state.tone} dot>{state.label}</Badge>; })()}
                      {snapshot?.learnMentat?.follow === 'installed_version' && <span className="project-meta">Segue la versione installata</span>}
                      {snapshot?.status === 'ready' && <a className="project-meta project-meta-link" href={`#repository-${project.projectId}`} data-testid={`repository-link-${project.projectId}`}><Icon name="branch" />Repository di {project.topic}</a>}
                    </div>
                  </div>
                  {project.status !== 'creating' && <div className="project-head-actions"><ArchiveProjectControl client={client} projectId={project.projectId} topic={project.topic} onArchived={forgetArchivedProject} /></div>}
                </header>
                {/* With a view open over the project the message is said there (RoadmapMap `notice`), never twice. */}
                {dialogProject !== project.projectId && statusLine}
                {provisionals.filter(([, provisional]) => provisional.workId !== null).map(([key, provisional]) => (
                  <section key={key}
                    aria-label={provisional.workId ? `Stato del lavoro per ${project.topic}` : `Stato provvisorio del Tutor per ${project.topic}`}
                    data-testid="provisional-response"
                  >
                    <p role="status" aria-live="polite">
                      {provisional.state === 'revising'
                        ? 'Il Tutor sta riformulando…'
                        : provisional.state === 'retracted'
                          ? 'Il testo provvisorio è stato ritirato; non è un fatto confermato.'
                          : provisional.state === 'interrupted'
                            ? 'Risposta interrotta. Ultimo testo salvato e recuperabile.'
                            : provisional.state === 'provider_busy'
                              ? provisional.text
                              : provisional.state === 'work_progress'
                                ? provisional.progressText ?? 'Il lavoro è in corso.'
                                : provisional.state === 'reconnecting'
                                  ? 'Connessione interrotta; il testo salvato verrà recuperato alla riconnessione.'
                                  : provisional.workId
                                    ? 'Output operativo provvisorio; non è un messaggio confermato.'
                                    : 'Risposta provvisoria del Tutor.'}
                    </p>
                    {provisional.progressText && provisional.state !== 'work_progress' && (
                      <p role="status" aria-live="polite">{provisional.progressText}</p>
                    )}
                    {provisional.text && provisional.state !== 'provider_busy' && (
                      <p>{provisional.text}</p>
                    )}
                  </section>
                ))}
                {snapshot ? (
                  <ProjectNotebook snapshot={snapshot} client={client} revision={notebookRevisions.get(snapshot.projectId)}>
                    <Tabs label={`Sezioni di ${snapshot.topic}`} idBase={`project-${project.projectId}`} items={tabs} value={tab}
                      onChange={(next) => { setMessage(''); openWorkspace(project.projectId, next as WorkspaceTab); }} className="project-tabs" />
                    <TabPanel idBase={`project-${project.projectId}`} id={tab}>
                    {tab === 'notebook' && <NotebookPage snapshot={snapshot} client={client} onReload={applySnapshot} provisionals={provisionals.map(([, item]) => item)}
                      away={away.get(snapshot.projectId) ?? null} onFollow={(stale) => followActiveSession(snapshot.projectId, stale)}
                      onStudy={(nodeId) => chooseNode(snapshot, nodeId, 'learner_request')} />}
                    {(tab === 'obiettivi' || (tab === 'percorso' && setup)) && (
                    <div className="project-group" data-group="obiettivi" data-setup={setup || undefined}>
                    {/* The preparation is a conversation: the questions and the learner's answers first, then each step as a card under them. */}
                    <section className="goal-chat" aria-label={`Conversazione iniziale per ${snapshot.topic}`} data-testid={`goal-answers-${snapshot.projectId}`}>
                      <p className="goal-turn" data-author="mentat"><strong>Mentat:</strong> Cosa ti aspetti di sapere?</p>
                      <p className="goal-turn" data-author="learner"><strong>Tu:</strong> {snapshot.goal?.expectedKnowledge ?? 'Risposta non registrata.'}</p>
                      <p className="goal-turn" data-author="mentat"><strong>Mentat:</strong> Cosa ti aspetti di saper fare?</p>
                      <p className="goal-turn" data-author="learner"><strong>Tu:</strong> {snapshot.goal?.expectedCapabilities ?? 'Risposta non registrata.'}</p>
                    </section>
                    <PreparationSteps accountId={account.accountId} snapshot={snapshot} client={client} onReload={applySnapshot} />
                    </div>
                    )}
                    {tab === 'percorso' && (
                    <div className="project-group" data-group="percorso" data-setup={setup || undefined}>
                    {/* While the roadmap is being made it leads; once approved, the nodes to study come first and the roadmap follows as reference. */}
                    {/* TUTORPREP: at the end of the preparation thread the learner may write to the Tutor; the cards above keep the commands. A node
                        opened before the approval (possible on a test account) ends that conversation. */}
                    {setup && snapshot.status === 'ready' && (snapshot.preparation || snapshot.focus.sessions.length === 0) && <PreparationConversation snapshot={snapshot} provisionals={provisionals.map(([, provisional]) => provisional)} />}
                    <RoadmapMap snapshot={snapshot} step={step} notice={message} provisionals={provisionals.map(([, provisional]) => provisional).filter((provisional) => provisional.turnId !== null || provisional.state === 'provider_busy')} client={client} onReload={applySnapshot} away={away.get(snapshot.projectId) ?? null} onFollow={(stale) => followActiveSession(snapshot.projectId, stale)} resume={resumeRequest?.projectId === snapshot.projectId ? resumeRequest : null}
                      onResumeHandled={() => setResumeRequest(null)}
                      study={studyRequest?.projectId === snapshot.projectId ? studyRequest : null} onStudyHandled={() => setStudyRequest(null)}
                      open={nodeRequest?.projectId === snapshot.projectId ? nodeRequest : null} onOpenHandled={() => setNodeRequest(null)}
                      onChoose={(nodeId, access, next, onConfirmation, newChat) => {
                        // «Studia questo nodo» and «Prosegui comunque» open the study view once the change is confirmed; the «Prossimo nodo» chooser opens it itself.
                        if (!next) setStudyRequest({ projectId: snapshot.projectId, nodeId, atVersion: snapshot.focus.activationVersion + 1 });
                        return chooseNode(snapshot, nodeId, access, next, onConfirmation, newChat);
                      }} onReview={setReviewFocus} closures={closures} onToday={() => { window.location.hash = 'today'; }}
                      qa={testerView?.active && dialogProject === snapshot.projectId ? <QaSurface log={qa} client={client} snapshots={projectSnapshots} dialogProjectId={dialogProject} simulations={testerView.simulations === true} /> : null}
                      onDialogChange={(open) => setDialogProject((current) => open ? snapshot.projectId : current === snapshot.projectId ? null : current)} />
                    {!setup && <ProjectOverview snapshot={snapshot} step={step} onReview={() => openWorkspace(snapshot.projectId, 'ripasso')}
                      onStudy={(nodeId) => void openStudy(snapshot, nodeId, 'recommendation')} />}
                    <PretestPanel snapshot={snapshot} step={step} provisionals={provisionals.map(([, provisional]) => provisional)} client={client} onReload={applySnapshot}
                      onChoose={(nodeId, access, onConfirmation) => openStudy(snapshot, nodeId, access, onConfirmation)} />
                    {!setup && <RoadmapReview snapshot={snapshot} client={client} onReload={applySnapshot} />}
                    <SearchExclusion snapshot={snapshot} client={client} onReload={applySnapshot} />
                    <WebSearchSettings key={snapshot.projectId} snapshot={snapshot} client={client} onReload={applySnapshot} />
                    <StudyCoachButton key={`study:${snapshot.projectId}`} projectId={snapshot.projectId} client={client} />
                    <ArtifactLibraryButton key={`library:${snapshot.projectId}`} projectId={snapshot.projectId} client={client} />
                    <section className="path-facts" aria-label={`Informazioni sulla roadmap per ${snapshot.topic}`}>
                      <h3><Icon name="info" />Informazioni sulla roadmap</h3>
                      {!snapshot.pretest && <p>Proposta di partenza: non ancora disponibile.</p>}
                      {!snapshot.roadmapPatch && <p>Modifiche della roadmap in attesa: nessuna.</p>}
                    </section>
                    </div>
                    )}
                    {tab === 'ripasso' && (
                    <div className="project-group" data-group="ripasso">
                    <ReviewSession snapshot={snapshot} client={client} onReload={applySnapshot} focusPlan={reviewFocus?.projectId === snapshot.projectId ? reviewFocus.plan : undefined} notNow={notNow}
                      onChoose={(nodeId, access, expectedActivationVersion, onConfirmation) => {
                        // T21: the study view opens on the node chosen from a review, once the change is confirmed.
                        setStudyRequest({ projectId: snapshot.projectId, nodeId, atVersion: expectedActivationVersion + 1 });
                        return chooseNode(snapshot, nodeId, access, { expectedActivationVersion }, onConfirmation);
                      }} />
                    </div>
                    )}
                    {tab === 'progressi' && (
                    <div className="project-group" data-group="progressi">
                    <Tabs label={`Viste dei progressi di ${snapshot.topic}`} idBase={`progress-${project.projectId}`} items={PROGRESS_VIEWS} value={progressView}
                      onChange={(next) => { setMessage(''); openWorkspace(project.projectId, next as WorkspaceTab); }} className="sub-tabs" />
                    <TabPanel idBase={`progress-${project.projectId}`} id={progressView}>
                    {progressView === 'progressi' && <ProgressReadingPanel projectId={snapshot.projectId} topic={snapshot.topic} version={snapshot.asOfSeq} />}
                    {progressView === 'esperienza' && <PersonalDashboardPanel projectId={snapshot.projectId} topic={snapshot.topic} version={snapshot.asOfSeq} />}
                    {progressView === 'costi' && <CostsPanel snapshot={snapshot} />}
                    </TabPanel>
                    </div>
                    )}
                    {tab === 'sessioni' && (
                    <div className="project-group" data-group="sessioni">
                    <section className="card focus-card" aria-label={`Focus didattico per ${snapshot.topic}`} data-testid={`project-focus-${snapshot.projectId}`}>
                      <div className="card-header">
                        <div className="card-heading">
                          <h3>Focus didattico</h3>
                          <p className="card-description">Il nodo su cui stai studiando e le sessioni conservate. Di solito il nodo si sceglie dalla mappa in «Roadmap».</p>
                        </div>
                        <p className="focus-version">Versione di attivazione: <span data-testid={`activation-version-${snapshot.projectId}`}>{snapshot.focus.activationVersion}</span>.</p>
                      </div>
                      {snapshot.focus.activeSessionId ? (
                        <p className="focus-now" data-state="active" data-testid={`active-session-${snapshot.projectId}`}>
                          Sessione attiva sul nodo {nodeName(snapshot, snapshot.focus.sessions.find((session) => session.sessionId === snapshot.focus.activeSessionId)?.nodeId)}.
                        </p>
                      ) : <p className="focus-now">Nessuna sessione didattica attiva.</p>}
                      {/* ONECHAT: «Nuova chat» leaves the active chat in pause and starts another on the same node. */}
                      {(() => {
                        const active = snapshot.focus.sessions.find((session) => session.sessionId === snapshot.focus.activeSessionId && session.kind === 'study');
                        return active && <button type="button" data-testid={`new-chat-${snapshot.projectId}`} disabled={busy || project.status !== 'ready'}
                          onClick={() => void changeFocus(snapshot.projectId, active.nodeId, undefined, undefined, undefined, undefined, () => { window.location.hash = `project-${snapshot.projectId}:studio`; }, true)}>
                          <Icon name="plus" />Nuova chat su {nodeName(snapshot, active.nodeId)}
                        </button>;
                      })()}
                      {snapshot.focus.sessions.length > 0 && (
                        <ul className="list-rows focus-sessions" aria-label={`Sessioni didattiche per ${snapshot.topic}`}>
                          {snapshot.focus.sessions.map((learningSession) => (
                            <li key={learningSession.sessionId} data-testid={`learning-session-${learningSession.sessionId}`} data-status={learningSession.status}>
                              <p><span className="status-dot" data-status={learningSession.status === 'active' ? 'ready' : 'idle'} aria-hidden="true" />{learningSession.status === 'active' ? 'Sessione attiva' : 'Sessione in pausa'} sul nodo {nodeName(snapshot, learningSession.nodeId)}.</p>
                              {learningSession.nodes && <p className="focus-session-nodes" data-testid={`session-nodes-${learningSession.sessionId}`}>Nodi toccati: {learningSession.nodes.map((nodeId) => nodeName(snapshot, nodeId)).join(' → ')}.</p>}
                              {learningSession.status === 'suspended' && (
                                <p aria-readonly="true" data-testid={`session-readonly-${learningSession.sessionId}`}>
                                  Questa sessione è in pausa e in sola lettura.
                                </p>
                              )}
                              {learningSession.activities.length > 0 && (
                                <ul aria-label={`Attività conservate sul nodo ${nodeName(snapshot, learningSession.nodeId)}`}>
                                  {learningSession.activities.map((activity) => (
                                    <li key={activity.exerciseId}>Esercizio {activity.exerciseId}: {activity.phase}.{activity.phase === 'error' && (
                                      <> <button type="button" data-testid={`session-resume-evaluation-${activity.exerciseId}`} onClick={() => setResumeRequest({ projectId: snapshot.projectId, exerciseId: activity.exerciseId, nonce: Date.now() })}>
                                        Riprendi la valutazione
                                      </button></>
                                    )}</li>
                                  ))}
                                </ul>
                              )}
                              {/* A review session is reopened by «Riprendi il ripasso di oggi», never as a node. */}
                              {learningSession.status === 'suspended' && learningSession.kind !== 'review' && (
                                <button
                                  type="button"
                                  data-testid={`session-resume-node-${learningSession.sessionId}`}
                                  disabled={busy || project.status !== 'ready'}
                                  onClick={() => void changeFocus(snapshot.projectId, learningSession.nodeId, learningSession.sessionId)}
                                >
                                  Riprendi nodo {learningSession.nodeId}
                                </button>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                      {/* Nodes are normally chosen on the map: activation by identifier is the advanced path, open by default only without a roadmap. */}
                      <Disclosure summary="Attiva un nodo per identificativo" className="focus-manual" testId={`focus-manual-${snapshot.projectId}`}
                        defaultOpen={(snapshot.roadmap?.proposal?.concepts.length ?? 0) === 0}>
                      <form className="focus-form" onSubmit={(event) => submitNodeFocus(event, snapshot.projectId)}>
                        <Field id={`focus-node-${snapshot.projectId}`} label={`ID del nodo per ${snapshot.topic}`} hint="Scrivi l’identificativo o sceglilo dai suggerimenti.">
                          <input
                            id={`focus-node-${snapshot.projectId}`}
                            data-testid={`focus-node-${snapshot.projectId}`}
                            list={`focus-node-options-${snapshot.projectId}`}
                            value={nodeIds.get(snapshot.projectId) ?? ''}
                            onChange={(event) => { const nodeId = event.target.value; setNodeIds((current) => new Map(current).set(snapshot.projectId, nodeId)); }}
                            disabled={busy || project.status !== 'ready'}
                            aria-describedby={`focus-node-${snapshot.projectId}-hint`}
                            required
                            maxLength={128}
                            autoComplete="off"
                          />
                        </Field>
                        {/* Titles as option labels, not text: the node titles stay unique text on the page. */}
                        <datalist id={`focus-node-options-${snapshot.projectId}`}>
                          {snapshot.roadmap?.proposal?.concepts.map((concept) => <option key={concept.id} value={concept.id} label={concept.title} />)}
                        </datalist>
                        <button type="submit" data-testid={`activate-node-${snapshot.projectId}`} disabled={busy || project.status !== 'ready'} aria-busy={busy || undefined}>
                          Attiva nodo
                        </button>
                      </form>
                      </Disclosure>
                    </section>
                    </div>
                    )}
                {tab === 'repository' && snapshot.status === 'ready' && (
                  <section className="card repository-card" aria-label={`Repository Git per ${snapshot.topic}`} id={`repository-${project.projectId}`} data-testid={`repository-section-${project.projectId}`}>
                    <div className="card-header">
                      <div className="card-heading">
                        <h3>Repository Git</h3>
                        <p className="card-description">Il codice che il Tutor legge e cita per questo progetto.</p>
                      </div>
                      <div className="card-actions">
                        <button type="button" className="ghost small" data-testid={`repository-history-${project.projectId}`} onClick={() => void loadRepositoryHistory(project.projectId)}><Icon name="clock" />Cronologia importazioni</button>
                      </div>
                    </div>
                    {(repositorySource?.private || repositoryImport?.private) && (
                      <div>
                        <p>{(repositorySource?.credential ?? repositoryImport?.credential)
                          ? `Token Git · ultimi quattro: ${(repositorySource?.credential ?? repositoryImport?.credential)?.lastFour ?? 'non disponibili'} · collegato il ${(repositorySource?.credential ?? repositoryImport?.credential)?.linkedAt}`
                          : 'Credenziale Git da ricollegare.'}</p>
                        <p>La revoca del token sul servizio Git resta a tuo carico.</p>
                        <button type="button" data-testid={`repository-disconnect-${project.projectId}`} disabled={repositoryBusy !== null} onClick={() => void disconnectRepositoryCredential(project.projectId, repositorySource?.sourceId ?? project.projectId)}>Scollega</button>
                      </div>
                    )}
                    {repositoryHistory.has(project.projectId) && (
                      <section aria-label="Cronologia importazioni">
                        <ul>
                          {repositoryHistory.get(project.projectId)?.events.map((event) => (
                            <li key={event.eventId}>
                              {event.type === 'repository_import_cancelled'
                                ? event.data.repositoryUpdate && event.data.repositoryUpdate.updateId === event.refs.repositoryImportId
                                  ? event.data.repositoryUpdate.operation === 'exclusions' ? 'Applicazione delle esclusioni annullata' : 'Aggiornamento annullato'
                                  : event.data.repositoryImport?.message ?? 'Importazione annullata'
                                : event.type === 'repository_update_completed' || event.type === 'repository_update_failed'
                                  ? <>{event.type === 'repository_update_failed' ? 'Aggiornamento non riuscito' : 'Aggiornamento completato'}
                                    {event.data.repositoryUpdate?.message ? `: ${event.data.repositoryUpdate.message.replaceAll('`', '')}` : ''}</>
                                  : event.type === 'repository_import_succeeded' ? 'Importazione completata'
                                    : event.type === 'repository_import_failed' ? 'Importazione non riuscita'
                                      : event.type === 'repository_redirect_required' ? 'Nuovo indirizzo richiesto'
                                        : 'Scelta del riferimento richiesta'}
                              {' — '}{event.recordedAt}
                            </li>
                          ))}
                        </ul>
                        {repositoryHistory.get(project.projectId)?.nextBefore != null && (
                          <button type="button" data-testid={`repository-history-more-${project.projectId}`} onClick={() => void loadRepositoryHistory(project.projectId, repositoryHistory.get(project.projectId)?.nextBefore ?? undefined)}>Mostra importazioni precedenti</button>
                        )}
                      </section>
                    )}
                    {(repositorySource?.contentNotice ?? repositoryImport?.contentNotice) && (
                      <p role="note" data-testid="private-source-notice">{repositorySource?.contentNotice ?? repositoryImport?.contentNotice}</p>
                    )}
                    {repositorySource ? (
                      <>
                        {repositorySource.private && !repositorySource.credential && (
                          <form onSubmit={(event) => { event.preventDefault(); void reconnectRepositoryCredential(project.projectId, repositorySource.sourceId, repositorySource.url); }}>
                            <label htmlFor={`reconnect-token-${project.projectId}`}>Token Git personale</label>
                            <input id={`reconnect-token-${project.projectId}`} data-testid={`repository-reconnect-token-${project.projectId}`} type="password" autoComplete="off" required value={repositoryTokens.get(project.projectId) ?? ''} onChange={(event) => { const value = event.currentTarget.value; setRepositoryTokens((current) => new Map(current).set(project.projectId, value)); }} />
                            <button type="submit" data-testid={`repository-reconnect-${project.projectId}`} disabled={repositoryBusy !== null}>Ricollega</button>
                          </form>
                        )}
                        <p>Riferimento completo: <code>{repositorySource.ref}</code></p>
                        <p>Commit immutabile: <code>{repositorySource.snapshot.commit}</code></p>
                        {repositorySource.url.startsWith('local:') && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(repositorySource.ref) && (
                          <p>HEAD era staccato: per un aggiornamento scegli un branch.</p>
                        )}
                        {snapshot && (
                          <RepositoryUpdate
                            snapshot={snapshot}
                            client={client}
                            onAccepted={(receipt) => {
                              setMessage(receipt.status === 'completed' ? 'Annullamento registrato.' : 'Aggiornamento accettato. Attendo la conferma del worker.');
                              subscribeProject(receipt.projectId, receipt.seq - 1);
                            }}
                          />
                        )}
                        <p>
                          {repositorySource.snapshot.counts.files} file, {repositorySource.snapshot.counts.bytes} byte inclusi,
                          {' '}{repositorySource.snapshot.counts.excluded} esclusioni.
                        </p>
                        <label htmlFor={`repository-report-reason-${project.projectId}`}>Motivo di esclusione</label>
                        <select
                          id={`repository-report-reason-${project.projectId}`}
                          data-testid={`repository-report-reason-${project.projectId}`}
                          value={selectedReason}
                          onChange={(event) => { const reason = event.currentTarget.value; setRepositoryReportReasons((current) => new Map(current).set(project.projectId, reason)); }}
                        >
                          <option value="">Tutti i motivi</option>
                          {Object.keys(repositorySource.snapshot.importReport.excludedByReason).sort().map((reason) => (
                            <option key={reason} value={reason}>{reason}</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          data-testid={`repository-report-load-${project.projectId}`}
                          disabled={repositoryBusy !== null}
                          onClick={() => void loadRepositoryReport(project.projectId, selectedReason)}
                        >
                          Carica resoconto filtrato
                        </button>
                        {excludedEntries.length > 0 && (
                          <ul aria-label="Esclusioni del repository">
                            {excludedEntries.map((entry) => (
                              <li key={entry.path}><code>{entry.path}</code> — {entry.reason}</li>
                            ))}
                          </ul>
                        )}
                      </>
                    ) : (
                      <>
                        {repositoryImport?.status === 'importing' && (
                          <>
                            <p role="status">Importazione del repository in corso.</p>
                            <button type="button" data-testid={`repository-import-cancel-${project.projectId}`} disabled={repositoryBusy !== null} onClick={() => void cancelRepositoryImport(project.projectId)}>Annulla</button>
                          </>
                        )}
                        {repositoryImport?.status === 'cancelled' && <p role="status">{repositoryImport.message === 'Annullata dal learner' ? 'Annullata dal learner.' : repositoryImport.message ?? 'Annullata dal learner.'}</p>}
                        {repositoryImport?.status === 'failed' && <p role="status">{learnerError(repositoryImport.errorCode, repositoryImport.message)}</p>}
                        {repositoryImport?.status === 'redirect_required' && repositoryImport.redirectUrl && (
                          <>
                            <p>Il repository richiede un nuovo indirizzo: <code>{repositoryImport.redirectUrl}</code></p>
                            <button
                              type="button"
                              data-testid={`repository-redirect-accept-${project.projectId}`}
                              disabled={repositoryBusy !== null}
                              onClick={() => {
                                void disconnectRepositoryCredential(project.projectId, project.projectId);
                                setRepositoryTokens((current) => new Map(current).set(project.projectId, ''));
                                setRepositoryUrl(project.projectId, repositoryImport.redirectUrl ?? '');
                              }}
                            >
                              Usa il nuovo indirizzo
                            </button>
                          </>
                        )}
                        {repositoryImport?.status === 'awaiting_reference' && (
                          <>
                            <p>Scegli il riferimento completo da importare.</p>
                            <p>Il contenuto verrà inviato a: {providerDisclosureText(providerDisclosures)}.</p>
                            <ul aria-label="Riferimenti Git disponibili">
                              {repositoryImport.availableReferences.map((reference) => (
                                <li key={`${reference.name}:${reference.commit}`}>
                                  <button
                                    type="button"
                                    data-testid={`repository-reference-${project.projectId}-${reference.name}`}
                                    disabled={repositoryBusy !== null || providerDisclosures === null}
                                    onClick={() => void startRepositoryImport(project.projectId, repositoryImport.url, reference.name)}
                                  >
                                    {reference.name} — {reference.commit}
                                  </button>
                                </li>
                              ))}
                            </ul>
                          </>
                        )}
                        {(!repositoryImport || repositoryImport.status !== 'awaiting_reference' || (isPrivate && !repositoryImport.credential)) && (
                          <form onSubmit={(event) => {
                            event.preventDefault();
                            void startRepositoryImport(project.projectId, repositoryUrl, repositoryReference);
                          }}>
                            <fieldset disabled={repositoryImport?.status === 'importing'}>
                            <label>
                              <input type="checkbox" className="switch" data-testid={`repository-private-${project.projectId}`} checked={isPrivate} onChange={(event) => { const checked = event.currentTarget.checked; setRepositoryPrivate((current) => new Map(current).set(project.projectId, checked)); }} />
                              Repository privato
                            </label>
                            <p>Il contenuto verrà inviato a: {providerDisclosureText(providerDisclosures)}.</p>
                            {isPrivate && (
                              <div>
                                <p>Usa un token in sola lettura limitato a questo repository.</p>
                                <p>Istruzioni: <a href="https://docs.github.com/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens" data-testid="repository-token-help-github">GitHub</a> · <a href="https://docs.gitlab.com/user/profile/personal_access_tokens/" data-testid="repository-token-help-gitlab">GitLab</a> · <a href="https://forgejo.org/docs/latest/user/token-scope/" data-testid="repository-token-help-forgejo">Forgejo/Gitea</a></p>
                                <label htmlFor={`repository-token-${project.projectId}`}>Token Git personale</label>
                                <input id={`repository-token-${project.projectId}`} data-testid={`repository-token-${project.projectId}`} type="password" autoComplete="off" value={repositoryTokens.get(project.projectId) ?? ''} onChange={(event) => { const value = event.currentTarget.value; setRepositoryTokens((current) => new Map(current).set(project.projectId, value)); }} required={!repositoryImport?.credential || repositoryImport.errorCode === 'token_rejected' || repositoryImport.errorCode === 'credential_missing'} />
                              </div>
                            )}
                            <label htmlFor={`repository-url-${project.projectId}`}>URL HTTPS del repository</label>
                            <input
                              id={`repository-url-${project.projectId}`}
                              data-testid={`repository-url-${project.projectId}`}
                              type="url"
                              value={repositoryUrl}
                              onChange={(event) => setRepositoryUrl(project.projectId, event.currentTarget.value)}
                              maxLength={2048}
                              required
                            />
                            <label htmlFor={`repository-reference-${project.projectId}`}>Riferimento Git completo (opzionale)</label>
                            <input
                              id={`repository-reference-${project.projectId}`}
                              data-testid={`repository-reference-input-${project.projectId}`}
                              value={repositoryReference}
                              onChange={(event) => { const reference = event.currentTarget.value; setRepositoryReferences((current) => new Map(current).set(project.projectId, reference)); }}
                              maxLength={1024}
                              placeholder="refs/heads/main, refs/tags/v1.0 o SHA del commit"
                            />
                            <button type="submit" data-testid={`repository-import-${project.projectId}`} disabled={repositoryBusy !== null || busy || providerDisclosures === null}>
                              {repositoryBusy === project.projectId || repositoryImport?.status === 'importing' ? 'Importazione in corso…' : repositoryImport?.errorCode === 'token_rejected' ? 'Aggiorna token e importa' : repositoryImport?.errorCode === 'credential_missing' ? 'Ricollega e importa' : repositoryImport?.status === 'failed' ? 'Riprova' : 'Importa repository'}
                            </button>
                            </fieldset>
                          </form>
                        )}
                        {localRepositoriesEnabled && repositoryImport?.status !== 'importing' && (
                          <section aria-label="Importa da cartella locale">
                            <button type="button" data-testid={`repository-local-${project.projectId}`} onClick={() => void showLocalRepositories(project.projectId)}>Cartella locale</button>
                            {localProject === project.projectId && (
                              <>
                                <p>Si importa l’ultimo commit del branch attivo: le modifiche non salvate in un commit e i file non tracciati restano fuori.</p>
                                {localError ? <p role="alert">Impossibile caricare cartelle e informativa provider. Riprova.</p> : localProviders === null ? <p role="status">Caricamento cartelle e informativa provider…</p> : (
                                  <form onSubmit={(event) => {
                                    event.preventDefault();
                                    if (localSelection) void startRepositoryImport(project.projectId, `local:${localSelection}`);
                                  }}>
                                    <p>Il contenuto verrà inviato a: {providerRecipients(localProviders)}. La cartella locale è privata e non viene inviata nel livello Contenuti.</p>
                                    <label htmlFor={`local-repository-${project.projectId}`}>Repository locale</label>
                                    <select id={`local-repository-${project.projectId}`} data-testid={`repository-local-select-${project.projectId}`} disabled={localRepositories === null} value={localSelection} onChange={(event) => setLocalSelection(event.target.value)} required>
                                      <option value="">Scegli una cartella</option>
                                      {localRepositories?.map((path) => <option key={path} value={path}>{path}</option>)}
                                    </select>
                                    {localRepositories === null && <p role="status">Caricamento delle cartelle locali…</p>}
                                    {localRepositories?.length === 0 && <p>Nessun repository disponibile nella tua cartella.</p>}
                                    <button type="submit" data-testid={`repository-local-import-${project.projectId}`} disabled={!localSelection || repositoryBusy !== null}>Importa cartella locale</button>
                                  </form>
                                )}
                              </>
                            )}
                          </section>
                        )}
                      </>
                )}
              </section>
            )}
                    </TabPanel>
                  </ProjectNotebook>
                ) : (
                  <div className="workspace-loading" role="status" aria-label="Caricamento del progetto"><span className="skeleton" /><span className="skeleton" /><span className="skeleton" /></div>
                )}
              </section>
            );
          })}
        </ExampleDrafts>
      )}
      {/* The archive belongs to «Oggi», with the list of the projects: a project page shows only its project. */}
      {currentProject === null && <ArchivedProjects client={client} revision={archiveRevision} />}
      {testerView && (
        <section aria-label="Vista tester" data-testid="tester-view-panel">
          <h2>Vista tester</h2>
          <p role="status">{testerView.active ? 'Vista tester accesa.' : 'Vista tester spenta.'}</p>
          <button
            type="button"
            aria-label={testerView.active ? 'Spegni vista tester' : 'Accendi vista tester'}
            aria-pressed={testerView.active}
            data-testid="tester-view-toggle"
            disabled={busy}
            onClick={() => void toggleTesterView()}
          >
            {testerView.active ? 'Spegni vista tester' : 'Accendi vista tester'}
          </button>
          {testerView.active && dialogProject === null && <QaSurface log={qa} client={client} snapshots={projectSnapshots} dialogProjectId={null} simulations={testerView.simulations === true} />}
          {testerView.panel && (
            <div>
              <h3>Diagnostica per la schermata</h3>
              <dl>
                <dt>Fase</dt>
                <dd><code>{testerView.panel.phase}</code></dd>
                <dt>Schermata</dt>
                <dd><code>{testerView.panel.screen}</code></dd>
                <dt>Account titolare</dt>
                <dd><code>{testerView.panel.accountId}</code></dd>
              </dl>
              <h4>Progetti della schermata</h4>
              {testerView.panel.projects.length === 0 ? <p>Nessun progetto.</p> : (
                <ul>
                  {testerView.panel.projects.map((project) => (
                    <li key={project.projectId}>
                      <code>{project.projectId}</code> — {project.status} — sequenza {project.asOfSeq}
                    </li>
                  ))}
                </ul>
              )}
              {testerView.panel.projects.map((project) => {
                const loaded = projectSnapshots.get(project.projectId);
                return loaded ? <div key={project.projectId}><TesterPool snapshot={loaded} client={client} onReload={applySnapshot} /><TesterPoolDiagnostics snapshot={loaded} client={client} revision={poolRevisions.get(project.projectId) ?? 0} /><TesterElo snapshot={loaded} client={client} revision={eloRevisions.get(project.projectId) ?? 0} /><TesterEloCalibration snapshot={loaded} client={client} revision={eloRevisions.get(project.projectId) ?? 0} /><TesterSelections snapshot={loaded} client={client} /><TesterOperations snapshot={loaded} client={client} /><TesterMemory snapshot={loaded} client={client} /></div> : null;
              })}
            </div>
          )}
          {testerView.active && <TesterReviewerCalibration client={client} />}
        </section>
      )}
    </main></TutorDraftContext.Provider></CapstoneAccount.Provider>
  );
}
