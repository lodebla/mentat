import { Type, type Static } from '@sinclair/typebox';

export const WebContentTypeSchema = Type.Union([
  Type.Literal('video'), Type.Literal('article'), Type.Literal('guide'), Type.Literal('documentation'), Type.Literal('diagram'),
  Type.Literal('simulation'), Type.Literal('demo'), Type.Literal('paper'), Type.Literal('course'),
]);
export const WebResourceSchema = Type.Object({
  resourceId: Type.String({ format: 'uuid' }), url: Type.String({ pattern: '^https://', maxLength: 4096 }),
  title: Type.String({ minLength: 1, maxLength: 256 }), source: Type.String({ minLength: 1 }), contentType: WebContentTypeSchema,
  learningTarget: Type.String({ minLength: 1 }), reasonForSelection: Type.String({ minLength: 1 }),
  /** Seconds, when the result discloses a duration. */
  estimatedDuration: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]), language: Type.Union([Type.String(), Type.Null()]),
}, { additionalProperties: false });
export type WebResource = Static<typeof WebResourceSchema>;

export const WebSearchIssueSchema = Type.Union([Type.Literal('empty'), Type.Literal('unavailable'), Type.Literal('refused')]);
export type WebSearchIssue = Static<typeof WebSearchIssueSchema>;
export const ProjectWebSearchSchema = Type.Object({
  provider: Type.String({ pattern: '^https://', maxLength: 512 }), version: Type.Integer({ minimum: 0 }), enabled: Type.Boolean(),
}, { additionalProperties: false });
