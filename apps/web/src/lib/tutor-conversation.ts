import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { EXERCISE_REQUEST_MESSAGE, HINT_REQUEST_MESSAGE, ModelConfigurationRequestSchema, type ExerciseView, type ModelConfigurationRequest, type NextStep } from '@mentat/contract';
import { blocksStudyHelp, teachingGuidance, saveStudyGuidance, type StudySuggestion } from '@mentat/db';
import { type NotebookHit, type TakenMessage, administerExerciseInTransaction, appendProjectEvent, buildExerciseView, calculateProjectLearning, createRepositoryReader, deliverQueuedTutorMessages, describeHistoryRead, ensureReviewPlan, exerciseReturnKind, getCurrentProviderDisclosure, getModelConfiguration, hasNotebook, hasPlannedReview, latestUsableSummary, listSessions, moveChatByTutor, probeExerciseAdministration, readConversation, readEntryAttachments, readExplainAgainIntent, readHistory, readPretestOrientations, readProjectReviewNeed, readProjectSessionFocus, readReviewReport, readTakenMessages, readTargetExerciseStates, saveNotebookReads, searchHistory, searchNotebook, recordTutorInterruption, startDeferredExerciseReturn, wasExerciseRequested } from '@mentat/db';
import { classifyProviderAttempt, costOfInvocation, decideNextInvocation, isExplicitSessionChangeRequest, recommendedNextNodes, resolveErrorCheck, waitAfterRejection, type CycleAttempt, type PreparationProjectFacts } from '@mentat/engine';
import type { DiagnosticMeasurement, RoadmapProposal, StudyTechnique } from '@mentat/engine';
import { createPiModelSession, createTutorToolRegistry, HISTORY_TUTOR_TOOLS, NOTEBOOK_TUTOR_TOOL, OPEN_NODE_TUTOR_TOOL, PiAiInvocationError, PREPARATION_CONCEPT_ID, REPOSITORY_TUTOR_TOOLS, runTutorAgent, TutorProviderError, type ExplainArgs, type ListFilesArgs, type ListSessionsArgs, type OpenNodeArgs, type Presentation, type ReadFileArgs, type ReadHistoryArgs, type SearchCodeArgs, type SearchHistoryArgs, type SearchNotebookArgs, type TutorAgentAction } from '@mentat/llm';
import { newCommandId } from '@mentat/sdk';
import { configurationUnavailability, observationForError, readProviderSecrets } from '../../../worker/src/provider-verifications';
import { readLimits } from '../../../../packages/instance/src/limits';
import { learnerNow } from './account-clock';
import { CHECK_INVITATION, checkForReturn, type ReturnCheck } from './exercise-check';
import { readConfirmedComparison, readNodeEvidence, type Comparison } from './node-evidence';
import { enqueueWork, type WebRuntime } from './runtime';
import { canReuseTutorArtifact, inactiveSourcePlaceholders, listReusableTutorArtifacts, publishTutorBlock, readPretest, readTutorArtifactOutcomes, requestStaticArtifacts, reuseTutorArtifact, withoutInactiveSourceContent } from '@mentat/db';
import { canReuseLibraryArtifact, copyFromLibrary } from '@mentat/db';
import { lockTurnLibrary, turnLibrary } from './turn-library';
import { tutorPluginTools } from '@mentat/llm';
import { accountNow, chatSectionIdle, exerciseCommentState, readRephraseCounts, readRephraseIntent, readSessionReviewView, storableTutorOutput, takeProviderSimulation } from '@mentat/db';
import { notebookTurnImages } from '@mentat/db';
import { notebookRaster } from './notebook-raster';
import { reviewConversationScope } from '@mentat/engine';
import { ensureSummary, settleContinuity } from '../../../worker/src/context-summaries';
import { tutorPlainText } from '../../app/tutor-markdown';
import { ARTIFACT_NOT_REUSABLE, EXERCISE_REFUSALS, exerciseReturnFact, FAILED_EVALUATION_COVERAGE_REFUSAL, NODE_UNAVAILABLE, openNodeRefusal, PREPARATION_ARTIFACT_REFUSAL, PRETEST_READ_SOURCE, PREVIOUS_ANSWER_REFUSAL, REPOSITORY_READ_SOURCES, reviewsAtResumption, tutorContextEntries, tutorConversationContext, tutorNode, tutorNotebookHit, tutorPreparationContext, tutorPretestRead, tutorTurnContext, tutorWebResource, unknownTargetRefusal, type TutorQuestionFact } from './tutor-context';
import { describeTutorPrompt, simulatedProviderFetch, summarizeArtifactSpec, tutorTraceSteps } from '@mentat/llm';
import type { CodeCitation, CriticFocus, IsolatedTutorChoice, ProviderSimulationOutcome, RephraseChoice } from '@mentat/contract';
import { challengeTurn, contrastTurn, simplifyTurn, teachBackTurn, workedExampleTurn, type IsolatedTutorTurn } from '@mentat/llm';
import { reviewPlanSettings } from '../../../../packages/instance/src/review-settings';
import { WEB_SEARCH_TUTOR_TOOL, type WebSearchArgs } from '@mentat/llm';
import { searchForTurn, webSearchOrigin, type WebRead } from './web-search-permission';

/**
 * A structured value the Tutor is about to receive, with the text of every excerpt or citation of an attachment that is no longer active replaced by its
 * placeholder. It walks the whole value, not a known field: citations also live inside blocks (`artifacts[].steps[].citations`), in the fact of an exercise
 * returning, in evidence items and in reads kept from an earlier attempt. The stored data is never changed; what the learner reads stays as it was.
 */
async function withoutInactiveSources<T>(pool: Pool, projectId: string, value: T): Promise<T> {
  return withoutInactiveSourceContent(value, await inactiveSourcePlaceholders(pool, projectId, value));
}

const NOTEBOOK_READ_SOURCE = 'quaderno:i documenti e gli appunti';
type SocraticHelp = { conceptId: string | null; questionSeq?: number };
/** An action ready to be written: `check` is the one check Mentat confirmed on the error of a graded exercise, in place of the proposal of the model. */
type DeliveredAction = TutorAgentAction & WebRead & { studySuggestion?: StudySuggestion; socratic?: SocraticHelp; check?: ConfirmedCheck; libraryGrants?: string[] };

/** `node_id`: the session's node; for a `preparation` session, which has none, {@link PREPARATION_CONCEPT_ID}, the concept its actions name. */
type TutorTurn = { project_id: string; session_id: string; account_id: string; activation_version: number; node_id: string; kind: 'study' | 'review' | 'preparation'; exercise_id: string | null; trigger_key: string | null; activity_technique: StudyTechnique | null; teach_back_entry_id: string | null; example_entry_id: string | null; confirmed_reads: { conceptId: string; result: unknown; history?: true }[] };

/** Only an ordinary study turn may be shown the library. Its answer carries the permissions it read under, an empty list when none. */
function mayReadLibrary(turn: TutorTurn): boolean {
  return turn.kind === 'study' && !turn.exercise_id && !turn.teach_back_entry_id && !turn.example_entry_id;
}

function withoutErrorCheck(action: TutorAgentAction): TutorAgentAction {
  if (action.action !== 'explain' || !('errorCheck' in action.args)) return action;
  const args = { ...action.args };
  delete args.errorCheck;
  return { ...action, args };
}

type ConfirmedCheck = ReturnCheck | { fallback: ReturnCheck; comparison: Comparison; revision: string };
function matchesStep(
  comparison: Comparison, exercise: Extract<ExerciseView, { phase: 'evaluated' }>, proposal: ExplainArgs['errorCheck'], check: ReturnCheck,
): boolean {
  if (!proposal || proposal.kind === 'unknown') return true;
  if (proposal.criterionId !== comparison.criterionId || proposal.kind !== check) return false;
  const { evidence, answer } = exercise;
  const observations = evidence.detail?.misconceptions;
  const quote = Array.isArray(observations) && observations[comparison.misconceptionIndex]?.quote;
  if (typeof quote !== 'string') return false;
  const step = proposal.step.normalize('NFC').trim();
  if (quote.normalize('NFC').trim() !== step) return resolveErrorCheck(quote, evidence.criteria, proposal) === proposal.kind;
  if (answer.kind !== 'answer' || answer.response.type !== 'open_short' || typeof answer.response.text !== 'string') return false;
  const text = answer.response.text.normalize('NFC');
  const at = text.indexOf(step);
  return at !== -1 && at === text.lastIndexOf(step);
}

function comparisonCue(reference: { prompt: string; point: string }, kind: Comparison['kind']): string {
  const line = reference.prompt.trim().split(/\r|\n/u, 1)[0]!;
  const sentence = line.match(/^(?:`[^`]+`|[^`])+?(?:[.!?](?=\s|$)|$)/u)?.[0];
  const lead = sentence && /^.{1,80}$/u.test(sentence) ? sentence.replace(/\.$/u, '')
    : line.match(/^[^`]{1,79}(?=\s)/u)?.[0].concat('…');
  const where = lead ? `Nell’esercizio «${lead}»` : 'In una prova precedente';
  const result = kind === 'after_success' ? 'ti era riuscito' : 'era da rivedere';
  return `${where} il punto «${reference.point.trim().replace(/\s+/gu, ' ')}» ${result}.`;
}

/**
 * The Tutor's questions a turn reads; `open.id` is the entry a verdict of this turn goes on, when `open.answered`, and `open.replyId` the
 * learner message of this turn that answers it (LEARNQA: the verdict confirms it as the answer).
 */
type TutorQuestions = { solved: TutorQuestionFact[]; open: (TutorQuestionFact & { id: string; answered: boolean; replyId: string | null }) | null };

/**
 * TUTOR12: the Tutor's questions a turn reads (`tutorQuestions`): those on the turn's node the learner solved, in every chat of the
 * project (by the node the question is on, not the section of its entry: a recall question of a resumption is on its own node, D14), and
 * the open question of this chat. The open one is the question that a message this turn takes answers (the entry it replies to, else the
 * latest question before it in the same section of the chat), while it is not solved: only then is a verdict admitted; otherwise it is the
 * latest question of the chat while it is not solved. A command answers nothing: a «Riformula» choice, «Spiegami di nuovo questo», the
 * composer's exercise request.
 */
async function readTutorQuestions(db: Pool | PoolClient, turn: TutorTurn, taken: readonly TakenMessage[]): Promise<TutorQuestions> {
  const solved = await db.query<{ seq: number; question: string; question_node_id: string }>(
    `SELECT seq, COALESCE(question, text) AS question, COALESCE(question_node_id, node_id) AS question_node_id FROM tutor_entries
     WHERE project_id=$1 AND COALESCE(question_node_id, node_id)=$2 AND author='tutor' AND NOT interrupted AND question_outcome='correct' ORDER BY seq`,
    [turn.project_id, turn.node_id]);
  // An ask is a question even when the Tutor omitted its optional summary, including in an older chat.
  const questions = (await db.query<{ id: string; seq: number; question: string; question_node_id: string | null; question_outcome: 'correct' | 'incorrect' | null }>(
    `SELECT id, seq, COALESCE(question, text) AS question, COALESCE(question_node_id, node_id) AS question_node_id, question_outcome FROM tutor_entries
     WHERE session_id = $1 AND author = 'tutor' AND NOT interrupted AND (action = 'ask' OR question IS NOT NULL) ORDER BY seq DESC`, [turn.session_id])).rows;
  const sectionStarts = (await db.query<{ seq: number }>('SELECT seq FROM tutor_node_changes WHERE session_id = $1', [turn.session_id])).rows.map((row) => Number(row.seq));
  const answeredBy = (reply: TakenMessage) => {
    if (reply.reply_to_entry_id !== null) return questions.find((question) => question.id === reply.reply_to_entry_id);
    const latest = questions.find((question) => Number(question.seq) < reply.seq);
    return latest && !sectionStarts.some((seq) => seq > Number(latest.seq) && seq < reply.seq) ? latest : undefined;
  };
  const reply = taken.filter((message) => message.rephrase_of === null && !message.explain_again && message.text !== EXERCISE_REQUEST_MESSAGE && message.text !== HINT_REQUEST_MESSAGE && !message.from_notebook).reverse()
    .map((message) => ({ message, question: answeredBy(message) })).find(({ question }) => question !== undefined);
  const answered = reply?.question;
  const open = answered && answered.question_outcome !== 'correct' ? answered : questions[0]?.question_outcome !== 'correct' ? questions[0] : undefined;
  return {
    solved: solved.rows.map((entry) => ({ seq: Number(entry.seq), question: entry.question, nodeId: entry.question_node_id, outcome: 'correct' })),
    open: open ? { id: open.id, seq: Number(open.seq), question: open.question, nodeId: open.question_node_id, outcome: open.question_outcome,
      answered: open === answered, replyId: open === answered ? reply!.message.id : null } : null,
  };
}

/** TUTORPREP: the preparation as the cards show it to the learner: goal, competenze, the roadmap and its proposal (`tutorPreparationContext` builds what the Tutor reads of it). */
async function readPreparationFacts(pool: WebRuntime['database']['pool'], projectId: string): Promise<PreparationProjectFacts> {
  const row = (await pool.query<{ goal: PreparationProjectFacts['goal']; confirmed: { statement: string }[] | null; proposed: { statement: string }[] | null;
    proposal_status: 'pending' | 'completed' | 'failed' | null; roadmap_status: NonNullable<PreparationProjectFacts['roadmap']>['status'] | null; proposal: RoadmapProposal | null }>(
    `SELECT p.goal, s.confirmed, s.proposed, s.proposal_status, r.status AS roadmap_status, r.proposal
     FROM projects p LEFT JOIN project_performance_selections s ON s.project_id = p.id LEFT JOIN project_roadmaps r ON r.project_id = p.id
     WHERE p.id = $1`, [projectId])).rows[0];
  return {
    goal: row?.goal ?? null,
    ...(row?.confirmed ? { performances: { confirmed: row.confirmed, ...(row.proposal_status ? { proposed: row.proposed ?? [], proposalStatus: row.proposal_status } : {}) } } : {}),
    ...(row?.roadmap_status ? { roadmap: { status: row.roadmap_status, proposal: row.proposal } } : {}),
  };
}

export async function processTutorTurn(runtime: WebRuntime, turnId: string): Promise<void> {
  runtime.diagnostics.enterTurn();
  try {
    // F23: a held answer whose deletion was cancelled while this process owned the turn is released now (the cancellation's own release
    // could not take the turn).
    if (await ownTutorTurn(runtime, turnId) && await isReleasedHeldTurn(runtime, turnId)) {
      void processTutorTurn(runtime, turnId).catch((error: unknown) => {
        console.error('A held Tutor answer could not be released:', error instanceof Error ? error.message : 'unknown');
      });
      return;
    }
    const next = await runtime.database.pool.query<{ id: string }>(
      "SELECT id FROM tutor_turns WHERE session_id=(SELECT session_id FROM tutor_turns WHERE id=$1) AND status='accepted'", [turnId]);
    for (const turn of next.rows) if (turn.id !== turnId) void processTutorTurn(runtime, turn.id);
  }
  finally { runtime.diagnostics.leaveTurn(); }
}

/** A turn still running with an accepted answer and no pending deletion of its account: an answer held during a deletion since cancelled. */
async function isReleasedHeldTurn(runtime: WebRuntime, turnId: string): Promise<boolean> {
  const held = await runtime.database.pool.query(
    `SELECT 1 FROM tutor_turns t WHERE t.id=$1 AND t.status='running'
       AND NOT EXISTS (SELECT 1 FROM account_deletion_requests r WHERE r.account_id=t.account_id)
       AND EXISTS (SELECT 1 FROM provider_attempts a WHERE a.tutor_turn_id=t.id AND a.validation='accepted' AND a.raw_output IS NOT NULL)`, [turnId]);
  return held.rowCount !== 0;
}

/**
 * F23: after a cancellation, the answers the Tutor prepared while the deletion was pending. Each goes through the commit of its turn again,
 * which checks ownership, activation version and the session before writing; one that a process still owns is released by that process.
 */
export async function releaseHeldTutorTurns(runtime: WebRuntime, accountId: string): Promise<void> {
  const held = await runtime.database.pool.query<{ id: string }>("SELECT id FROM tutor_turns WHERE account_id=$1 AND status='running'", [accountId]);
  await Promise.all(held.rows.map(({ id }) => processTutorTurn(runtime, id)));
}

/** Runs or resumes the turn if no other owner holds its session; true when this call owned it. */
async function ownTutorTurn(runtime: WebRuntime, turnId: string): Promise<boolean> {
  const owner = await runtime.tutorOwners.connect();
  let locked = false;
  const session = await owner.query<{ session_id: string }>('SELECT session_id FROM tutor_turns WHERE id=$1', [turnId]);
  const lockKey = `tutor-session:${session.rows[0]?.session_id ?? turnId}`;
  try {
    const claim = await owner.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked", [lockKey]);
    locked = claim.rows[0]?.locked === true;
    if (!locked) return false;
    const interrupted = await owner.query<TutorTurn>(
      `SELECT t.*, COALESCE(t.node_id, $2) AS node_id, s.kind FROM tutor_turns t JOIN learning_sessions s ON s.id=t.session_id WHERE t.id=$1 AND t.status='running'`, [turnId, PREPARATION_CONCEPT_ID],
    );
    const turn = interrupted.rows[0];
    if (!turn) { await executeTutorTurn(runtime, turnId); return true; }
    const saved = await owner.query<{ raw_output: DeliveredAction }>(
      "SELECT raw_output FROM provider_attempts WHERE tutor_turn_id=$1 AND validation='accepted' AND raw_output IS NOT NULL ORDER BY attempt_number DESC LIMIT 1", [turnId],
    );
    if (saved.rows[0]) {
      // A saved action the code no longer admits (an erased quote, a changed gate) ends the turn as a live refusal does.
      try { await completeTutorTurn(runtime, turnId, turn, saved.rows[0].raw_output); } catch {
        console.error('Recovered Tutor turn refused.');
        await failTutorTurn(runtime, turnId, turn, null);
      }
      return true;
    }
    // A sent invocation with no durable output has an uncertain outcome: only an explicit new command may resend.
    const sending = await owner.query<{ id: string }>("SELECT id FROM provider_attempts WHERE tutor_turn_id=$1 AND status='sending' ORDER BY attempt_number", [turnId]);
    for (const attempt of sending.rows) await recordTutorInterruption(runtime.database.pool, turnId, attempt.id, runtime.clock.now());
    const classification = classifyProviderAttempt({ kind: 'sending_without_response' });
    await owner.query('BEGIN');
    try {
      await owner.query('SELECT 1 FROM projects WHERE id=$1 FOR UPDATE', [turn.project_id]);
      await owner.query("UPDATE provider_attempts SET status=$3, attempt_class=$3, completed_at=$2 WHERE tutor_turn_id=$1 AND status='sending'", [turnId, runtime.clock.now(), classification.class]);
      await markTutorTurnFailed(owner, runtime, turnId, turn, null);
      await owner.query('COMMIT');
    } catch (error) { await owner.query('ROLLBACK'); throw error; }
    return true;
  } finally {
    if (locked) await owner.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]);
    owner.release();
  }
}

/** The turn is still the one the project waits for: the learner may have moved, stopped it or lost the access meanwhile. */
async function requireActiveTurn(pool: Pool, turnId: string): Promise<void> {
  const valid = await pool.query(`SELECT 1 FROM tutor_turns t JOIN projects p ON p.id=t.project_id
    JOIN learning_sessions s ON s.id=t.session_id JOIN accounts a ON a.id=t.account_id
    WHERE t.id=$1 AND t.status='running' AND p.activation_version=t.activation_version AND s.status='active' AND a.deactivated_at IS NULL AND NOT a.password_change_required`, [turnId]);
  if (!valid.rowCount) throw new Error('Tutor turn was superseded.');
}

async function prepareTutorInput(runtime: WebRuntime, turnId: string, turn: TutorTurn, cancellation: AbortController, teachBack: IsolatedTutorTurn | undefined) {
  const pool = runtime.database.pool;
  const notebookReads: NotebookHit[] = [];
  let webRead: WebRead = {};
  if (!teachBack) {
    // Outside any transaction: a failure leaves the log and the pending activity as they are and the context uncompacted.
    const compaction = await ensureSummary({ pool, vault: runtime.vault, now: () => runtime.clock.now(), signal: cancellation.signal, kind: 'compaction', accountId: turn.account_id, projectId: turn.project_id, sessionId: turn.session_id });
    const continuity = await settleContinuity({ pool, vault: runtime.vault, now: () => runtime.clock.now(), signal: cancellation.signal, accountId: turn.account_id, projectId: turn.project_id, sessionId: turn.session_id });
    const conversation = await readConversation(pool, turn.project_id, turn.session_id, 'all');
    const project = await pool.query<{ goal: unknown; proposal: RoadmapProposal | null; has_repository: boolean; web_provider: string | null; web_version: number | null; web_terms: string | null }>(
      `SELECT p.goal, r.proposal, web.provider AS web_provider, web.version AS web_version, web.public_terms AS web_terms,
              EXISTS (SELECT 1 FROM repository_sources s WHERE s.project_id=p.id AND s.current_snapshot_id IS NOT NULL) AS has_repository
       FROM projects p LEFT JOIN project_roadmaps r ON r.project_id=p.id AND r.status='approved'
       LEFT JOIN project_web_search web ON web.project_id=p.id
       WHERE p.id=$1 AND p.account_id=$2`, [turn.project_id, turn.account_id]);
    const roadmap = project.rows[0]?.proposal;
    // I23: what the Tutor reads of the learning (progress, memory, the review) is as of the account's time (its test clock, if any).
    const learnerTime = await learnerNow(runtime, turn.account_id);
    const learning = await calculateProjectLearning(pool, turn.project_id, learnerTime);
    // What the Tutor reads of a node is built by `tutorNode`; here only what it is built from is read.
    const readNode = async (conceptId: string) => {
      const concept = roadmap?.concepts.find((item) => item.id === conceptId);
      if (!roadmap || !concept) return NODE_UNAVAILABLE;
      const targets = roadmap.targets.filter((target) => target.conceptId === conceptId);
      const evidence = await readNodeEvidence(pool, turn.project_id, turn.account_id, targets);
      const inactive = await inactiveSourcePlaceholders(pool, turn.project_id, evidence.flatMap((row) => row.recent ? [row.recent.item] : []));
      return tutorNode({ roadmap, concept, learning, evidence, inactive });
    };
    // The exercise may have been opened before its source was archived: the fact carries the item, whose excerpts are not handed to the Tutor again.
    const exercise = turn.exercise_id ? await buildExerciseView(pool, turn.exercise_id) as ExerciseView | null : null;
    const returnKind = exerciseReturnKind(turn.trigger_key);
    const returnFact = exercise ? await withoutInactiveSources(pool, turn.project_id, exerciseReturnFact(exercise, returnKind)) : null;
    // The learner just resumed this node: the first message is short and picks the thread up where it was left.
    const resumed = await pool.query<{ suspended_at: Date; seq: number }>(
      `SELECT suspended_at, seq FROM tutor_resumptions WHERE session_id=$1
         AND seq > COALESCE((SELECT max(seq) FROM tutor_study_entries WHERE session_id=$1 AND author='tutor' AND NOT interrupted), 0) ORDER BY seq DESC LIMIT 1`, [turn.session_id]);
    const repository = createRepositoryReader(pool, turn.account_id, turn.project_id);
    const hasRepository = project.rows[0]?.has_repository ?? false;
    const labsEnabled = Boolean(process.env.MENTAT_LAB_ORIGIN);
    const attachments = await repository.activeAttachments();
    const activity = turn.activity_technique;
    const rephrase = activity ? null : await readRephraseIntent(pool, turn.session_id, null);
    const rephraseDays = readLimits().rephraseWindowDays;
    const rephraseCounts = await readRephraseCounts(pool, turn.account_id, runtime.clock.now(), rephraseDays);
    const artifactOutcomes = await readTutorArtifactOutcomes(pool, turn.project_id, turn.session_id);
    const explainAgain = activity ? null : await readExplainAgainIntent(pool, turn.session_id);
    // V05: between the trials of a review the Tutor knows the review and the learned prerequisites to revisit, and may address them; the
    // trials stay the plan's. In a review the concept of a «Spiegami di nuovo questo» target is in scope too: the offer stands before a
    // planned item. A study turn keeps its node only, whatever intent the message names (FIXV05), except when it resumes: then the nodes of
    // the targets the review plan gives to review now are in scope too, for one recall question (TUTORCTX, D14).
    const review = turn.kind === 'review' ? await readSessionReviewView(pool, turn.session_id, learnerTime) as { items: { conceptId: string }[] } | null : null;
    const reviewScope = review && roadmap && learning ? reviewConversationScope({
      roadmap, reviewConceptIds: review.items.map((item) => item.conceptId), concepts: learning.projections.concepts,
      targets: learning.projections.targets, memory: learning.projections.memory, now: learnerTime,
    }) : null;
    // D14: the recall belongs to the first turn of the resumption: once a turn of this session has completed after its last resumption,
    // whatever its action (`next` writes no entry), the targets to review and the scope of their nodes are gone. A completed turn is
    // anchored to the `conversation_updated` event its completion appends; the project's activation version is not the session's (an
    // erasure of another session moves it without resuming this one).
    const resumption = turn.kind === 'study' ? resumed.rows[0] : undefined;
    const recallPending = resumption !== undefined && !(await pool.query(
      `SELECT 1 FROM project_events e JOIN tutor_turns t ON t.id::text = e.refs->>'turnId'
       WHERE e.project_id=$1 AND e.session_id=$2 AND e.event_type='conversation_updated' AND e.seq >= $3 AND t.status='completed' LIMIT 1`,
      [turn.project_id, turn.session_id, resumption.seq])).rowCount;
    const toRecall = !activity && roadmap && recallPending ? reviewsAtResumption(roadmap, await readProjectReviewNeed(pool, turn.account_id, turn.project_id, learnerTime)) : [];
    const otherConceptIds = review ? [...reviewScope?.conceptIds ?? [], ...roadmap?.targets.filter((target) => target.id === explainAgain?.targetId).map((target) => target.conceptId) ?? []]
      : toRecall.map((node) => node.id).filter((conceptId) => conceptId !== turn.node_id);
    const entries = tutorContextEntries(conversation, compaction.summary);
    const taken = activity ? [] : await readTakenMessages(pool, turn.session_id, turnId);
    const questions = await readTutorQuestions(pool, turn, taken);
    const conversationContext = tutorConversationContext({
      conversation, entries, compaction: compaction.summary, continuity, ...(turn.kind === 'preparation' ? {} : { nodeId: turn.node_id }),
      attachments: await readEntryAttachments(pool, entries.flatMap((entry) => entry.attachmentIds ? [entry.entryId] : [])),
      // A passage cited before its source was archived stays readable in the chat, but is not handed to the model again: wherever the entry carries it.
      inactive: await inactiveSourcePlaceholders(pool, turn.project_id, entries),
      chat: await latestUsableSummary(pool, { projectId: turn.project_id, kind: 'chat', sessionId: null, now: runtime.clock.now() }),
    });
    // TUTORPREP: in preparation there is no node: the Tutor reads the preparation as the learner sees it, and the conversation.
    const targetStates = turn.kind === 'preparation' ? [] : await readTargetExerciseStates(pool, turn.project_id, learnerTime);
    const currentNode = turn.kind === 'preparation' ? undefined : await readNode(turn.node_id);
    const turnContext = turn.kind === 'preparation'
      ? tutorPreparationContext({ preparation: await readPreparationFacts(pool, turn.project_id), conversation: conversationContext })
      : tutorTurnContext({
        roadmap, nodeId: turn.node_id, goal: project.rows[0]?.goal, node: currentNode, learning, targetStates,
        pretestOrientations: await readPretestOrientations(pool, turn.project_id, learnerTime),
        // The session's Tutor actions, the latest first: its messages and its `next` proposals, which write no entry. `domandeDiFila`
        // counts the questions in a row that declared each target; any other action breaks it. LEARNQA: among them, in their place in
        // time, every graded exercise administered in the session (also one the learner started alone, which no Tutor action names) and
        // every change of node: `messaggiSenzaProva` counts back to the latest of them.
        tutorActions: (await pool.query<{ action: string | null; covered_target_ids: string[] }>(
          `SELECT action, covered_target_ids FROM (
             SELECT seq, action, covered_target_ids FROM tutor_study_entries WHERE session_id = $1 AND author = 'tutor' AND NOT interrupted AND teach_back IS NULL
             UNION ALL
             SELECT seq, 'next', '{}'::text[] FROM project_events WHERE project_id = $2 AND session_id = $1 AND event_type = 'next_step_proposed'
             UNION ALL
             SELECT seq, 'exercise', '{}'::text[] FROM project_events WHERE project_id = $2 AND session_id = $1 AND event_type = 'exercise_administered'
             UNION ALL
             SELECT seq, 'node_change', '{}'::text[] FROM tutor_node_changes WHERE session_id = $1
           ) actions ORDER BY seq DESC`, [turn.session_id, turn.project_id],
        )).rows.map((row) => ({ action: row.action, targetIds: row.covered_target_ids })),
        questions,
        attachments, returnFact, suspendedAt: resumed.rows[0]?.suspended_at ?? null, reviewsAtResumption: toRecall,
        // ONECHAT: the first turn of a section knows where the chat came from; a study turn knows the review ended since the Tutor last wrote.
        nodeChange: turn.kind === 'study' ? (await pool.query<{ previous_node_id: string; changed_by: 'learner' | 'tutor' }>(
          `SELECT previous_node_id, changed_by FROM tutor_node_changes WHERE session_id=$1
             AND seq > COALESCE((SELECT max(seq) FROM tutor_study_entries WHERE session_id=$1 AND author='tutor' AND NOT interrupted), 0) ORDER BY seq DESC LIMIT 1`,
          [turn.session_id])).rows.map((row) => ({ daNodo: row.previous_node_id, da: row.changed_by }))[0] ?? null : null,
        reviewReport: turn.kind === 'study' ? await readReviewReport(pool, { projectId: turn.project_id, sessionId: turn.session_id }) : null,
        rephrase, rephraseDays, rephraseCounts, artifactOutcomes, review, reviewPrerequisites: reviewScope?.prerequisites, conversation: conversationContext,
      });
    // Reads kept by an earlier attempt are made again against the current rules: an archiving in between takes the text out of them.
    const confirmedReads = await withoutInactiveSources(pool, turn.project_id, turn.confirmed_reads);
    for (const read of confirmedReads) {
      if (read.result && typeof read.result === 'object' && 'recentEvidence' in read.result) {
        read.result = read.conceptId === turn.node_id ? currentNode : await readNode(read.conceptId);
      }
    }
    let internalReads = confirmedReads.length;
    // What a history read returns is the learner's own words from another project: it lives only in the agent loop that asked for it, never in `confirmed_reads`,
    // which a retry or a later attempt reuses. A reused result would outlive an erasure, an exclusion or an archiving; a repeated call meets the current rules.
    const recordRead = async (source: string, read: () => Promise<unknown>, reusable = true): Promise<unknown> => {
      const recorded = await pool.query(
        `UPDATE tutor_turns t SET read_sources = t.read_sources || jsonb_build_array($2::text)
         FROM projects p, learning_sessions s WHERE t.id=$1 AND t.status='running'
           AND p.id=t.project_id AND p.activation_version=t.activation_version AND s.id=t.session_id AND s.status='active'`,
        [turnId, source],
      );
      if (!recorded.rowCount) throw new Error('Tutor turn was superseded.');
      internalReads++;
      await pool.query("SELECT pg_notify('mentat_project_events', $1)", [turn.project_id]);
      const result = await read();
      if (!reusable) return result;
      const kept = { conceptId: source, result };
      confirmedReads.push(kept);
      // Appended in the database, never rewritten from the local copy: an erasure that ran meanwhile must not be undone by it.
      await pool.query("UPDATE tutor_turns SET confirmed_reads = confirmed_reads || $2::jsonb WHERE id=$1 AND status='running'", [turnId, JSON.stringify([kept])]);
      return result;
    };
    const readNodeForTurn = (conceptId: string) => recordRead(conceptId, () => readNode(conceptId));
    const hasSources = hasRepository || attachments.length > 0;
    const notebook = turn.kind !== 'preparation' && await hasNotebook(pool, turn.project_id);
    const provider = webSearchOrigin();
    const version = project.rows[0]?.web_version;
    const terms = project.rows[0]?.web_terms;
    const web = provider && version && terms && project.rows[0]?.web_provider === provider && turn.kind !== 'preparation' && roadmap
      ? { provider, version, terms, targets: roadmap.targets.filter((t) => t.conceptId === turn.node_id) } : null;
    const latest = taken.at(-1);
    // A request delivered with the outcome is a new intent. The original request never starts a second exercise on its own.
    const comment = turn.exercise_id && latest?.text !== EXERCISE_REQUEST_MESSAGE && await wasExerciseRequested(pool, turn.exercise_id);
    // An answer to «Spiegami di nuovo questo» only explains; a review turn neither administers nor closes the review; a turn in preparation only explains.
    const mode = turn.kind === 'preparation' ? 'preparation' : explainAgain ? 'explain_again' : turn.kind === 'review' ? 'review' : comment ? 'exercise_comment' : 'study';
    const artifactScope = { accountId: turn.account_id, projectId: turn.project_id, sessionId: turn.session_id, conceptId: turn.node_id, labsEnabled, excludePredictions: mode === 'exercise_comment' };
    const library = mayReadLibrary(turn) && !explainAgain ? await turnLibrary(pool, artifactScope) : null;
    const context = () => ({ ...turnContext, ...(web?.targets.length ? { paroleWeb: web.terms } : {}),
      ...(library?.inUse ? { libreria: library.prompt } : {}), ...(confirmedReads.length ? { confirmedReads } : {}) });
    // The history tools are the Tutor's alone: no generator registry carries them. A study chat's Tutor may also open another node (ONECHAT).
    const movable = turn.kind === 'study' && !explainAgain && !activity;
    const plugins = movable && !turn.exercise_id && !rephrase ? tutorPluginTools() : null;
    const registry = createTutorToolRegistry().with([
      ...hasSources ? REPOSITORY_TUTOR_TOOLS : [], ...HISTORY_TUTOR_TOOLS, ...notebook ? [NOTEBOOK_TUTOR_TOOL] : [],
      ...web?.targets.length ? [WEB_SEARCH_TUTOR_TOOL] : [], ...movable ? [OPEN_NODE_TUTOR_TOOL] : [],
      ...plugins?.definitions ?? [],
    ]);
    const historyCaller = { accountId: turn.account_id, projectId: turn.project_id, sessionId: turn.session_id, limits: readLimits().history };
    let sentWebQuery = false;
    const historyTools = {
      ...Object.fromEntries(Object.entries(plugins?.handlers ?? {}).map(([name, handler]) =>
        [name, async (args: unknown) => {
          await requireActiveTurn(pool, turnId);
          // Uses a read slot, but no source, content or reusable read is recorded.
          internalReads++;
          return handler(args);
        }])),
      ...web ? { web_search: (input: unknown) => recordRead('web:risorse didattiche', async () => {
        if (sentWebQuery) return { error: 'search_limit' };
        const args = input as WebSearchArgs;
        const target = web.targets.find((item) => item.id === args.knowledgeTarget);
        webRead = await searchForTurn(pool, { projectId: turn.project_id, turnId, provider: web.provider, version: web.version,
          target, state: targetStates.find((item) => item.targetId === args.knowledgeTarget), signal: cancellation.signal, now: runtime.clock.now() }, args);
        if (webRead.webSearchIssue === 'refused') return { error: 'refused', hint: 'Usa solo paroleWeb e un obiettivo del nodo attivo.' };
        sentWebQuery = true;
        const result = webRead.webResources?.map(tutorWebResource) ?? { error: webRead.webSearchIssue };
        // A provider retry restarts the agent. Replay only this turn's selection, in memory, without a second external request.
        confirmedReads.push({ conceptId: 'web:risorse didattiche', result });
        return result;
      }, false) } : {},
      list_artifacts: (args: unknown) => {
        const { conceptId } = args as { conceptId: string };
        return recordRead(`artefatti:${conceptId}`, async () => {
          if (!roadmap?.concepts.some(({ id }) => id === conceptId)) return [];
          const local = await listReusableTutorArtifacts(pool, { ...artifactScope, conceptId });
          if (conceptId !== turn.node_id || !library?.inUse) return local;
          return [...library.read(), ...local];
        }, false);
      },
      list_sessions: async (args: unknown) => recordRead(await describeHistoryRead(pool, historyCaller, 'list_sessions', args as ListSessionsArgs), () => listSessions(pool, historyCaller, args as ListSessionsArgs), false),
      search_history: async (args: unknown) => recordRead(await describeHistoryRead(pool, historyCaller, 'search_history', args as SearchHistoryArgs), () => searchHistory(pool, historyCaller, args as SearchHistoryArgs), false),
      read_history: async (args: unknown) => recordRead(await describeHistoryRead(pool, historyCaller, 'read_history', args as ReadHistoryArgs), () => readHistory(pool, historyCaller, args as ReadHistoryArgs), false),
      // The pretest has no session and spans the roadmap: each question says its node, and archived sources stay placeholders as in read_node.
      read_pretest: () => recordRead(PRETEST_READ_SOURCE, async () => {
        const { questions } = await readPretest(pool, historyCaller);
        return tutorPretestRead({ questions, roadmap, inactive: await inactiveSourcePlaceholders(pool, turn.project_id, questions.map((question) => question.item)) });
      }, false),
    };
    const notebookTools: Readonly<Record<string, (args: unknown) => Promise<unknown>>> = notebook ? {
      search_notebook: (args: unknown) => recordRead(NOTEBOOK_READ_SOURCE, async () => {
        const hits = await searchNotebook(pool, { accountId: turn.account_id, projectId: turn.project_id, turnId, query: (args as SearchNotebookArgs).query });
        notebookReads.push(...hits);
        return hits.map(tutorNotebookHit);
      }, false),
    } : {};
    const internalTools = hasSources ? {
      ...historyTools, ...notebookTools,
      list_files: (args: unknown) => recordRead(REPOSITORY_READ_SOURCES.list((args as ListFilesArgs).path), () => repository.listFiles(args as ListFilesArgs)),
      read_file: (args: unknown) => recordRead(REPOSITORY_READ_SOURCES.file((args as ReadFileArgs).path), () => repository.readFile(args as ReadFileArgs)),
      search_code: (args: unknown) => recordRead(REPOSITORY_READ_SOURCES.search((args as SearchCodeArgs).query), () => repository.searchCode(args as SearchCodeArgs)),
    } : { ...historyTools, ...notebookTools };
    const idleSection = movable && await chatSectionIdle(pool, turn.session_id);
    const activeLearned = learning?.projections.concepts.find((concept) => concept.conceptId === turn.node_id)?.progress === 'learned';
    const openNode = movable ? async ({ conceptId, learnerRequest }: OpenNodeArgs) => openNodeRefusal({
      conceptId, activeNodeId: turn.node_id, roadmap, idleSection, activeLearned, latest, quote: learnerRequest?.quote,
      locked: learning?.projections.availability.find((node) => node.conceptId === conceptId)?.availability === 'locked' && !learning.concessions.accessGranted.some((grant) => grant.conceptId === conceptId),
    }) : undefined;
    const validateAction = async (args: Exclude<TutorAgentAction, { action: 'next' | 'open_node' }>['args']) => {
      // The words of the preparation mode are the Tutor's only: no diagram or chart is drawn before the roadmap is approved.
      if (turn.kind === 'preparation' && args.presentation.artifacts?.length) return PREPARATION_ARTIFACT_REFUSAL;
      if (!labsEnabled && 'artifact' in args && 'type' in args.artifact && args.artifact.type === 'coding') {
        return 'L’ambiente di codice non è configurato. Proponi un esercizio in chat.';
      }
      if (!labsEnabled && 'artifact' in args && 'type' in args.artifact && (args.artifact.type === 'interactive' || args.artifact.type === 'animation')) {
        return 'Le simulazioni non sono configurate. Usa un blocco del catalogo o spiega a parole.';
      }
      if ('artifact' in args && 'artifactId' in args.artifact) {
        const scope = { ...artifactScope, conceptId: args.conceptId, targetIds: args.targetIds ?? [] };
        if (!await canReuseTutorArtifact(pool, scope, args.artifact)
          && (!library?.inUse || args.conceptId !== turn.node_id || !await canReuseLibraryArtifact(pool, { ...scope, grantIds: library.grants }, args.artifact))) return ARTIFACT_NOT_REUSABLE;
      }
      const resolved = await repository.resolveReferences(args);
      if (resolved.error) return resolved.error;
      if (rephrase) {
        const refusal = rephraseRefusal(rephrase.choice, args.presentation, resolved.citations);
        if (refusal) return refusal;
      }
      // TUTOR12: the message that answers a failed evaluation only says the learner may retry it: it covers nothing.
      if (returnFact?.tipo === 'valutazione_non_riuscita' && 'targetIds' in args && args.targetIds?.length) return FAILED_EVALUATION_COVERAGE_REFUSAL;
      // TUTOR12: a verdict is on the open question of this chat, once the learner replied to it.
      if ('previousAnswer' in args && args.previousAnswer && !questions.open?.answered) return PREVIOUS_ANSWER_REFUSAL;
      // TAUGHT: the targets an explanation, question or block declares it covers are targets of the node it names. TUTORCTX: on another
      // node, in the first turn of a resumption, only its targets due for review (D14): the recall covers nothing else.
      if ('targetIds' in args && args.targetIds) {
        const recall = args.conceptId === turn.node_id ? undefined : toRecall.find((node) => node.id === args.conceptId);
        const nodeTargets = recall ? recall.obiettivi.map((target) => target.id) : roadmap?.targets.filter((target) => target.conceptId === args.conceptId).map((target) => target.id) ?? [];
        const unknown = args.targetIds.find((id) => !nodeTargets.includes(id));
        if (unknown !== undefined) return unknownTargetRefusal(unknown, nodeTargets);
      }
      if ('knowledgeTarget' in args) {
        const targets = roadmap?.targets.filter((target) => target.conceptId === turn.node_id) ?? [];
        if (!targets.some((target) => target.id === args.knowledgeTarget)) return unknownTargetRefusal(args.knowledgeTarget, targets.map((target) => target.id));
        const { learnerCause } = await causeOfTurn(pool, turn.project_id, turnId);
        const availability = await probeExerciseAdministration(pool, { accountId: turn.account_id, projectId: turn.project_id, targetId: args.knowledgeTarget, conceptId: turn.node_id, sessionId: turn.session_id, tutorTurnId: turnId, now: await learnerNow(runtime, turn.account_id),
          ...(learnerCause ? {} : { unattended: true as const }),
          ...('learnerRequest' in args && args.learnerRequest ? { learnerRequest: args.learnerRequest } : {}), ...(args.alreadyKnown ? { alreadyKnown: args.alreadyKnown } : {}) });
        if (!availability.available) return EXERCISE_REFUSALS[availability.reason] ?? EXERCISE_REFUSALS.verification_unavailable!;
      }
      return undefined;
    };
    const guidance = mode === 'study' && !rephrase && !turn.exercise_id && latest?.text !== EXERCISE_REQUEST_MESSAGE
      ? await teachingGuidance(pool, { projectId: turn.project_id, sessionId: turn.session_id, conceptId: turn.node_id,
          hint: latest?.text === HINT_REQUEST_MESSAGE, now: learnerTime, activity: activity ?? undefined }) : null;
    if (activity && !guidance) throw new Error('The requested study activity is no longer available.');
    return {
      notebookSelections: taken.filter((message) => message.from_notebook).map((message) => message.id),
      mode, guidance, notebookReads, get webRead() { return webRead; },
      library,
      confirmCheck: (args: ExplainArgs): ConfirmedCheck | undefined => {
        if (!exercise || args.conceptId !== turn.node_id || rephrase || explainAgain) return undefined;
        const fallback = checkForReturn(exercise, { trigger: returnKind, hasQuestion: !!args.question || !!questions.open }, args.errorCheck);
        if (!fallback || fallback === 'digits' || fallback === 'roles' || exercise.phase !== 'evaluated' || !currentNode || typeof currentNode === 'string') return fallback;
        const comparison = currentNode.recentErrors.find(({ evidenceId }) => evidenceId === exercise.evidence.evidenceId);
        if (!comparison || comparison.kind === 'observed' || !matchesStep(comparison, exercise, args.errorCheck, fallback)) return fallback;
        const { revision } = currentNode.targets.find((target) => target.id === comparison.targetId)!;
        return { fallback, comparison, revision };
      },
      agent: {
        guidedExercise: !rephrase && !explainAgain && (returnFact?.guida || returnFact?.fuoriCriterio) ? { outsideCount: returnFact.fuoriCriterio ?? 0 } : undefined,
        registry, internalTools, validateAction, openNode, otherConceptIds, mode: activity ? { activity } : mode,
        rephrase: rephrase !== null, readNode: readNodeForTurn, hasRepository, labsEnabled,
        hasWebRead: web ? () => Boolean(webRead.webResources || webRead.webSearchIssue) : undefined,
        studyInstruction: guidance?.instruction,
        get previousInternalReads() { return internalReads; },
        get context() { return context(); },
      },
    } as const;
  }
  return { mode: turn.example_entry_id ? 'example' : 'teach_back', guidance: null, notebookReads, notebookSelections: null, webRead, library: null, confirmCheck: null, agent: { teachBack, previousInternalReads: 0 } } as const;
}

async function readTutorRequest(pool: Pool, turnId: string, turn: TutorTurn): Promise<
  { local: DeliveredAction } | { teachBack: IsolatedTutorTurn | undefined; socratic?: SocraticHelp }
> {
  if (turn.example_entry_id) {
    const { rows } = await pool.query<{ choice: 'example' | 'contrast' | 'challenge' | 'simplify'; request: string; text: string; question: string | null; options: string[] | null }>(
      `SELECT e.rephrase_choice AS choice, e.text AS request, original.text, original.question, original.options FROM tutor_entries e
       JOIN tutor_entries original ON original.id=e.rephrase_of AND original.session_id=e.session_id
       WHERE e.id=$1 AND e.session_id=$2 AND e.rephrase_choice IN ('example', 'contrast', 'challenge', 'simplify')`, [turn.example_entry_id, turn.session_id]);
    if (!rows[0]) throw new Error('The rephrase request is no longer available.');
    const { choice, ...material } = rows[0];
    const { request, text, question, options } = await withoutInactiveSources(pool, turn.project_id, material);
    if (choice === 'simplify') {
      const message = tutorPlainText(text);
      const prompt = question && tutorPlainText(question);
      const source = prompt && !message.includes(prompt) ? `${message}\n${prompt}` : message;
      return { teachBack: simplifyTurn({ conceptId: turn.node_id, request, source }) };
    }
    const passages = question && question !== text ? [text, question] : [text];
    if (options) passages.push(...options);
    const source = passages.join('\n');
    const context = { conceptId: turn.node_id, request, source };
    if (choice !== 'challenge') return { teachBack: (choice === 'contrast' ? contrastTurn : workedExampleTurn)(context) };
    // Compare across chats in this project. Previous cases never enter the model's context.
    const previous = await pool.query<{ situation: string; decision: string }>(
      `SELECT worked_example->>'situation' AS situation, worked_example->>'decision' AS decision FROM tutor_entries
       WHERE project_id=$1 AND example_phase IN ('challenge', 'resolved')`, [turn.project_id]);
    return { teachBack: challengeTurn(context, previous.rows) };
  }
  if (!turn.teach_back_entry_id) {
    const messages = await pool.query<{ text: string; reply_to_entry_id: string | null; explain_again: unknown; from_notebook: boolean }>(
      `SELECT text, reply_to_entry_id, explain_again, from_notebook FROM tutor_entries
       WHERE turn_id=$1 AND author='learner' AND delivery_status='delivered' AND teach_back IS NULL ORDER BY seq DESC LIMIT 1`, [turnId]);
    const latestMessage = messages.rows[0];
    if (latestMessage && turn.kind !== 'preparation' && !latestMessage.from_notebook && latestMessage.reply_to_entry_id === null && latestMessage.explain_again === null && isExplicitSessionChangeRequest(latestMessage.text, turn.kind)) {
      return { local: { action: 'next', args: { reason: 'learner_request' } } };
    }
    return { teachBack: undefined };
  }
  const { rows } = await pool.query<{ text: string; title: string; teach_back: IsolatedTutorChoice; critic_move: 'choice' | CriticFocus | null; decision: string | null }>(
    `SELECT e.text, e.teach_back, e.critic_move, choice.text AS decision, COALESCE(concept->>'title', $3) AS title
     FROM tutor_entries e
     LEFT JOIN tutor_entries choice ON choice.id=e.critic_choice_id AND choice.session_id=e.session_id AND choice.author='learner' AND choice.critic_move='choice'
     LEFT JOIN project_roadmaps r ON r.project_id=e.project_id AND r.status='approved'
     LEFT JOIN LATERAL jsonb_array_elements(r.proposal->'concepts') concept ON concept->>'id'=$3
     WHERE e.id=$1 AND e.session_id=$2 AND e.author='learner'`,
    [turn.teach_back_entry_id, turn.session_id, turn.node_id]);
  const entry = rows[0];
  if (!entry) throw new Error('Teach Back is no longer available.');
  if (entry.teach_back.strategy === 'socratic') {
    const source = entry.teach_back.point;
    const focus = await pool.query<{ id: string; title: string; point: string; options: string[] | null; question_seq: number | null; attributed: boolean }>(
      `WITH concepts AS (
         SELECT c->>'id' AS id, c->>'title' AS title FROM project_roadmaps r, jsonb_array_elements(r.proposal->'concepts') c
         WHERE r.project_id=$1 AND r.status='approved'
       ), named AS (SELECT min(id) AS id FROM concepts WHERE $6='topic' AND lower(title)=lower($4) HAVING count(*)=1)
       SELECT c.id, c.title, COALESCE(q.question, q.text, $4) AS point, q.options, q.seq AS question_seq,
              q.id IS NOT NULL OR $6='node' OR EXISTS (SELECT 1 FROM named) AS attributed
       FROM concepts c LEFT JOIN tutor_entries q ON q.id=$3 AND q.session_id=$2 AND q.author='tutor' AND NOT q.interrupted
       WHERE ($3::uuid IS NULL OR q.id IS NOT NULL)
         AND c.id=COALESCE(q.question_node_id, q.node_id, (SELECT id FROM named), $5)`,
      [turn.project_id, turn.session_id, typeof source === 'object' ? source.questionEntryId : null, entry.text, turn.node_id,
        typeof source === 'object' ? 'question' : source]);
    const point = focus.rows[0];
    if (!point) throw new Error('The guided question is no longer available.');
    return {
      teachBack: teachBackTurn({ strategy: 'socratic', conceptId: point.id, title: point.title, text: point.point, options: point.options }),
      socratic: { conceptId: point.attributed ? point.id : null, ...(point.question_seq === null ? {} : { questionSeq: point.question_seq }) },
    };
  }
  if (entry.teach_back.strategy === 'critico' && !entry.critic_move) {
    return { local: { action: 'explain', args: {
      conceptId: turn.node_id, intent: 'critico', criticMove: 'invito',
      presentation: { message: 'Per riprendere il confronto, indica solo la scelta. Non ho inviato di nuovo la tua spiegazione.' },
    } } };
  }
  let defense: { choice: string; focus: CriticFocus } | undefined;
  if (entry.critic_move && entry.critic_move !== 'choice') {
    if (!entry.decision) throw new Error('The original choice is no longer available.');
    defense = { choice: entry.decision, focus: entry.critic_move };
  }
  return { teachBack: teachBackTurn({ conceptId: turn.node_id, title: entry.title, text: entry.text, ...entry.teach_back, defense }) };
}

async function executeTutorTurn(runtime: WebRuntime, turnId: string): Promise<void> {
  const pool = runtime.database.pool;
  const claim = await pool.query<TutorTurn>(
    `UPDATE tutor_turns t SET status = 'running' FROM learning_sessions s
     WHERE t.id = $1 AND t.status = 'accepted' AND s.id = t.session_id
     RETURNING t.project_id, t.session_id, t.account_id, t.activation_version, COALESCE(t.node_id, s.node_id, $2) AS node_id, s.kind, t.exercise_id, t.trigger_key, t.activity_technique, t.teach_back_entry_id, t.example_entry_id, t.confirmed_reads`, [turnId, PREPARATION_CONCEPT_ID],
  );
  const turn = claim.rows[0];
  if (!turn) return;
  let attemptId: string | undefined;
  const turnStart = performance.now();
  let turnFirstTokenMs: number | null = null;
  let modelConfigId: string | null = null;
  let outcome: 'completed' | 'superseded' | 'held' | 'failed' = 'failed';
  const technical = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, knownCost: false, errors: 0, discards: 0 };
  let partialSaveTimer: NodeJS.Timeout | undefined;
  let configurationPending = true;
  let libraryChanged = false;
  const cancellation = new AbortController();
  let checkingCancellation = false;
  const checkCancellation = async () => {
    if (checkingCancellation || cancellation.signal.aborted) return;
    checkingCancellation = true;
    try {
      const current = await pool.query("SELECT 1 FROM tutor_turns WHERE id=$1 AND status='running'", [turnId]);
      if (!current.rowCount) cancellation.abort();
    } catch (error) { cancellation.abort(error); }
    finally { checkingCancellation = false; }
  };
  const cancellationTimer = setInterval(() => void checkCancellation(), 100);
  let disclosureLock: PoolClient | undefined;
  const releaseDisclosure = async () => {
    const held = disclosureLock;
    disclosureLock = undefined;
    if (!held) return;
    await held.query('ROLLBACK').catch(() => undefined);
    held.release();
  };
  try {
    const request = await readTutorRequest(pool, turnId, turn);
    if ('local' in request) {
      outcome = await completeTutorTurn(runtime, turnId, turn, { ...request.local, libraryGrants: [] });
      return;
    }
    // The current configuration of the Tutor, with a shared lock that keeps it and its endpoint unchanged until the model has answered:
    // an administrator cannot redirect or replace the Tutor meanwhile.
    const authorization = await pool.connect();
    disclosureLock = authorization;
    await authorization.query('BEGIN');
    const disclosure = await getCurrentProviderDisclosure(authorization, 'tutor', true);
    if (!disclosure) throw new Error('Tutor model is not configured.');
    if (disclosure.verificationStatus === 'unsuitable') throw new Error('Tutor model is not available.');
    const record = await getModelConfiguration(pool, 'tutor', disclosure.modelConfigId);
    modelConfigId = disclosure.modelConfigId;
    if (!record) throw new Error('Tutor configuration not found.');
    const configuration = { role: record.role, provider: record.provider, api: record.api, accessMode: record.accessMode, model: record.model, endpointCredentialId: record.endpointCredentialId, apiKeyCredentialId: record.apiKeyCredentialId, parameters: record.parameters };
    if (!Value.Check(ModelConfigurationRequestSchema, configuration)) throw new Error('Invalid tutor model configuration.');
    const modelConfiguration = configuration as ModelConfigurationRequest;
    const secrets = await readProviderSecrets(runtime.vault, modelConfiguration, turn.account_id, () => runtime.clock.now());
    const session = createPiModelSession({ configuration: modelConfiguration, endpoint: secrets.endpoint, apiKey: secrets.apiKey });
    configurationPending = false;
    const prepared = await prepareTutorInput(runtime, turnId, turn, cancellation, request.teachBack);
    const { guidance, notebookReads, agent, mode } = prepared;
    const context = request.socratic ? { socratic: request.socratic } : guidance ? { studySuggestion: guidance.suggestion } : {};
    // A recovered answer without this proof predates it: the library may have been shown.
    const proof = () => mayReadLibrary(turn) ? { libraryGrants: prepared.library?.grants ?? [] } : {};
    const illustratedSelections: NotebookHit[] = [];
    const notebookPictures = async () => {
      illustratedSelections.length = 0;
      const pictures = await notebookTurnImages(pool, {
        accountId: turn.account_id, projectId: turn.project_id, turnId, selectedEntries: prepared.notebookSelections ?? [],
        hits: notebookReads, visual: session.model.input.includes('image'),
      });
      const result = [];
      for (const { pixels, selected, selectedEntryId, ...picture } of pictures) {
        const raster = pixels && await notebookRaster(pixels, 'provider');
        const jpeg = raster && raster.bytes.length <= 1_500_000 ? raster.bytes.toString('base64') : undefined;
        if (selected !== null && (jpeg || selected.replaceAll('\uFFFC', '').trim())) {
          const { sourceId, version, title, start, end } = picture;
          illustratedSelections.push({ sourceId, version, title, start, end, text: selected, selectedEntryId: selectedEntryId! });
        }
        result.push(jpeg ? { ...picture, jpeg } : picture);
      }
      return result;
    };
    let attemptNumber = 0;
    let start = 0;
    let firstTokenMs: number | null = null;
    const history: CycleAttempt[] = [];
    let waitedMs = 0;
    let rejections = 0;
    const limits = readLimits();
    let partialText = '';
    let persistedText = '';
    let partialSave = Promise.resolve();
    let partialSaveError: unknown;
    const savePartialText = () => {
      if (guidance?.suggestion.experimentId || prepared.library?.inUse) return; // Hold the entire reply until consent and library are checked under the project lock.
      partialSave = partialSave.then(async () => {
        const text = partialText;
        if (!attemptId || !text || text === persistedText) return;
        const updated = await pool.query(
          `UPDATE provider_attempts a SET partial_text=$2, partial_text_at=$3
           FROM tutor_turns t JOIN projects p ON p.id=t.project_id JOIN learning_sessions s ON s.id=t.session_id
           WHERE a.id=$1 AND a.tutor_turn_id=t.id AND t.status='running' AND s.status='active'
             AND p.activation_version=t.activation_version AND NOT a.partial_text_retracted`,
          [attemptId, text, runtime.clock.now()],
        );
        persistedText = text;
        if (updated.rowCount) await pool.query("SELECT pg_notify('mentat_project_events', $1)", [turn.project_id]);
      }).catch((error: unknown) => { partialSaveError = error; });
      return partialSave;
    };
    // I21: the prompt goes into the trace of the first invocation of each run of the agent; a QA simulation armed on a test account takes the
    // place of the provider call of the invocation that takes it, which then follows the path of the real outcome.
    let promptPending = true;
    let confirmedCheck: ConfirmedCheck | undefined;
    let simulated: ProviderSimulationOutcome | null = null;
    const invoke = () => runTutorAgent({ ...agent, ...(prepared.notebookSelections ? { notebookPictures } : {}), signal: cancellation.signal, session, conceptId: turn.node_id,
      rejectedResponses: history.filter((item) => item.class === 'received' && item.validation === 'refused').length,
      correctionLimit: limits.tutorCorrections, silenceTimeoutMs: limits.modelSilenceMs, now: () => runtime.clock.now(),
      // A simulated timeout starts a question on the turn's concept, then falls silent: the interrupted reply of a real silence ceiling.
      fetch: async (...args: Parameters<typeof fetch>) => {
        // The agent can hold serialized messages across tools and corrections. Check at the transport boundary.
        if (prepared.library?.inUse && !await prepared.library.current()) {
          libraryChanged = true;
          throw new Error('Artifact library access changed.');
        }
        return (simulated ? simulatedProviderFetch(simulated, { name: 'ask', partialArguments: `{"conceptId":${JSON.stringify(turn.node_id)},"presentation":{"message":"Risposta interrotta (timeout simulato dalla vista tester)` }) : fetch)(...args);
      }, onInvocationStart: async () => {
      await requireActiveTurn(pool, turnId);
      if ((turn.teach_back_entry_id || turn.example_entry_id) && await blocksStudyHelp(pool, turn.project_id, turn.session_id)) {
        throw new Error('Tutor turn was superseded.');
      }
      const currentDisclosure = await getCurrentProviderDisclosure(authorization, 'tutor');
      if (!currentDisclosure || currentDisclosure.modelConfigId !== record.modelConfigId) throw new Error('Tutor configuration changed.');
      attemptId = randomUUID();
      attemptNumber++;
      start = performance.now();
      firstTokenMs = null;
      await pool.query("INSERT INTO provider_attempts (id, tutor_turn_id, work_id, cycle_id, model_config_id, role, attempt_number, status, started_at, cost_provenance) VALUES ($1,$2,$2,$2,$3,'tutor',$4,'sending',$5,'unknown')", [attemptId, turnId, record.modelConfigId, attemptNumber, runtime.clock.now()]);
      simulated = await takeProviderSimulation(pool, { projectId: turn.project_id, role: 'tutor', providerAttemptId: attemptId, now: runtime.clock.now() });
      partialText = '';
      persistedText = '';
      if (!agent.teachBack) partialSaveTimer = setInterval(() => void savePartialText(), limits.tutorPartialSaveMs);
    }, onFirstToken: async () => { firstTokenMs = Math.round(performance.now() - start); turnFirstTokenMs ??= Math.round(performance.now() - turnStart); }, onProvisional: async (text) => {
      partialText = text;
    }, onMessage: async (message, observed, reportedUsd, accepted, status, retryAfterMs, rejectionReason, transportErrorCode, refusal, pluginStatus) => {
      clearInterval(partialSaveTimer);
      await savePartialText();
      if (partialSaveError) throw partialSaveError;
      const failed = message.stopReason === 'error' || message.stopReason === 'aborted';
      const classification = classifyProviderAttempt(!failed ? { kind: 'output_received' }
        : message.stopReason === 'aborted' ? { kind: 'stopped_by_mentat', reason: cancellation.signal.aborted ? 'cancelled' : 'silence' }
          : observationForError(new PiAiInvocationError('provider_error', message.errorMessage ?? '', status, retryAfterMs, transportErrorCode)));
      const validation = failed || rejectionReason === 'plugin_unavailable' ? undefined : accepted ? 'accepted' as const : 'refused' as const;
      history.push({ class: classification.class, ...(classification.cause ? { cause: classification.cause } : {}), ...(classification.unavailability ? { unavailability: classification.unavailability } : {}), ...(validation ? { validation } : {}) });
      const tokenUsage = observed?.input !== undefined && observed.output !== undefined ? { ...observed, input: observed.input, output: observed.output } : undefined;
      const cost = costOfInvocation({ attemptClass: classification.class, accessMode: modelConfiguration.accessMode, ...(tokenUsage ? { usage: tokenUsage } : {}), ...(session.catalogPrice ? { catalogPrice: session.catalogPrice } : {}), ...(reportedUsd === undefined ? {} : { providerReportedUsd: reportedUsd }) });
      // The checked canonical action, not the plugin call or the arguments used to render it. What an explanation proposes to check quotes the
      // learner's answer: only what Mentat confirmed of it is kept.
      let output: DeliveredAction | null = null;
      if (!failed && accepted && accepted !== 'read') {
        confirmedCheck = accepted.action === 'explain' ? prepared.confirmCheck?.(accepted.args) : undefined;
        output = { ...withoutErrorCheck(accepted), ...prepared.webRead, ...context, ...(confirmedCheck ? { check: confirmedCheck } : {}), ...proof() };
      }
      // A stop by Mentat keeps why as a code the technical retention never clears (I12): the silence ceiling or a cancellation.
      const stopReason = message.stopReason !== 'aborted' ? null : cancellation.signal.aborted ? 'cancelled' : 'silence';
      const trace = tutorTraceSteps({
        message, pluginStatus, known: [secrets.apiKey, secrets.endpoint], ...(refusal ? { refusal } : {}),
        ...(agent.teachBack ? { teachBackConceptId: agent.teachBack.context.conceptId } : {}),
        ...(promptPending ? { prompt: describeTutorPrompt({ modelConfigId: record.modelConfigId, mode, internalReads: agent.previousInternalReads,
          context: agent.teachBack?.context ?? agent.context }) } : {}),
      });
      promptPending = false;
      const attemptUpdate = "UPDATE provider_attempts SET status=$2, attempt_class=$2, cause=$3, validation=$4, completed_at=$5, duration_ms=$6, token_usage=$7::jsonb, cost_usd=$8, cost_provenance=$9, provider_reported_usd=$10, request_capabilities=$11::jsonb, partial_text_retracted=$12, unavailability=$13, provider_status=$14, retry_after_ms=$15, rejection_reason=$16, first_token_ms=$17, stop_reason=$18, trace=$19::jsonb, raw_output=$20::jsonb WHERE id=$1 AND status='sending'";
      // raw_output stays the last value: a reply quoting a learner request replaces it below.
      const attemptValues = [attemptId, classification.class, classification.cause ?? null, validation ?? null, runtime.clock.now(), Math.round(performance.now() - start), JSON.stringify(observed ?? null), cost.usd, cost.provenance, reportedUsd ?? null, JSON.stringify(session.capabilities), !accepted && !failed, classification.unavailability ?? null, status ?? null, retryAfterMs ?? null, rejectionReason ?? null, firstTokenMs, stopReason, JSON.stringify(trace), output === null ? null : JSON.stringify(output)];
      const withQuote = output && ('learnerRequest' in output.args || 'alreadyKnown' in output.args);
      const reads = illustratedSelections.length ? illustratedSelections.concat(notebookReads) : notebookReads;
      if (output && (withQuote || reads.length)) {
        // The reply keeps the quote of the request only if it is still written: checked and saved under the lock of erase and of the turn's validity.
        const saving = await pool.connect();
        try {
          await saving.query('BEGIN');
          await saving.query('SELECT 1 FROM projects WHERE id=$1 FOR UPDATE', [turn.project_id]);
          if (withQuote) attemptValues[attemptValues.length - 1] = JSON.stringify(await storableTutorOutput(saving, turn.project_id, turnId, output as { action: string; args: Record<string, unknown> }));
          if ((await saving.query(attemptUpdate, attemptValues)).rowCount && reads.length && output.action !== 'next') {
            await saveNotebookReads(saving, turn.project_id, turnId, reads);
          }
          await saving.query('COMMIT');
        } catch (failure) { await saving.query('ROLLBACK').catch(() => undefined); throw failure; } finally { saving.release(); }
      } else await pool.query(attemptUpdate, attemptValues);
      technical.input += observed?.input ?? 0;
      technical.output += observed?.output ?? 0;
      technical.cacheRead += observed?.cacheRead ?? 0;
      technical.cacheWrite += observed?.cacheWrite ?? 0;
      if (cost.usd !== null) { technical.usd += cost.usd; technical.knownCost = true; }
      // A simulated fault is counted among the simulations (I21), never as a fault of the provider.
      if (failed) technical.errors += simulated ? 0 : 1;
      else if (!accepted) technical.discards++;
      if (!accepted) await pool.query("SELECT pg_notify('mentat_project_events', $1)", [turn.project_id]);
      if (failed && attemptId) await recordTutorInterruption(pool, turnId, attemptId, runtime.clock.now());
    } });
    let action: TutorAgentAction;
    for (;;) {
      try {
        promptPending = true;
        notebookReads.length = 0;
        if (history.length) await prepared.library?.restart();
        action = await invoke();
        break;
      } catch (error) {
        cancellation.signal.throwIfAborted();
        if (libraryChanged || !(error instanceof TutorProviderError)) throw error;
        const next = decideNextInvocation('tutor', history, limits.tutorCorrections);
        if (next.action !== 'send') throw error;
        if (next.reason === 'after_rejection') {
          const wait = waitAfterRejection({ mode: 'interactive', consecutiveRejections: ++rejections, waitedMs, ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }) });
          if (wait.action !== 'wait') throw error;
          waitedMs += wait.waitMs;
          await pool.query("UPDATE tutor_turns SET provider_wait_ms=$2 WHERE id=$1 AND status='running'", [turnId, wait.waitMs]);
          await pool.query("SELECT pg_notify('mentat_project_events', $1)", [turn.project_id]);
          await delay(wait.waitMs, undefined, { signal: cancellation.signal });
          await pool.query('UPDATE tutor_turns SET provider_wait_ms=NULL WHERE id=$1', [turnId]);
        }
      }
    }
    await releaseDisclosure();
    outcome = await completeTutorTurn(runtime, turnId, turn, { ...withoutErrorCheck(action), ...prepared.webRead, ...context, ...(confirmedCheck ? { check: confirmedCheck } : {}), ...proof() });
  } catch (error) {
    console.error('Tutor turn failed.');
    if (attemptId) await pool.query("UPDATE provider_attempts SET status='failed', attempt_class='failed', completed_at=$2 WHERE id=$1 AND status='sending'", [attemptId, runtime.clock.now()]);
    await failTutorTurn(runtime, turnId, turn, libraryChanged ? 'library_changed' : configurationPending ? configurationUnavailability(error) : null);
  } finally {
    await releaseDisclosure();
    clearInterval(partialSaveTimer);
    clearInterval(cancellationTimer);
    // Technical log: timings and identifiers only, never learner or Tutor text.
    console.info(JSON.stringify({ event: 'tutor_turn_finished', turnId, outcome, modelConfigId, firstTokenMs: turnFirstTokenMs, turnMs: Math.round(performance.now() - turnStart) }));
    const measurements: DiagnosticMeasurement[] = [
      { metric: 'tutor.duration', value: Math.round(performance.now() - turnStart) },
      { metric: 'tokens.input', value: technical.input }, { metric: 'tokens.output', value: technical.output },
      { metric: 'tokens.cache_read', value: technical.cacheRead }, { metric: 'tokens.cache_write', value: technical.cacheWrite },
      { metric: 'provider.errors', value: technical.errors }, { metric: 'provider.discards', value: technical.discards },
    ];
    if (turnFirstTokenMs !== null) measurements.push({ metric: 'tutor.first_token', value: turnFirstTokenMs });
    if (technical.knownCost) measurements.push({ metric: 'cost.usd', value: technical.usd });
    runtime.diagnostics.enqueue(turnId, measurements);
  }
}

/**
 * The terminal failure of a running turn. A return that waited for it starts now (TAUGHT: an outcome is commented before the next
 * exercise, whatever ended the turn before it); the learner's queued messages otherwise wait for a new message or «Riprova».
 */
async function failTutorTurn(runtime: WebRuntime, turnId: string, turn: TutorTurn, unavailability: string | null): Promise<void> {
  const client = await runtime.database.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM projects WHERE id=$1 FOR UPDATE', [turn.project_id]);
    await markTutorTurnFailed(client, runtime, turnId, turn, unavailability);
    await client.query('COMMIT');
  } catch (failure) { await client.query('ROLLBACK'); throw failure; } finally { client.release(); }
}

/** The terminal transition of a failed running turn, under the project's lock: the exercise return that waited for it starts. */
async function markTutorTurnFailed(client: PoolClient, runtime: WebRuntime, turnId: string, turn: TutorTurn, unavailability: string | null): Promise<void> {
  const failed = await client.query("UPDATE tutor_turns SET status='failed', completed_at=$2, failure_unavailability=$3 WHERE id=$1 AND status='running' RETURNING id", [turnId, runtime.clock.now(), unavailability]);
  if (!failed.rowCount) return;
  const nextTurnId = await startDeferredExerciseReturn(client, turn.session_id, runtime.clock.now());
  await appendProjectEvent(client, { projectId: turn.project_id, sessionId: turn.session_id, type: 'conversation_updated', now: runtime.clock.now(), refs: { projectId: turn.project_id, sessionId: turn.session_id, turnId, ...(nextTurnId ? { nextTurnId } : {}) }, data: await readConversation(client, turn.project_id, turn.session_id) });
}

async function nextStep(client: PoolClient, turn: TutorTurn, reason: NextStep['reason'], now: Date, reviewAvailable: boolean): Promise<NextStep> {
  if (reviewAvailable) return { reason, proposal: { kind: 'review' } };
  const learning = await calculateProjectLearning(client, turn.project_id, now);
  const progress = new Map(learning?.projections.concepts.map((concept) => [concept.conceptId, concept.progress]));
  const nodes = recommendedNextNodes(turn.node_id, learning?.projections.availability.map((node) => ({ ...node, progress: progress.get(node.conceptId) })) ?? []);
  if (reason === 'learner_request') return { reason, proposal: { kind: 'choose_node', nodes } };
  return { reason, proposal: nodes.length > 0 ? { kind: 'recommended_nodes', nodes } : { kind: 'optional_recap' } };
}

/**
 * Why a Tutor turn runs. `learnerCause`: it answers a learner's message delivered to it (the message that started it, or one drained into
 * it before it started); a message still queued behind it is not one it answers. A turn started by an outcome, a failure, the opening of
 * the conversation or «Riprova» with no message answers none: an exercise it asks for has no learner cause (`unattended`). `causedBy`:
 * the command published as the cause of what the turn does, that learner's message, else the command that started the turn, if any.
 */
async function causeOfTurn(db: Pool | PoolClient, projectId: string, turnId: string): Promise<{ causedBy: string | null; learnerCause: boolean }> {
  const source = await db.query<{ learner: string | null; started: string | null }>(
    `SELECT (SELECT c.command_id FROM commands c WHERE c.project_id=$1 AND c.receipt->'refs'->>'entryId' IN
              (SELECT e.id::text FROM tutor_entries e WHERE e.turn_id=$2::uuid AND e.author='learner' AND e.delivery_status='delivered') ORDER BY c.seq LIMIT 1) AS learner,
            (SELECT c.command_id FROM commands c WHERE c.project_id=$1 AND c.receipt->>'workId'=$2::text ORDER BY c.seq LIMIT 1) AS started`, [projectId, turnId]);
  const { learner, started } = source.rows[0]!;
  return { causedBy: learner ?? started, learnerCause: learner !== null };
}

/** Only the standalone exercise button needs an announcement. A reply to a message or to an outcome also carries feedback. */
async function exerciseAnnouncement(client: PoolClient, turn: TutorTurn, turnId: string, targetId: string): Promise<string | null> {
  if (turn.exercise_id) return null;
  const messages = await readTakenMessages(client, turn.session_id, turnId);
  if (!messages.length || messages.some((message) => message.text !== EXERCISE_REQUEST_MESSAGE)) return null;
  const result = await client.query<{ statement: string }>(
    `SELECT target->>'statement' AS statement FROM project_roadmaps r, jsonb_array_elements(r.proposal->'targets') target
     WHERE r.project_id=$1 AND r.status='approved' AND target->>'id'=$2 AND target->>'conceptId'=$3`, [turn.project_id, targetId, turn.node_id]);
  if (!result.rows[0]) throw new Error('The approved exercise target is no longer available.');
  return `Obiettivo dell’esercizio: ${result.rows[0].statement}`;
}

/** Check the requested form against what the learner will see, including when a saved action is recovered. */
function rephraseRefusal(choice: RephraseChoice, presentation: Presentation, citations: readonly CodeCitation[]): string | undefined {
  if (choice === 'diagram' && !presentation.artifacts?.some((item) => item.type === 'diagram')) {
    return 'Inserisci un diagram in presentation.artifacts. Descriverlo a parole non basta.';
  }
  if (choice === 'code' && !citations.some((ref) => ref.snapshotId && ref.kind === 'file' && ref.content?.trim())) {
    return 'Cita in presentation.codeRefs le righe pertinenti di un file della copia del progetto. Una cartella o un allegato non bastano.';
  }
}

async function completeTutorTurn(runtime: WebRuntime, turnId: string, turn: TutorTurn, action: DeliveredAction): Promise<'completed' | 'superseded' | 'held'> {
  const pool = runtime.database.pool;
  // The learner plan can insert proposals referencing this project. Refresh it before holding any project lock.
  const maySuggestReview = action.action === 'next' && action.args.reason !== 'learner_request';
  // I23: the plan is the learner's: it takes the account's time (its test clock, if any).
  if (maySuggestReview) await ensureReviewPlan(pool, { accountId: turn.account_id, now: await learnerNow(runtime, turn.account_id), settings: reviewPlanSettings() });
    const client = await pool.connect();
    let preparationWorkId: string | null = null;
    try {
      await client.query('BEGIN');
      const grants = action.libraryGrants;
      const permitted = !mayReadLibrary(turn) || await lockTurnLibrary(client, {
        accountId: turn.account_id, projectId: turn.project_id, conceptId: turn.node_id, labsEnabled: Boolean(process.env.MENTAT_LAB_ORIGIN),
      }, grants);
      const focus = await client.query<{ activation_version: number }>('SELECT activation_version FROM projects WHERE id=$1 FOR UPDATE', [turn.project_id]);
      const open = await client.query("SELECT 1 FROM tutor_turns WHERE id=$1 AND status='running'", [turnId]);
      if (!open.rowCount) { await client.query('COMMIT'); return 'superseded'; }
      // F23: while a deletion of the account is pending the answer is held, not committed: the turn stays running with its saved output, a
      // cancellation releases it through this same commit and its checks, the completion of the deletion removes it with the account. The
      // account is taken after the project (`FOR SHARE`, as every commit), so a request either waits for this commit or is seen by the
      // next statement.
      await client.query('SELECT 1 FROM accounts WHERE id=$1 FOR SHARE', [turn.account_id]);
      const closing = await client.query('SELECT 1 FROM account_deletion_requests WHERE account_id=$1', [turn.account_id]);
      if (closing.rowCount) { await client.query('COMMIT'); return 'held'; }
      if (!permitted) {
        // Even plain text can quote a library summary. Do not retain it for recovery or publish any part of the action.
        await client.query('UPDATE provider_attempts SET raw_output=NULL, partial_text=NULL WHERE tutor_turn_id=$1', [turnId]);
        await markTutorTurnFailed(client, runtime, turnId, turn, 'library_changed');
        await client.query('COMMIT');
        return 'superseded';
      }
      if (action.studySuggestion?.experimentId) {
        // A new opt-in has a fresh experiment id. Unrelated preferences (such as
        // waiting practice) do not revoke or pause the comparison.
        const consent = await client.query(`SELECT 1 FROM study_preferences
          WHERE project_id=$1 AND experiment_id=$2 AND technique IS NULL`,
        [turn.project_id,action.studySuggestion.experimentId]);
        if (!consent.rowCount) {
          await markTutorTurnFailed(client, runtime, turnId, turn, null);
          await client.query('COMMIT');
          return 'superseded';
        }
      }
      const stillActive = await client.query("SELECT 1 FROM learning_sessions WHERE id=$1 AND status='active'", [turn.session_id]);
      if (focus.rows[0]?.activation_version !== turn.activation_version || !stillActive.rowCount) {
        await client.query("UPDATE tutor_turns SET status='failed', completed_at=$2 WHERE id=$1", [turnId, runtime.clock.now()]);
        await appendProjectEvent(client, { projectId: turn.project_id, sessionId: turn.session_id, type: 'conversation_updated', now: runtime.clock.now(), refs: { projectId: turn.project_id, sessionId: turn.session_id, turnId }, data: await readConversation(client, turn.project_id, turn.session_id) });
        await client.query('COMMIT');
        return 'superseded';
      }
      if ((turn.teach_back_entry_id || turn.example_entry_id) && await blocksStudyHelp(client, turn.project_id, turn.session_id)) {
        await markTutorTurnFailed(client, runtime, turnId, turn, null);
        await client.query('COMMIT');
        return 'superseded';
      }
      // Read after the project's lock, as every commit reads it. What the turn records (entries, events, its completion) is technical and
      // takes the instance's time; I23: what it decides of the learning (the review available, the next step, an exercise) the account's.
      const now = runtime.clock.now();
      const learnerTime = await accountNow(client, turn.account_id, now);
      const rephrase = turn.activity_technique || turn.teach_back_entry_id ? null
        : await readRephraseIntent(client, turn.session_id, turn.example_entry_id);
      if (rephrase && (action.action !== 'explain' || (!turn.example_entry_id && action.args.question))) throw new Error('Expected a rephrasing without a question.');
      let entryId: string | undefined;
      const pluginCalls = action.pluginCalls ? JSON.stringify(action.pluginCalls) : null;
      if (action.action === 'next') {
        const reviewAvailable = maySuggestReview && await hasPlannedReview(client, turn.account_id, learnerTime);
        const step = await nextStep(client, turn, action.args.reason, learnerTime, reviewAvailable);
        await appendProjectEvent(client, { projectId: turn.project_id, sessionId: turn.session_id, type: 'next_step_proposed', now,
          refs: { projectId: turn.project_id, sessionId: turn.session_id, turnId }, data: step });
      } else if (action.action === 'open_node') {
        // The learner may have changed their mind while the model was answering. Under the project lock, let the next
        // turn take the newer message here. Without an announcement there is no section change below.
        const queued = await client.query("SELECT 1 FROM tutor_entries WHERE session_id=$1 AND delivery_status='queued' LIMIT 1", [turn.session_id]);
        if (!queued.rowCount) {
          entryId = randomUUID();
          const seq = await client.query<{ seq: number }>('SELECT (COALESCE(max(seq),0)+1)::int AS seq FROM project_events WHERE project_id=$1', [turn.project_id]);
          await client.query(`INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text, action, citations, covered_target_ids, web_resources, web_search_issue, plugin_calls)
            VALUES ($1,$2,$3,$4,$5,'tutor',$6,'open_node','[]'::jsonb,'{}'::text[],$7::jsonb,$8,$9::jsonb)`,
          [entryId, turn.session_id, turn.project_id, turnId, seq.rows[0]!.seq, action.args.message, action.webResources ? JSON.stringify(action.webResources) : null, action.webSearchIssue ?? null, pluginCalls]);
        }
      } else {
        entryId = randomUUID();
        const seq = await client.query<{ seq: number }>('SELECT (COALESCE(max(seq),0)+1)::int AS seq FROM project_events WHERE project_id=$1', [turn.project_id]);
        const entrySeq = seq.rows[0]!.seq;
        let invitation: string | undefined;
        if (action.action === 'explain' && turn.exercise_id && exerciseReturnKind(turn.trigger_key) === 'outcome') {
          const state = await exerciseCommentState(client, turn.exercise_id, turn.session_id, turn.project_id);
          let withdrawn: { intent: string; message: string } | undefined;
          if (state === 'contested') {
            withdrawn = { intent: 'Prendere atto della contestazione', message: 'Hai contestato la valutazione. Lascio da parte questo risultato.' };
          } else if (state === 'open' && action.check) {
            const { check } = action;
            if (typeof check === 'string') invitation = CHECK_INVITATION[check];
            else {
              const confirmed = await readConfirmedComparison(client, turn.project_id, turn.account_id, check.revision, check.comparison);
              if (typeof confirmed === 'string') {
                withdrawn = { intent: 'Ritirare il confronto non più valido', message: 'La cronologia è cambiata. Lascio da parte il confronto tra le prove.' };
                if (confirmed === 'changed') invitation = CHECK_INVITATION[check.fallback];
              } else invitation = `${comparisonCue(confirmed, check.comparison.kind)} ${CHECK_INVITATION[check.fallback]}`;
            }
          }
          if (withdrawn) {
            const pending = await readTakenMessages(client, turn.session_id, turnId);
            if (pending.length) await client.query("UPDATE tutor_entries SET delivery_status='queued' WHERE id=ANY($1::uuid[])", [pending.map((m) => m.id)]);
            action = { action: 'explain', args: { conceptId: turn.node_id, intent: withdrawn.intent, presentation: { message: withdrawn.message } } };
          }
        }
        const options = action.action === 'ask' && action.args.response.kind === 'choice' ? action.args.response.options : null;
        const announcement = action.action === 'exercise' ? await exerciseAnnouncement(client, turn, turnId, action.args.knowledgeTarget) : null;
        const presentation: typeof action.args.presentation = announcement === null ? action.args.presentation : { message: announcement };
        // Step references are shown inside their step; the message cites only its own references.
        const resolved = await createRepositoryReader(client, turn.account_id, turn.project_id).resolveReferences(action.action === 'artifact' || announcement !== null ? presentation : action.args);
        if (resolved.error) throw new Error(resolved.error);
        if (rephrase) {
          const refusal = rephraseRefusal(rephrase.choice, presentation, resolved.citations);
          if (refusal) throw new Error(refusal);
        }
        const example = action.action === 'explain' ? action.args.example : undefined;
        // TAUGHT: the targets the entry covers, as the Tutor declared them (validated against its node before the action was accepted).
        const covered = 'targetIds' in action.args && action.args.targetIds ? [...new Set(action.args.targetIds)] : [];
        let feedbackQuestionId: string | null = null;
        // TUTOR12: the verdict goes on the question a message this turn takes answers, still not solved: the same reading that admitted
        // the action, under the project's lock. Gone meanwhile (an erasure), it is not written anywhere else.
        if ('previousAnswer' in action.args && action.args.previousAnswer) {
          const { open } = await readTutorQuestions(client, turn, await readTakenMessages(client, turn.session_id, turnId));
          if (open?.answered) {
            await client.query('UPDATE tutor_entries SET question_outcome = $2 WHERE id = $1', [open.id, action.args.previousAnswer]);
            feedbackQuestionId = open.id;
            // LEARNQA: a free message linked to the question is only a candidate reply; the verdict confirms it as the answer.
            await client.query('UPDATE tutor_entries SET reply_confirmed = true WHERE id = $1 AND reply_to_entry_id = $2', [open.replyId, open.id]);
          }
        }
        // TUTOR12: the question is on the node its action names (a recall of a resumption: another node than the section's, D14).
        const question = 'question' in action.args && action.args.question ? action.args.question : null;
        const corrections = action.action === 'explain' ? action.args.outsideCorrections : undefined;
        const text = presentation.message
          + (corrections ? `\n\n**A parte, senza effetto sul voto.** ${corrections.join('\n\n')}` : '')
          + (invitation ? `\n\n${invitation}` : '');
        await client.query(`INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text, action, options, citations,
            rephrase_of, covered_target_ids, question, question_node_id, web_resources, web_search_issue, teach_back, critic_move, feedback_question_id, worked_example, example_phase, plugin_calls)
          VALUES ($1,$2,$3,$4,$5,'tutor',$6,$7,$8::jsonb,$9::jsonb,$10,$11::text[],$12,$13,$14::jsonb,$15,$16::jsonb,$17,$18,$19::jsonb,$20,$21::jsonb)`,
        [entryId, turn.session_id, turn.project_id, turnId, entrySeq, text, action.action,
          options === null ? null : JSON.stringify(options), JSON.stringify(resolved.citations), rephrase?.entryId ?? null,
          covered, question, question || action.action === 'ask' ? action.args.conceptId : null, action.webResources ? JSON.stringify(action.webResources) : null, action.webSearchIssue ?? null,
          turn.teach_back_entry_id ? JSON.stringify({ entryId: turn.teach_back_entry_id, role: action.args.intent, ...action.socratic }) : null,
          action.action === 'explain' ? action.args.criticMove ?? null : null, feedbackQuestionId, example ? JSON.stringify(example) : null,
          example ? ('decision' in example ? 'challenge' : 'counterexample' in example ? 'contrast' : 'completion') : null, pluginCalls]);
        if (action.studySuggestion && (action.action === 'explain' || action.action === 'ask' || action.action === 'artifact') && action.args.conceptId === turn.node_id) {
          await saveStudyGuidance(client, { projectId: turn.project_id, sessionId: turn.session_id, entryId, conceptId: turn.node_id, suggestion: action.studySuggestion });
        }
        const artifactEntry = { entryId, sessionId: turn.session_id, projectId: turn.project_id, accountId: turn.account_id, seq: entrySeq, now };
        await requestStaticArtifacts(client, { ...artifactEntry, requests: presentation.artifacts ?? [] });
        if (action.action === 'artifact') {
          const { artifact } = action.args;
          if ('artifactId' in artifact) {
            const scope = { ...artifactEntry, conceptId: action.args.conceptId, targetIds: covered, labsEnabled: Boolean(process.env.MENTAT_LAB_ORIGIN) };
            if (!grants?.length || !mayReadLibrary(turn) || scope.conceptId !== turn.node_id
              || !await copyFromLibrary(client, { ...scope, grantIds: grants }, artifact)) {
              await reuseTutorArtifact(client, scope, entryId, artifact);
            }
          } else if ('goal' in artifact) {
            await requestStaticArtifacts(client, { ...artifactEntry, requests: [artifact] });
          } else {
            await publishTutorBlock(client, { ...artifactEntry, block: artifact, semanticSummary: summarizeArtifactSpec(artifact) });
          }
        }
      }
      await client.query("UPDATE tutor_turns SET status='completed', completed_at=$2 WHERE id=$1", [turnId, now]);
      if (action.action === 'open_node' && entryId) {
        // The entry is published first, then the chat moves (D13): its section starts after the announcement. Refused now (the node
        // locked meanwhile, an exercise opened), the turn fails as a whole and the chat stays where it is.
        await appendProjectEvent(client, { projectId: turn.project_id, sessionId: turn.session_id, type: 'conversation_updated', now, refs: { projectId: turn.project_id, sessionId: turn.session_id, turnId, entryId }, data: await readConversation(client, turn.project_id) });
        const moved = await moveChatByTutor(client, { accountId: turn.account_id, projectId: turn.project_id, sessionId: turn.session_id, turnId, nodeId: action.args.conceptId, requestId: newCommandId(), now: learnerTime });
        if ('refused' in moved) throw new Error(`The Tutor could not open the node: ${moved.refused}.`);
        await appendProjectEvent(client, { projectId: turn.project_id, sessionId: turn.session_id, type: 'session_switched', now, refs: { projectId: turn.project_id, sessionId: turn.session_id, nodeChangeId: moved.nodeChangeId }, data: await readProjectSessionFocus(client, turn.project_id) });
      }
      // A return that waited for this turn starts now (taking the queued messages too); otherwise the queue is drained as a normal turn.
      const nextTurnId = action.action === 'exercise' ? null : await startDeferredExerciseReturn(client, turn.session_id, runtime.clock.now()) ?? await deliverQueuedTutorMessages(client, turn.session_id, runtime.clock.now());
      // The turn that the queue drain created is anchored to this very event: its stream is confirmed from here on.
      const announced = action.action === 'open_node' ? undefined : entryId;
      await appendProjectEvent(client, { projectId: turn.project_id, sessionId: turn.session_id, type: 'conversation_updated', now, refs: { projectId: turn.project_id, sessionId: turn.session_id, turnId, ...(announced ? { entryId: announced } : {}), ...(nextTurnId ? { nextTurnId } : {}) }, data: await readConversation(client, turn.project_id) });
      if (action.action === 'exercise') {
        // A turn that answers no learner's message (an outcome, a failure, «Riprova» of a return) asks for the exercise unattended.
        const { causedBy, learnerCause } = await causeOfTurn(client, turn.project_id, turnId);
        const commandId = causedBy ?? randomUUID();
        const input = { accountId: turn.account_id, projectId: turn.project_id, commandId, causedBy, ...(learnerCause ? {} : { unattended: true as const }),
          targetId: action.args.knowledgeTarget, conceptId: turn.node_id, sessionId: turn.session_id, tutorTurnId: turnId, now: learnerTime,
          // The words of a request an erase took away are gone: the placeholder that replaced them is not a quote, whatever a message says.
          ...(action.args.learnerRequest && !(action.args.learnerRequest as { erased?: boolean }).erased ? { learnerRequest: action.args.learnerRequest } : {}),
          ...(action.args.alreadyKnown && !(action.args.alreadyKnown as { erased?: boolean }).erased ? { alreadyKnown: action.args.alreadyKnown } : {}) };
        const administration = await administerExerciseInTransaction({ client, accountId: turn.account_id, projectId: turn.project_id,
          commandId, commandType: 'administer_exercise', payload: { targetId: input.targetId }, now: learnerTime }, input, false);
        if (administration.kind !== 'completed' && administration.kind !== 'accepted') throw new Error('The requested exercise is unavailable.');
        preparationWorkId = administration.queueWorkId;
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    if (preparationWorkId) await enqueueWork(runtime, preparationWorkId).catch((error: unknown) => console.error('Deferred exercise dispatch failed; the worker dispatcher will recover it:', error));
    return 'completed';
}
