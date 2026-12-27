import { Type, type Static } from '@sinclair/typebox';

const closed = { additionalProperties: false } as const;
const text = (maxLength: number) => Type.String({ pattern: '\\S', maxLength });
const problem = { task: text(600), variable: text(100) };
const given = text(180);
const step = text(500);
const solved = Type.Object({ given, step, result: text(500) }, closed);

export const WorkedExampleSchema = Type.Object({ ...problem, worked: solved, completion: solved, independent: solved }, closed);
export type WorkedExample = Static<typeof WorkedExampleSchema>;

const cases = { situation: text(400), claim: text(240), caseA: text(300), caseB: text(300) };
export const ContrastExampleSchema = Type.Object({
  ...cases, counterexample: Type.Union([Type.Literal('A'), Type.Literal('B')]), rule: text(600),
}, closed);
export type ContrastExample = Static<typeof ContrastExampleSchema>;

const challenge = { situation: text(240), facts: text(700), decision: text(320) };
export const ChallengeExampleSchema = Type.Object({
  ...challenge, solution: text(600), connection: text(500), limit: text(400),
}, closed);
export type ChallengeExample = Static<typeof ChallengeExampleSchema>;
export type TutorExample = WorkedExample | ContrastExample | ChallengeExample;

export const ExampleViewSchema = Type.Union([
  Type.Object({ ...problem, phase: Type.Literal('completion'), completion: Type.Object({ given, step }, closed) }, closed),
  Type.Object({ ...problem, phase: Type.Literal('practice'), completion: solved, independent: Type.Object({ given }, closed) }, closed),
  Type.Object({ ...problem, phase: Type.Literal('review'), completion: solved, independent: solved }, closed),
  Type.Object({ ...cases, phase: Type.Literal('contrast') }, closed),
  Type.Object({ ...ContrastExampleSchema.properties, phase: Type.Literal('compared') }, closed),
  Type.Object({ ...challenge, phase: Type.Literal('challenge') }, closed),
  Type.Object({ ...ChallengeExampleSchema.properties, phase: Type.Literal('resolved') }, closed),
]);
export type ExampleView = Static<typeof ExampleViewSchema>;
