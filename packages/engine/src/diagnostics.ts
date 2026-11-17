import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

export const DiagnosticMeasurementSchema = Type.Object({
  metric: Type.Union([
    Type.Literal('tutor.duration'), Type.Literal('tutor.first_token'),
    Type.Literal('provider.errors'), Type.Literal('provider.discards'),
    Type.Literal('worker.jobs'), Type.Literal('worker.errors'),
    Type.Literal('tokens.input'), Type.Literal('tokens.output'),
    Type.Literal('tokens.cache_read'), Type.Literal('tokens.cache_write'),
    Type.Literal('cost.usd'),
  ]),
  value: Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
}, { additionalProperties: false });

export type DiagnosticMeasurement = Static<typeof DiagnosticMeasurementSchema>;

/** No free-form fields, dimensions, model names, identifiers or exception messages. */
export function diagnosticMeasurement(input: unknown): DiagnosticMeasurement | null {
  if (!Value.Check(DiagnosticMeasurementSchema, input)) return null;
  return { metric: input.metric, value: input.value };
}
