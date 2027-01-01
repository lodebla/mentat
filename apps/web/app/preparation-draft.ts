import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { UuidSchema, UuidV7Schema, type ConfirmRoadmapPatch, type ProjectSnapshot, type RequestRoadmapPatch, type TargetPerformance } from '@mentat/contract';

const text = Type.String({ maxLength: 5000 });
export const GoalDraftSchema = Type.Object({
  topic: Type.String({ maxLength: 100 }), expectedKnowledge: text, expectedCapabilities: text,
}, { additionalProperties: false });

const selection = Type.Object({
  version: Type.Integer({ minimum: 0 }),
  items: Type.Array(Type.Object({ id: UuidSchema, statement: text }, { additionalProperties: false })),
  commandId: Type.Optional(UuidV7Schema),
}, { additionalProperties: false });
export const PerformanceDraftSchema = Type.Object({
  selection: Type.Union([selection, Type.Null()]),
  answer: Type.Union([text, Type.Null()]),
}, { additionalProperties: false });
export type PerformanceDraft = Static<typeof PerformanceDraftSchema>;

export function readTabDraft<S extends TSchema>(key: string, schema: S): Static<S> | null {
  try {
    const stored = sessionStorage.getItem(key);
    if (!stored) return null;
    const value: unknown = JSON.parse(stored);
    return Value.Check(schema, value) ? value : null;
  } catch {
    return null;
  }
}

export function saveTabDraft(key: string, value: Static<typeof GoalDraftSchema> | PerformanceDraft | RequestRoadmapPatch | ConfirmRoadmapPatch | null): boolean {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function samePerformances(first: TargetPerformance[], second: TargetPerformance[]): boolean {
  return first.length === second.length && first.every(({ id, statement }, index) =>
    id === second[index]!.id && statement === second[index]!.statement);
}

export function performanceView(server: ProjectSnapshot['performances'], draft: PerformanceDraft['selection']) {
  const { version = 0, proposed = [], confirmed = [] } = server ?? {};
  if (!draft) return { state: 'current', items: confirmed.length ? confirmed : proposed } as const;
  if (version === draft.version) return { state: draft.commandId ? 'uncertain' : 'editing', items: draft.items } as const;
  if (version > draft.version && samePerformances(confirmed, draft.items)) return { state: 'settled', items: confirmed } as const;
  return { state: 'conflict', items: draft.items } as const;
}
