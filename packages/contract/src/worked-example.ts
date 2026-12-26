import { Type, type Static } from '@sinclair/typebox';

const closed = { additionalProperties: false } as const;
const text = (maxLength: number) => Type.String({ pattern: '\\S', maxLength });
const problem = { task: text(600), variable: text(100) };
const given = text(180);
const step = text(500);
const solved = Type.Object({ given, step, result: text(500) }, closed);

export const WorkedExampleSchema = Type.Object({ ...problem, worked: solved, completion: solved, independent: solved }, closed);
export type WorkedExample = Static<typeof WorkedExampleSchema>;

export const ExampleViewSchema = Type.Union([
  Type.Object({ ...problem, phase: Type.Literal('completion'), completion: Type.Object({ given, step }, closed) }, closed),
  Type.Object({ ...problem, phase: Type.Literal('practice'), completion: solved, independent: Type.Object({ given }, closed) }, closed),
  Type.Object({ ...problem, phase: Type.Literal('review'), completion: solved, independent: solved }, closed),
]);
export type ExampleView = Static<typeof ExampleViewSchema>;
