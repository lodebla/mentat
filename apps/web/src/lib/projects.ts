import type {
  LearnMentatView,
  ProjectSnapshot,
  ProjectSummary,
  RepositoryImportCounts,
  RepositoryChangeReport,
  RepositoryImportReport,
  RepositoryImportState,
  RepositoryReference,
  RepositoryUpdateState,
} from '@mentat/contract';
import { abandonedTrial, buildExerciseView, calculateProjectLearning, readConversation, readCoveredTargetIds, readPreparationStops, readPretestView, readProjectAttachments, readProjectReviewView, readProjectSessionFocus, readStudyLevels, readTestOutView, trialBookingDue, type DatabaseConnection } from '@mentat/db';
import { readLimits } from '../../../../packages/instance/src/limits';
import { instanceClock } from '../../../../packages/instance/src/clock';
import { PRIVATE_SOURCE_CONTENT_NOTICE } from '../../../../packages/instance/src/telemetry';
import { webSearchOrigin } from './web-search-permission';

const BUILD_PROBLEMS = {
  invalid_repository_url: 'l’URL del repository configurato non si può importare',
  invalid_commit: 'il commit della build non è un identificativo valido',
} as const;

/** The columns of the project snapshot row «Impara Mentat» is read from. */
export type LearnMentatRow = Pick<ProjectSnapshotRow, 'learn_follows' | 'installed_version' | 'installed_commit' | 'installed_problem'
  | 'snapshot_id' | 'snapshot_commit' | 'snapshot_build_version' | 'snapshot_change_report' | 'update_follows_build' | 'update_status'>;

/**
 * G20: «Impara Mentat» compared with the installed build. A project that follows it is either behind (a failed update, a source that
 * was busy at startup: «Riprova», never while an update is running), or on it, with the discreet notice of the last update that brought
 * it there and its report; a manual choice is declared, and so is a build that cannot be followed for what it is.
 */
export function learnMentatView(project: LearnMentatRow): LearnMentatView {
  const follow = project.learn_follows ? 'installed_version' as const : 'manual' as const;
  // A build without commit (local development) has nothing to follow: the project is only the learner's choice of G10.
  if (!project.installed_commit && !project.installed_problem) return { follow };
  const studiedCommit = project.snapshot_commit;
  const view = {
    follow,
    installedVersion: project.installed_version,
    installedCommit: project.installed_commit,
    studiedVersion: project.snapshot_build_version,
    studiedCommit,
  };
  if (project.installed_problem) {
    const installed = project.installed_version ? `la versione installata ${project.installed_version}` : 'la versione installata';
    return { ...view, notice: { kind: 'unfollowable', text: `Non si può seguire ${installed}: ${BUILD_PROBLEMS[project.installed_problem]}` } };
  }
  if (follow === 'manual') {
    return { ...view, notice: { kind: 'manual', text: 'Il progetto non segue più la versione installata', action: 'Segui la versione installata' } };
  }
  if (!studiedCommit || !project.installed_commit || !project.installed_version) return { ...view, notice: null };
  if (studiedCommit !== project.installed_commit) {
    // An update on its way is not a failure: «Riprova» only once nothing is running.
    if (project.update_status === 'accepted' || project.update_status === 'running') return { ...view, notice: null };
    const studied = project.snapshot_build_version ? `la versione ${project.snapshot_build_version}` : `il commit ${studiedCommit.slice(0, 7)}`;
    return { ...view, notice: { kind: 'behind', text: `Stai studiando ${studied}; è installata la ${project.installed_version}`, action: 'Riprova' } };
  }
  if (project.update_follows_build && project.snapshot_id && project.snapshot_change_report && project.snapshot_build_version) {
    const changedReferences = project.snapshot_change_report.references.length;
    return { ...view, notice: {
      kind: 'updated',
      text: `Impara Mentat è passato alla versione ${project.snapshot_build_version}: ${changedReferences} ${changedReferences === 1 ? 'riferimento cambiato' : 'riferimenti cambiati'}`,
      reportSnapshotId: project.snapshot_id,
      changedReferences,
    } };
  }
  return { ...view, notice: null };
}

interface ProjectSnapshotRow {
  id: string;
  topic: string;
  goal: ProjectSnapshot['goal'];
  status: ProjectSnapshot['status'];
  exclude_from_other_projects_search: boolean;
  web_provider: string | null;
  web_version: number | null;
  web_terms: string | null;
  created_at: Date;
  updated_at: Date;
  as_of_seq: number;
  learn_follows: boolean | null;
  installed_version: string | null;
  installed_commit: string | null;
  installed_problem: keyof typeof BUILD_PROBLEMS | null;
  snapshot_build_version: string | null;
  /** The latest update aligned to a build and installed its copy (G20). */
  update_follows_build: boolean | null;
  source_id: string | null;
  source_url: string | null;
  source_private: boolean | null;
  source_is_private: boolean | null;
  import_private: boolean | null;
  import_is_private: boolean | null;
  git_credential: { kind: 'git_token'; lastFour: string | null; linkedAt: string } | null;
  source_ref: string | null;
  snapshot_id: string | null;
  snapshot_commit: string | null;
  snapshot_ref: string | null;
  snapshot_created_at: Date | null;
  snapshot_counts: RepositoryImportCounts | null;
  snapshot_report: RepositoryImportReport | null;
  snapshot_excluded_paths: string[] | null;
  snapshot_change_report: RepositoryChangeReport | null;
  import_id: string | null;
  import_status: string | null;
  import_url: string | null;
  import_reference: string | null;
  import_available_references: RepositoryReference[] | null;
  import_redirect_url: string | null;
  import_error_code: string | null;
  import_message: string | null;
  update_id: string | null;
  update_status: string | null;
  update_reference: string | null;
  update_previous_commit: string | null;
  update_new_commit: string | null;
  update_available_references: RepositoryReference[] | null;
  update_reapply_exclusions: boolean | null;
  update_error_code: string | null;
  update_message: string | null;
  update_requested_at: Date | null;
  update_completed_at: Date | null;
  archived_at: Date | null;
  performance_version: number | null;
  performance_confirmed: NonNullable<ProjectSnapshot['performances']>['confirmed'] | null;
  performance_proposed: NonNullable<ProjectSnapshot['performances']>['proposed'] | null;
  performance_diagnostic: NonNullable<ProjectSnapshot['performances']>['diagnostic'] | null;
  performance_starting_point: string | null;
  performance_proposal_status: NonNullable<ProjectSnapshot['performances']>['proposalStatus'] | null;
  roadmap: ProjectSnapshot['roadmap'] | null;
  roadmap_patch: ProjectSnapshot['roadmapPatch'] | null;
  exercise_preparations: NonNullable<ProjectSnapshot['exercisePreparations']>;
  target_reviews: NonNullable<ProjectSnapshot['targetReviews']>;
}

type ProjectSnapshotExecutor = Parameters<typeof readProjectSessionFocus>[0];
type ProjectSnapshotSource = DatabaseConnection | ProjectSnapshotExecutor;

interface ProjectSummaryRow {
  id: string;
  topic: string;
  status: ProjectSummary['status'];
  as_of_seq: number;
  archived_at: Date | null;
}

export async function listProjectSummaries(
  database: DatabaseConnection,
  accountId: string,
  includeArchived = false,
): Promise<ProjectSummary[]> {
  const result = await database.pool.query<ProjectSummaryRow>(
    `SELECT p.id, p.topic, p.status,
            COALESCE((SELECT max(e.seq) FROM project_events e WHERE e.project_id = p.id), 0)::int AS as_of_seq,
            CASE WHEN lifecycle.transition = 'archived' THEN lifecycle.occurred_at ELSE NULL END AS archived_at
     FROM projects p
     LEFT JOIN LATERAL (
       SELECT transition, occurred_at
       FROM object_lifecycle_events
       WHERE project_id = p.id AND object_type = 'project' AND object_id = p.id::text
       ORDER BY transition_order DESC LIMIT 1
     ) lifecycle ON true
     WHERE p.account_id = $1 AND ($2::boolean OR lifecycle.transition IS DISTINCT FROM 'archived')
     ORDER BY p.created_at DESC, p.id`,
    [accountId, includeArchived],
  );
  return result.rows.map((row) => ({
    projectId: row.id,
    topic: row.topic,
    status: row.status,
    asOfSeq: row.as_of_seq,
    ...(row.archived_at ? { archivedAt: row.archived_at.toISOString() } : {}),
  }));
}

export async function readProjectSnapshot(
  database: ProjectSnapshotSource,
  accountId: string,
  projectId: string,
  includeArchived = false,
): Promise<ProjectSnapshot | null> {
  const ownsConnection = 'pool' in database;
  const client: ProjectSnapshotExecutor = ownsConnection ? await database.pool.connect() : database;
  try {
    if (ownsConnection) {
      await client.query('ROLLBACK');
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    }
    // `practiceOnly` reads the pool once for the project: correlated to each preparation it compares every pair of them.
    const result = await client.query<ProjectSnapshotRow>(
      `SELECT p.id, p.topic, p.goal, p.status, p.created_at, p.updated_at, p.exclude_from_other_projects_search,
              web.provider AS web_provider, web.version AS web_version, web.public_terms AS web_terms,
              COALESCE((SELECT max(e.seq) FROM project_events e WHERE e.project_id = p.id), 0)::int AS as_of_seq,
              CASE WHEN lifecycle.transition = 'archived' THEN lifecycle.occurred_at ELSE NULL END AS archived_at,
              learn.follows_installed_version AS learn_follows,
              CASE WHEN learn.project_id IS NOT NULL THEN (SELECT version FROM installed_mentat_build WHERE singleton) END AS installed_version,
              CASE WHEN learn.project_id IS NOT NULL THEN (SELECT commit_id FROM installed_mentat_build WHERE singleton) END AS installed_commit,
              CASE WHEN learn.project_id IS NOT NULL THEN (SELECT problem FROM installed_mentat_build WHERE singleton) END AS installed_problem,
              snapshot.build_version AS snapshot_build_version,
              (latest_update.build_version IS NOT NULL AND latest_update.status = 'completed'
                AND latest_update.new_commit = snapshot.commit_id) AS update_follows_build,
              source.id AS source_id, source.url AS source_url, source.ref AS source_ref,
              source.private AS source_private, source.is_private AS source_is_private, latest.private AS import_private,
              latest.is_private AS import_is_private,
              (SELECT jsonb_build_object('kind', c.kind, 'lastFour', c.last_four,
                'linkedAt', to_char(c.linked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
               FROM secret_credentials c WHERE c.account_id = p.account_id AND c.kind = 'git_token'
                 AND c.source_id = COALESCE(source.id, p.id) LIMIT 1) AS git_credential,
              snapshot.id AS snapshot_id, snapshot.commit_id AS snapshot_commit, snapshot.ref AS snapshot_ref,
              snapshot.created_at AS snapshot_created_at, snapshot.counts AS snapshot_counts,
              snapshot.import_report AS snapshot_report,
              snapshot.excluded_paths AS snapshot_excluded_paths, snapshot.change_report AS snapshot_change_report,
              latest.id AS import_id, latest.status AS import_status, latest.url AS import_url,
              latest.reference AS import_reference, latest.available_references AS import_available_references,
              latest.redirect_url AS import_redirect_url, latest.error_code AS import_error_code,
              latest.message AS import_message,
              latest_update.id AS update_id, latest_update.status AS update_status, latest_update.reference AS update_reference,
              latest_update.previous_commit AS update_previous_commit, latest_update.new_commit AS update_new_commit,
              latest_update.reapply_exclusions AS update_reapply_exclusions,
              latest_update.available_references AS update_available_references, latest_update.error_code AS update_error_code,
              latest_update.message AS update_message, latest_update.accepted_at AS update_requested_at,
              latest_update.completed_at AS update_completed_at, performances.version AS performance_version,
              performances.confirmed AS performance_confirmed, performances.proposed AS performance_proposed,
              performances.diagnostic AS performance_diagnostic, performances.estimated_starting_point AS performance_starting_point,
              performances.proposal_status AS performance_proposal_status,
              CASE WHEN roadmap.project_id IS NULL THEN NULL ELSE jsonb_build_object(
                'version', roadmap.version, 'status', roadmap.status, 'proposal', roadmap.proposal,
                'issues', roadmap.issues, 'performanceVersion', roadmap.performance_version,
                'failure', roadmap.failure, 'approvedAt', roadmap.approved_at
              ) END AS roadmap,
              CASE WHEN patch.work_id IS NULL THEN NULL ELSE jsonb_build_object(
                'workId', patch.work_id, 'version', patch.version, 'baseVersion', patch.base_version,
                'previousWorkId', patch.previous_work_id, 'request', patch.request, 'status', patch.status,
                'operations', patch.operations, 'effects', patch.effects, 'preview', patch.preview,
                'issues', patch.issues, 'failure', patch.failure, 'createdAt', patch.created_at, 'completedAt', patch.completed_at,
                'appliedAt', patch.applied_at, 'appliedRoadmapVersion', patch.applied_roadmap_version
              ) END AS roadmap_patch,
              COALESCE((SELECT jsonb_agg(jsonb_build_object(
                'workId', ep.work_id, 'targetId', ep.target_id, 'targetRevision', ep.target_revision,
                'level', ep.level, 'status', ep.status, 'itemId', ep.item_id, 'failure', ep.failure
              ) || jsonb_strip_nulls(jsonb_build_object('replacesItemId', ep.replaces_item_id, 'retryOfWorkId', ep.retry_of_work_id,
                'pendingSessionId', CASE WHEN ${trialBookingDue('ep', 'w')} THEN ep.administration_request->>'sessionId' END,
                'pendingTestOut', CASE WHEN ep.administration_request->>'sessionId' IS NULL AND ${trialBookingDue('ep', 'w')} THEN true END,
                'practiceOnly', CASE WHEN ep.status = 'admitted' AND ep.work_id NOT IN (SELECT ap.work_id FROM assessment_pool ap WHERE ap.project_id = $1) THEN true END,
                'purpose', CASE WHEN ep.purpose = 'pretest_probe' THEN ep.purpose END))
              || COALESCE((SELECT jsonb_build_object('retirement', jsonb_build_object(
                'reason', r.reason, 'note', r.note, 'retiredAt', r.retired_at, 'newRevision', r.new_revision,
                'evidenceIds', COALESCE((SELECT jsonb_agg(ev.id ORDER BY ev.created_at, ev.id) FROM exercise_evidences ev JOIN exercise_administrations ad ON ad.id = ev.exercise_id
                  WHERE ad.project_id = ep.project_id AND ad.item->>'itemId' = ep.item_id
                    AND NOT EXISTS (SELECT 1 FROM evidence_contestations c WHERE c.evidence_id = ev.id)), '[]'::jsonb)))
                FROM exercise_item_retirements r WHERE r.project_id = ep.project_id AND r.item_id = ep.item_id AND ep.status = 'admitted'), '{}'::jsonb)
              ORDER BY w.accepted_seq) FROM exercise_preparations ep
              JOIN work_items w ON w.id = ep.work_id WHERE ep.project_id = p.id), '[]'::jsonb) AS exercise_preparations,
              COALESCE((SELECT jsonb_agg(jsonb_build_object('targetId', tr.target_id, 'targetRevision', tr.target_revision, 'level', tr.level,
                'threshold', jsonb_array_length(tr.chain), 'chain', tr.chain, 'markedAt', to_char(tr.marked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                ORDER BY tr.marked_at, tr.target_id) FROM target_reviews tr WHERE tr.project_id = p.id), '[]'::jsonb) AS target_reviews
       FROM projects p
       LEFT JOIN project_web_search web ON web.project_id = p.id
       LEFT JOIN project_performance_selections performances ON performances.project_id = p.id
       LEFT JOIN learn_mentat_projects learn ON learn.project_id = p.id
       LEFT JOIN project_roadmaps roadmap ON roadmap.project_id = p.id
       LEFT JOIN LATERAL (SELECT * FROM roadmap_patch_proposals WHERE project_id = p.id ORDER BY version DESC LIMIT 1) patch ON true
       LEFT JOIN LATERAL (
         SELECT transition, occurred_at
         FROM object_lifecycle_events
         WHERE project_id = p.id AND object_type = 'project' AND object_id = p.id::text
         ORDER BY transition_order DESC LIMIT 1
       ) lifecycle ON true
       LEFT JOIN repository_sources source ON source.project_id = p.id AND source.account_id = p.account_id
       LEFT JOIN repository_snapshots snapshot ON snapshot.id = source.current_snapshot_id
         AND snapshot.account_id = source.account_id
       LEFT JOIN LATERAL (
         SELECT i.* FROM repository_imports i
         JOIN work_items import_work ON import_work.id = i.work_id
         WHERE i.project_id = p.id AND i.account_id = p.account_id AND i.purpose = 'import'
         ORDER BY i.accepted_at DESC, import_work.accepted_seq DESC LIMIT 1
       ) latest ON true
       LEFT JOIN LATERAL (
         SELECT u.* FROM repository_imports u
         JOIN work_items update_work ON update_work.id = u.work_id
         WHERE u.project_id = p.id AND u.account_id = p.account_id AND u.purpose = 'update'
         ORDER BY u.accepted_at DESC, update_work.accepted_seq DESC LIMIT 1
       ) latest_update ON true
       WHERE p.id = $1 AND p.account_id = $2 AND ($3::boolean OR lifecycle.transition IS DISTINCT FROM 'archived')`,
      [projectId, accountId, includeArchived],
    );
    const project = result.rows[0];
    if (!project) {
      if (ownsConnection) await client.query('ROLLBACK');
      return null;
    }

    const focus = await readProjectSessionFocus(client, projectId) as ProjectSnapshot['focus'];
    // A question its concluded run left unanswered is no exercise to offer (`abandonedTrial`).
    const administrations = await client.query<{ id: string }>(`SELECT a.id FROM exercise_administrations a WHERE a.project_id = $1 AND NOT ${abandonedTrial('a')}
      ORDER BY a.shown_at, (SELECT min(e.seq) FROM project_events e WHERE e.project_id = a.project_id AND e.event_type = 'exercise_administered' AND e.refs->>'exerciseId' = a.id::text), a.id`, [projectId]);
    const exercises = await Promise.all(administrations.rows.map(({ id }) => buildExerciseView(client, id)));
    // The instance clock of the reading process (web or worker; fixed in test mode), never a runtime: the offer counts the outcomes known then.
    const now = instanceClock().now();
    // Every evaluation writes the cache; a migration that changes the grants removes it instead (PRETEST), and the reading computes it again.
    const cached = await client.query<{ learning: Record<string, unknown> }>('SELECT learning FROM project_learning_cache WHERE project_id = $1', [projectId]);
    const computed = cached.rows[0] || !(await client.query('SELECT 1 FROM exercise_evidences WHERE project_id = $1 LIMIT 1', [projectId])).rowCount
      ? null : await calculateProjectLearning(client, projectId, now);
    const learning = cached.rows[0]?.learning ?? (computed ? { ...computed } : null);
    const memory = await client.query<{ view: Record<string, unknown> }>(
      `SELECT jsonb_build_object('targetId', m.target_id, 'targetRevision', m.target_revision, 'lastEventSeq', m.last_event_seq,
        'memory', m.memory, 'policy', m.policy - 'configuration') AS view FROM target_memory_states m JOIN project_roadmaps r ON r.project_id = m.project_id
        WHERE m.project_id = $1 AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.proposal->'targets') t WHERE t->>'id' = m.target_id AND t->>'revision' = m.target_revision)
        ORDER BY m.target_id`, [projectId],
    );
    const pretest = await readPretestView(client, projectId, now, focus);
    const testOut = await readTestOutView(client, projectId, now);
    const review = await readProjectReviewView(client, projectId, now);
    const repositorySource = project.source_id && project.source_url && project.source_ref
      && project.snapshot_id && project.snapshot_commit && project.snapshot_ref
      && project.snapshot_created_at && project.snapshot_counts && project.snapshot_report
      ? {
          sourceId: project.source_id,
          url: project.source_url,
          isPrivate: project.source_is_private ?? false,
          ...(project.source_is_private ? { contentNotice: PRIVATE_SOURCE_CONTENT_NOTICE } : {}),
          ...(project.source_private ? { private: true, credential: project.git_credential } : {}),
          ref: project.source_ref,
          excludedPaths: project.snapshot_excluded_paths ?? [],
          snapshot: {
            snapshotId: project.snapshot_id,
            commit: project.snapshot_commit,
            ref: project.snapshot_ref,
            createdAt: project.snapshot_created_at.toISOString(),
            counts: project.snapshot_counts,
            importReport: project.snapshot_report,
            excludedPaths: project.snapshot_excluded_paths ?? [],
            ...(project.snapshot_change_report ? { changeReport: project.snapshot_change_report } : {}),
          },
        }
      : null;
    const importStatuses: Record<string, RepositoryImportState['status']> = {
      accepted: 'importing',
      running: 'importing',
      awaiting_reference: 'awaiting_reference',
      redirect_required: 'redirect_required',
      failed: 'failed',
      completed: 'completed',
      cancelled: 'cancelled',
      replaced: 'failed',
    };
    const importStatus = project.import_status === null ? undefined : importStatuses[project.import_status];
    const repositoryImport = project.import_id && project.import_url && importStatus
      ? {
          status: importStatus,
          url: project.import_url,
          reference: project.import_reference,
          ...(project.import_private ? { private: true, credential: project.git_credential } : {}),
          isPrivate: project.import_is_private ?? false,
          ...(project.import_is_private ? { contentNotice: PRIVATE_SOURCE_CONTENT_NOTICE } : {}),
          availableReferences: project.import_available_references ?? [],
          ...(project.import_redirect_url ? { redirectUrl: project.import_redirect_url } : {}),
          ...(project.import_error_code ? { errorCode: project.import_error_code } : {}),
          ...(project.import_message ? { message: project.import_message } : {}),
        }
      : null;
    // G17: the latest «Aggiorna»; a reference that disappeared is its own state, with the references the origin publishes now.
    const updateStatuses: Record<string, RepositoryUpdateState['status']> = {
      accepted: 'updating',
      running: 'updating',
      completed: 'updated',
      up_to_date: 'up_to_date',
      failed: 'failed',
      cancelled: 'cancelled',
    };
    const updateStatus = project.update_status === null ? undefined
      : project.update_status === 'failed' && project.update_error_code === 'reference_missing' ? 'reference_missing' : updateStatuses[project.update_status];
    const repositoryUpdate: RepositoryUpdateState | null = project.update_id && project.update_reference && project.update_previous_commit
      && project.update_requested_at && updateStatus
      ? {
          updateId: project.update_id,
          status: updateStatus,
          reference: project.update_reference,
          previousCommit: project.update_previous_commit,
          ...(project.update_reapply_exclusions ? { operation: 'exclusions' as const } : {}),
          newCommit: project.update_new_commit,
          availableReferences: project.update_available_references ?? [],
          ...(project.update_error_code ? { errorCode: project.update_error_code } : {}),
          ...(project.update_message ? { message: project.update_message } : {}),
          requestedAt: project.update_requested_at.toISOString(),
          completedAt: project.update_completed_at?.toISOString() ?? null,
        }
      : null;
    // TUTORPREP: the preparation conversation, once its first message opened it; open until the approval, then readable only.
    const preparationSession = (await client.query<{ id: string }>("SELECT id FROM learning_sessions WHERE project_id = $1 AND kind = 'preparation'", [projectId])).rows[0];
    const studyLevels = await readStudyLevels(client, projectId, now);
    const provider = webSearchOrigin();
    const snapshot: ProjectSnapshot = {
      projectId: project.id,
      topic: project.topic,
      goal: project.goal,
      status: project.status,
      excludeFromOtherProjectsSearch: project.exclude_from_other_projects_search,
      ...(provider ? { webSearch: { provider, enabled: project.web_provider === provider, version: project.web_version ?? 0,
        ...(project.web_provider === provider && project.web_terms ? { publicTerms: project.web_terms } : {}) } } : {}),
      focus,
      conversation: await readConversation(client, projectId) as NonNullable<ProjectSnapshot['conversation']>,
      ...(preparationSession ? { preparation: await readConversation(client, projectId, preparationSession.id) as NonNullable<ProjectSnapshot['preparation']> } : {}),
      ...await readProjectAttachments(client, projectId, readLimits().attachments.restoreWindowDays),
      asOfSeq: project.as_of_seq,
      createdAt: project.created_at.toISOString(),
      updatedAt: project.updated_at.toISOString(),
      ...(project.archived_at ? { archivedAt: project.archived_at.toISOString() } : {}),
      repositorySource,
      repositoryImport,
      ...(repositoryUpdate ? { repositoryUpdate } : {}),
      ...(project.learn_follows === null ? {} : { learnMentat: learnMentatView(project) }),
      ...(project.roadmap ? { roadmap: project.roadmap } : {}),
      ...(project.roadmap_patch ? { roadmapPatch: project.roadmap_patch } : {}),
      exercisePreparations: project.exercise_preparations,
      studyLevels,
      // What a learner's request meets on each key, as the server decides it: the panels read it, never a reading of their own.
      preparationStops: await readPreparationStops(client, projectId, project.roadmap?.status === 'approved' ? project.roadmap.proposal?.targets ?? [] : [], studyLevels),
      coveredTargets: [...await readCoveredTargetIds(client, projectId, now)],
      ...(project.target_reviews.length > 0 ? { targetReviews: project.target_reviews } : {}),
      exercises: exercises.filter((view) => view !== null) as NonNullable<ProjectSnapshot['exercises']>,
      ...(learning ? { learning } : {}),
      memory: memory.rows.map(({ view }) => view),
      ...(pretest ? { pretest: pretest as NonNullable<ProjectSnapshot['pretest']> } : {}),
      ...(testOut ? { testOut: testOut as NonNullable<ProjectSnapshot['testOut']> } : {}),
      ...(review ? { review: review as NonNullable<ProjectSnapshot['review']> } : {}),
      ...(project.performance_version !== null && project.performance_confirmed !== null
        ? { performances: {
            version: project.performance_version, confirmed: project.performance_confirmed,
            ...(project.performance_proposal_status ? {
              proposed: project.performance_proposed ?? [], diagnostic: project.performance_diagnostic ?? [],
              estimatedStartingPoint: project.performance_starting_point, proposalStatus: project.performance_proposal_status,
            } : {}),
          } }
        : {}),
    };
    if (ownsConnection) await client.query('COMMIT');
    return snapshot;
  } catch (error) {
    if (ownsConnection) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    if (ownsConnection && 'release' in client) client.release();
  }
}
