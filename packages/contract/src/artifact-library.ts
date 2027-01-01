import { Type, type Static } from '@sinclair/typebox';

const strict = { additionalProperties: false } as const;
const id = Type.String({ format: 'uuid' });
const version = Type.Integer({ minimum: 1 });
const label = Type.String({ minLength: 1 });
const count = Type.Integer({ minimum: 0 });
const level = Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]);
const language = Type.String({ pattern: '^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,3}$', maxLength: 30 });
const binding = { targetId: label, targetRevision: label };
const Binding = Type.Object(binding, strict);
const Target = Type.Object({ id: label, revision: label, conceptId: label, title: label, statement: label, level }, strict);
const Item = Type.Object({ id, version, fingerprint: Type.String({ pattern: '^[0-9a-f]{64}$' }), title: label, summary: label,
  type: label, language, level, target: label, concept: label, ownerProjectId: id, ownerProjectTitle: label,
  createdAt: Type.String({ format: 'date-time' }), uses: count, useful: count, available: Type.Boolean(),
  labOffline: Type.Optional(Type.Literal(true)), usedHere: Type.Optional(Type.Literal(true)),
  bindings: Type.Array(Binding), savedByMe: Type.Literal(true),
}, strict);
export const ArtifactLibraryViewSchema = Type.Object({ targets: Type.Array(Target), entries: Type.Array(Item) }, strict);
export const LibraryChangeSchema = Type.Union([
  Type.Object({ type: Type.Literal('save'), artifactId: id, artifactVersion: version, ...binding, confirmed: Type.Literal(true),
    title: Type.String({ minLength: 1, maxLength: 140, pattern: '\\S' }), language }, strict),
  Type.Object({ type: Type.Union([Type.Literal('link'),Type.Literal('unlink')]), id, version, ...binding }, strict),
  Type.Object({ type: Type.Literal('remove'), id, version }, strict),
  Type.Object({ type: Type.Literal('feedback'), id, version, useful: Type.Boolean() }, strict),
]);
export type LibraryTarget = Static<typeof Target>;
export type LibraryBinding = Static<typeof Binding>;
export type LibraryItem = Static<typeof Item>;
export type ArtifactLibraryView = Static<typeof ArtifactLibraryViewSchema>;
export type LibraryChange = Static<typeof LibraryChangeSchema>;
