import { Type, type Static } from '@sinclair/typebox';

export const PATH_TEXT_LIMIT = 80_000;
const strict = { additionalProperties: false } as const;
const id = Type.String({ format: 'uuid' });
const commandId = Type.String({ format: 'uuid', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$', minLength: 36, maxLength: 36 });
const when = Type.String({ format: 'date-time' });
const pos = Type.Integer({ minimum: 1 });
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '\\S' });
const title = text(100);
const source = Type.Object({ sourceId: id, version: pos }, strict);
const link = Type.Object({ title: text(160), url: text(2048), reason: text(500) }, strict);
const exercise = Type.Object({ conceptId: text(128), prompt: text(2000), explanation: text(4000) }, strict);
const description = {
  title, byline: text(80), summary: text(1200), language: Type.String({ pattern: '^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,3}$', maxLength: 30 }),
};
const extras = {
  guide: Type.String({ maxLength: 40000 }), links: Type.Array(link, { maxItems: 12 }), exercises: Type.Array(exercise, { maxItems: 12 }),
};
export const PathSelectionSchema = Type.Object({ ...description, ...extras,
  projectId: id, roadmapVersion: pos, sources: Type.Array(source, { maxItems: 8 }),
  artifacts: Type.Array(Type.Object({ id, fingerprint: Type.String({ pattern: '^[0-9a-f]{64}$' }) }, strict), { maxItems: 8 }),
}, strict);
export type PathSelection = Static<typeof PathSelectionSchema>;

// A fresh graph, with positional keys. No code references, previous target versions or creator IDs.
const nodeKey = Type.String({ pattern: '^c[1-9][0-9]{0,4}$' });
const graph = Type.Object({
  version: Type.Literal('1'),
  concepts: Type.Array(Type.Object({ id: nodeKey, title: text(500), estimatedMinutes: Type.Number({ minimum: 1 }),
    prerequisiteIds: Type.Array(nodeKey) }, strict), { minItems: 1 }),
  targets: Type.Array(Type.Object({ id: Type.String({ pattern: '^t[1-9][0-9]{0,4}$' }), conceptId: nodeKey,
    revision: Type.Literal('1'), statement: text(5000), requiredLevel: Type.Union([Type.Literal(2), Type.Literal(3)]) }, strict), { minItems: 1 }),
  performances: Type.Array(Type.Object({ id: Type.String({ pattern: '^p[1-9][0-9]{0,4}$' }), description: text(5000),
    conceptIds: Type.Array(nodeKey) }, strict), { minItems: 1 }),
}, strict);
const words = text(5000);
const block = Type.Union([
  Type.Object({ type: Type.Literal('steps'), steps: Type.Array(words, { minItems: 2, maxItems: 8 }) }, strict),
  Type.Object({ type: Type.Literal('compare'), alternatives: Type.Array(words, { minItems: 2, maxItems: 4 }),
    criteria: Type.Array(words, { minItems: 2, maxItems: 6 }), cells: Type.Array(Type.Array(words)) }, strict),
  Type.Object({ type: Type.Literal('predict'), question: words, options: Type.Array(words, { minItems: 2, maxItems: 8 }), reveal: words }, strict),
]);
export const PathTemplateSchema = Type.Object({ ...description, ...extras,
  goal: Type.Object({ expectedKnowledge: words, expectedCapabilities: words }, strict),
  roadmap: graph,
  // In the order of the roadmap's performances. IDs are assigned only on adoption.
  results: Type.Array(words, { minItems: 1 }),
  sources: Type.Array(Type.Object({ title: text(256), format: text(64), text: text(PATH_TEXT_LIMIT) }, strict), { maxItems: 8 }),
  artifacts: Type.Array(Type.Object({ title: text(140), summary: words, block }, strict), { maxItems: 8 }),
}, strict);
export type PathTemplate = Static<typeof PathTemplateSchema>;


const digest = Type.String({ pattern: '^[0-9a-f]{64}$' });
export const PathPreviewSchema = Type.Object({ digest, template: PathTemplateSchema }, strict);
export type PathPreview = Static<typeof PathPreviewSchema>;
const releaseState = Type.Union([Type.Literal('pending'), Type.Literal('published'), Type.Literal('rejected'), Type.Literal('withdrawn'), Type.Literal('superseded')]);
export const PathCardSchema = Type.Object({ ...description, releaseId: id, pathId: id, edition: pos,
  state: releaseState, createdAt: when, publishedAt: Type.Optional(when),
  concepts: pos, minutes: Type.Number({ minimum: 1 }), sourceCount: Type.Integer({ minimum: 0 }),
  exercises: Type.Integer({ minimum: 0 }), artifactCount: Type.Integer({ minimum: 0 }),
  mine: Type.Boolean(), reason: Type.Optional(text(600)),
}, strict);
export type PathCard = Static<typeof PathCardSchema>;
export const PathReleaseSchema = Type.Object({ card: PathCardSchema, template: PathTemplateSchema }, strict);
export type PathRelease = Static<typeof PathReleaseSchema>;
export const PathCopySchema = Type.Object({ projectId: id, topic: title, pathId: Type.Union([id, Type.Null()]), edition: pos,
  following: Type.Boolean(), latest: Type.Optional(Type.Object({ edition: pos, releaseId: id }, strict)) }, strict);
export type PathCopy = Static<typeof PathCopySchema>;
export const MarketplaceSchema = Type.Object({ catalog: Type.Array(PathCardSchema), mine: Type.Array(PathCardSchema),
  moderation: Type.Array(PathCardSchema), copies: Type.Array(PathCopySchema), canModerate: Type.Boolean() }, strict);
export type Marketplace = Static<typeof MarketplaceSchema>;
export const PublishPathRequestSchema = Type.Object({ commandId, selection: PathSelectionSchema, digest,
  rightsConfirmed: Type.Literal(true), allowPersonalCopies: Type.Literal(true) }, strict);
export type PublishPathRequest = Static<typeof PublishPathRequestSchema>;
export const DecidePathRequestSchema = Type.Union([
  Type.Object({ releaseId: id, action: Type.Literal('approve') }, strict),
  Type.Object({ releaseId: id, action: Type.Literal('withdraw') }, strict),
  Type.Object({ releaseId: id, action: Type.Literal('reject'), reason: text(600) }, strict),
]);
export type DecidePathRequest = Static<typeof DecidePathRequestSchema>;
export const AdoptPathRequestSchema = Type.Object({ commandId, releaseId: id, follow: Type.Boolean(), topic: title }, strict);
export type AdoptPathRequest = Static<typeof AdoptPathRequestSchema>;
export const FollowPathRequestSchema = Type.Object({ projectId: id, follow: Type.Boolean() }, strict);
export type FollowPathRequest = Static<typeof FollowPathRequestSchema>;
export const PathMaterialsSchema = Type.Object({
  title, byline: description.byline, edition: pos, links: extras.links, exercises: extras.exercises,
  artifacts: PathTemplateSchema.properties.artifacts,
}, strict);
export type PathMaterials = Static<typeof PathMaterialsSchema>;

export const PATH_GUIDE_TITLE = 'Guida di partenza';
const privateParameter = /token|secret|passw|pwd|sig(?:nature)?$|key|auth|credential|session|^code$|^state$|^x-(?:amz|goog)-/i;
/** A learner may open these destinations. Neither preview nor adoption fetches them. */
export function publicPathUrl(value: string): string | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !host.includes('.') || host.startsWith('[')
    || /^[0-9.]+$/.test(host) || /(?:^|\.)(?:localhost|local|internal|localdomain|home\.arpa)$/.test(host)) return null;
  const fragment = url.hash.slice(1).split('?').at(-1);
  const params = [...url.searchParams.keys(), ...new URLSearchParams(fragment).keys()];
  return params.some(name => privateParameter.test(name)) ? null : url.href;
}
