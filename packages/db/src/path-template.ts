import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { PathSelection, PathTemplate } from '@mentat/contract';
import { canonicalJson } from './assessment';
import { loadLibraryMaterial } from './library-material';
import { isProjectArchived } from './object-lifecycle';

type Template = PathTemplate;
type Graph = Template['roadmap'];
type Fields = { [key: string]: unknown };

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const DIGEST = /^[0-9a-f]{64}$/;
const LANGUAGE = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,3}$/;
// Personal pages and bookmarks of the Tutor's web suggestions are not imported documents: they never leave the project.
const PERSONAL_FORMATS = ['appunti', 'link'];
// The marker an import leaves where an image was: the catalogue carries the text only.
const IMAGE_MARK = /\uFFFC/g;
const SECRET_PARAM = /token|secret|passw|pwd|sig|key|auth|credential|session|^code$|^state$|^x-(?:amz|goog)-/i;

const fits = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= max && /\S/.test(value) && value.isWellFormed();
const isRecord = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);
const shaped = (value: unknown, keys: readonly string[]): value is Fields => isRecord(value) && Object.keys(value).every((key) => keys.includes(key));
const unique = (values: readonly string[]) => new Set(values).size === values.length;

/** A public HTTPS address of a named host, without credentials, secrets in its query or fragment, or a non-default port; null otherwise. */
function publicLink(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !host.includes('.') || host.startsWith('[')
    || /^[0-9.]+$/.test(host) || /(?:^|\.)(?:localhost|local|internal|localdomain|home\.arpa)$/.test(host)) return null;
  const params = [...url.searchParams.keys(), ...new URLSearchParams(url.hash.slice(1)).keys()];
  return params.some((name) => SECRET_PARAM.test(name)) ? null : url.href;
}

/**
 * The approved roadmap as a fresh graph: concepts, targets and performances in their order under positional keys (c1, t1, p1), every
 * reference resolved one-to-one, levels unchanged, revisions restarted at '1'. Archive and revision history are not read. Null on a
 * malformed or ambiguous roadmap, a concept tied to repository code, or performances that are not exactly the approved ones.
 */
function freshGraph(proposal: unknown, approved: unknown): { roadmap: Graph; results: string[]; concepts: Map<string, string> } | null {
  if (!shaped(proposal, ['version', 'concepts', 'targets', 'performances', 'archivedConcepts', 'archivedTargets', 'targetRevisionHistory'])) return null;
  const { concepts, targets, performances } = proposal;
  if (!Array.isArray(concepts) || !Array.isArray(targets) || !Array.isArray(performances) || !Array.isArray(approved)) return null;
  if (!concepts.length || !targets.length || !performances.length || concepts.length > 99999 || targets.length > 99999 || performances.length > 99999) return null;

  const keys = new Map<string, string>();
  for (const [index, concept] of concepts.entries()) {
    if (!shaped(concept, ['id', 'title', 'estimatedMinutes', 'prerequisiteIds', 'codeRefs']) || !fits(concept.id, Infinity) || keys.has(concept.id)) return null;
    if (concept.codeRefs !== undefined && (!Array.isArray(concept.codeRefs) || concept.codeRefs.length)) return null;
    keys.set(concept.id, `c${index + 1}`);
  }
  const resolve = (ids: unknown): string[] | null => {
    if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === 'string' && keys.has(id)) || !unique(ids)) return null;
    return ids.map((id) => keys.get(id)!);
  };

  const graph: Graph = { version: '1', concepts: [], targets: [], performances: [] };
  for (const concept of concepts as Fields[]) {
    const prerequisiteIds = resolve(concept.prerequisiteIds);
    const minutes = concept.estimatedMinutes;
    if (!prerequisiteIds || !fits(concept.title, 500) || typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 1) return null;
    graph.concepts.push({ id: keys.get(concept.id as string)!, title: concept.title, estimatedMinutes: minutes, prerequisiteIds });
  }
  const targetIds = new Set<string>();
  for (const [index, target] of targets.entries()) {
    if (!shaped(target, ['id', 'conceptId', 'revision', 'statement', 'requiredLevel']) || !fits(target.id, Infinity) || targetIds.has(target.id)) return null;
    targetIds.add(target.id);
    const level = target.requiredLevel === 2 ? 2 : target.requiredLevel === 3 ? 3 : null;
    if (!fits(target.revision, Infinity) || typeof target.conceptId !== 'string' || !keys.has(target.conceptId) || !fits(target.statement, 5000)
      || level === null) return null;
    graph.targets.push({ id: `t${index + 1}`, conceptId: keys.get(target.conceptId)!, revision: '1', statement: target.statement, requiredLevel: level });
  }

  const statements = new Map<string, string>();
  for (const item of approved) {
    if (!shaped(item, ['id', 'statement']) || typeof item.id !== 'string' || !UUID.test(item.id) || statements.has(item.id) || !fits(item.statement, 5000)) return null;
    statements.set(item.id, item.statement);
  }
  if (statements.size !== performances.length) return null;
  const performanceIds = new Set<string>();
  const results: string[] = [];
  for (const [index, performance] of performances.entries()) {
    if (!shaped(performance, ['id', 'description', 'conceptIds']) || typeof performance.id !== 'string' || performanceIds.has(performance.id)) return null;
    performanceIds.add(performance.id);
    const conceptIds = resolve(performance.conceptIds);
    if (!conceptIds || !fits(performance.description, 5000) || statements.get(performance.id) !== performance.description) return null;
    graph.performances.push({ id: `p${index + 1}`, description: performance.description, conceptIds });
    results.push(performance.description);
  }
  return { roadmap: graph, results, concepts: keys };
}

type Artifact = Template['artifacts'][number];

/** A library item of the author's own project, still available, uncorrupted and of a shape the catalogue carries in full; null otherwise. */
async function libraryArtifact(client: PoolClient, accountId: string, projectId: string, selected: { id: string; fingerprint: string }): Promise<Artifact | null> {
  const row = (await client.query<{ title: string; block_id: string | null; content_version: number }>(
    `SELECT l.title, l.block_id, l.content_version FROM available_library_material l
     WHERE l.id = $1 AND l.account_id = $2 AND l.source_project_id = $3 AND l.fingerprint = $4
       AND NOT EXISTS (SELECT 1 FROM failed_library_copies f WHERE f.project_id = $3 AND f.fingerprint = l.fingerprint)`,
    [selected.id, accountId, projectId, selected.fingerprint])).rows[0];
  // A standalone visual is an embedded rendering: the catalogue does not republish it.
  if (!row?.block_id || !fits(row.title, 140)) return null;
  const material = await loadLibraryMaterial(client, { projectId, accountId, artifactId: row.block_id, artifactVersion: row.content_version });
  if (!material || createHash('sha256').update(canonicalJson(material)).digest('hex') !== selected.fingerprint || !fits(material.summary, 5000)) return null;
  const words = (values: readonly string[], min: number, max: number) => values.length >= min && values.length <= max && values.every((value) => fits(value, 5000));
  const base = { title: row.title, summary: material.summary };
  // Nested visuals would be lost in the copy: an item that has them is refused, never published without them.
  if (material.type === 'steps') {
    const steps = material.steps.map((step) => step.text);
    return words(steps, 2, 8) && material.steps.every((step) => !step.visuals.length) ? { ...base, block: { type: 'steps', steps } } : null;
  }
  if (material.type === 'compare') {
    const { alternatives, criteria, cells } = material;
    return words(alternatives, 2, 4) && words(criteria, 2, 6) && cells.length === criteria.length
      && cells.every((row) => row.length === alternatives.length && words(row, 1, alternatives.length))
      ? { ...base, block: { type: 'compare', alternatives: [...alternatives], criteria: [...criteria], cells: cells.map((row) => [...row]) } } : null;
  }
  if (material.type === 'predict') {
    const { question, options, reveal } = material;
    return fits(question, 5000) && words(options, 2, 8) && fits(reveal.text, 5000) && !reveal.visuals.length
      ? { ...base, block: { type: 'predict', question, options: [...options], reveal: reveal.text } } : null;
  }
  return null;
}

/**
 * The catalogue template of a learning path, built only from what the author selected in their own ready, active project with an approved,
 * non-repository roadmap: the description they wrote, the goal, a fresh graph, the approved performances as results, imported documents as
 * text, public links and curated exercises, and items of their library. Nothing personal is read: no notes, marks, chats, answers,
 * evidence or memory. Null when any selected element is stale, foreign, ambiguous, personal or of an unsupported shape: nothing is
 * dropped silently. Database errors are thrown. The caller holds the project lock and checks the request schema and total size.
 */
export async function curatePath(client: PoolClient, accountId: string, selection: PathSelection): Promise<PathTemplate | null> {
  const { projectId } = selection;
  if (!UUID.test(accountId) || !UUID.test(projectId) || !Number.isSafeInteger(selection.roadmapVersion) || selection.roadmapVersion < 1) return null;
  if (!fits(selection.title, 100) || !fits(selection.byline, 80) || !fits(selection.summary, 1200)
    || typeof selection.language !== 'string' || selection.language.length > 30 || !LANGUAGE.test(selection.language)
    || typeof selection.guide !== 'string' || selection.guide.length > 40000 || !selection.guide.isWellFormed()) return null;
  const { links, exercises, sources, artifacts } = selection;
  if (!Array.isArray(links) || links.length > 12 || !Array.isArray(exercises) || exercises.length > 12
    || !Array.isArray(sources) || sources.length > 8 || !Array.isArray(artifacts) || artifacts.length > 8) return null;
  if (!sources.every((source) => UUID.test(source.sourceId) && Number.isSafeInteger(source.version) && source.version >= 1)
    || !unique(sources.map((source) => source.sourceId.toLowerCase()))) return null;
  if (!artifacts.every((item) => UUID.test(item.id) && DIGEST.test(item.fingerprint))
    || !unique(artifacts.map((item) => item.id.toLowerCase())) || !unique(artifacts.map((item) => item.fingerprint))) return null;

  const curatedLinks: Template['links'] = [];
  for (const link of links) {
    const url = fits(link.url, 2048) ? publicLink(link.url) : null;
    if (!url || url.length > 2048 || !fits(link.title, 160) || !fits(link.reason, 500)) return null;
    curatedLinks.push({ title: link.title, url, reason: link.reason });
  }
  if (!unique(curatedLinks.map((link) => link.url))) return null;

  const project = (await client.query<{ email: string; goal: unknown; version: number | null; status: string | null; proposal: unknown; approved: unknown; elsewhere: boolean }>(
    `SELECT a.email, p.goal, r.version, r.status, r.proposal, r.approved_performances AS approved,
       EXISTS (SELECT 1 FROM repository_sources s WHERE s.project_id = p.id) OR EXISTS (SELECT 1 FROM repository_imports i WHERE i.project_id = p.id)
         OR EXISTS (SELECT 1 FROM path_copies c WHERE c.project_id = p.id) AS elsewhere
     FROM projects p JOIN accounts a ON a.id = p.account_id LEFT JOIN project_roadmaps r ON r.project_id = p.id
     WHERE p.id = $1 AND p.account_id = $2 AND p.status = 'ready' AND a.deactivated_at IS NULL`, [projectId, accountId])).rows[0];
  // A repository-bound or adopted path is not portable: its code or its materials belong elsewhere.
  if (!project || project.elsewhere || project.status !== 'approved' || project.version !== selection.roadmapVersion) return null;
  if (await isProjectArchived(client, projectId)) return null;
  // The public byline is a chosen name, never the account.
  if (selection.byline.toLowerCase().includes(project.email.toLowerCase())) return null;
  const goal = project.goal;
  if (!shaped(goal, ['expectedKnowledge', 'expectedCapabilities']) || !fits(goal.expectedKnowledge, 5000) || !fits(goal.expectedCapabilities, 5000)) return null;
  const graph = freshGraph(project.proposal, project.approved);
  if (!graph) return null;

  const curatedExercises: Template['exercises'] = [];
  for (const exercise of exercises) {
    const conceptId = typeof exercise.conceptId === 'string' ? graph.concepts.get(exercise.conceptId) : undefined;
    if (!conceptId || !fits(exercise.prompt, 2000) || !fits(exercise.explanation, 4000)) return null;
    curatedExercises.push({ conceptId, prompt: exercise.prompt, explanation: exercise.explanation });
  }

  const documents = sources.length ? (await client.query<{ id: string; version: number; title: string; format: string; body: string }>(
    `SELECT id, version, title, format, body FROM notebook_sources WHERE project_id = $1 AND id = ANY($2::uuid[]) AND format <> ALL($3::text[])`,
    [projectId, sources.map((source) => source.sourceId), PERSONAL_FORMATS])).rows : [];
  const curatedSources: Template['sources'] = [];
  for (const source of sources) {
    const document = documents.find((row) => row.id.toLowerCase() === source.sourceId.toLowerCase());
    if (!document || document.version !== source.version) return null;
    const text = document.body.replace(IMAGE_MARK, '');
    if (!fits(document.title, 256) || !fits(document.format, 64) || !fits(text, 80000) || text.includes('\0')) return null;
    curatedSources.push({ title: document.title, format: document.format, text });
  }

  const curatedArtifacts: Template['artifacts'] = [];
  for (const selected of artifacts) {
    const artifact = await libraryArtifact(client, accountId, projectId, { id: selected.id.toLowerCase(), fingerprint: selected.fingerprint });
    if (!artifact) return null;
    curatedArtifacts.push(artifact);
  }

  return {
    title: selection.title, byline: selection.byline, summary: selection.summary, language: selection.language,
    guide: selection.guide, links: curatedLinks, exercises: curatedExercises,
    goal: { expectedKnowledge: goal.expectedKnowledge, expectedCapabilities: goal.expectedCapabilities },
    roadmap: graph.roadmap, results: graph.results, sources: curatedSources, artifacts: curatedArtifacts,
  };
}
