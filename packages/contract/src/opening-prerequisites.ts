import { Type, type Static } from '@sinclair/typebox';

/** The declared states of a prerequisite for opening Mentat to other learners (I24): declared, never computed from metrics. */
export const OpeningPrerequisiteStateSchema = Type.Union([Type.Literal('non verificato'), Type.Literal('in verifica'), Type.Literal('verificato')]);

export const OpeningPrerequisiteSchema = Type.Object({
  name: Type.String(),
  state: OpeningPrerequisiteStateSchema,
  /** Material available in the repository: what the code does and what the tests check, never a verification. */
  evidence: Type.String(),
  /** The recorded verification: `YYYY-MM-DD, who, docs/evidence/<file>`, or empty. */
  verification: Type.String(),
  /** Why the declared state was not shown as written: a «verificato» without a recorded verification is read as «non verificato». */
  note: Type.Union([Type.String(), Type.Null()]),
}, { additionalProperties: false });

/** `GET /api/admin/opening-prerequisites` (administrator only): the declared list, or where it was looked for when it is missing. */
export const OpeningPrerequisitesReadingSchema = Type.Union([
  Type.Object({ available: Type.Literal(true), source: Type.String(), prerequisites: Type.Array(OpeningPrerequisiteSchema) }, { additionalProperties: false }),
  Type.Object({ available: Type.Literal(false), source: Type.String() }, { additionalProperties: false }),
]);

export type OpeningPrerequisiteState = Static<typeof OpeningPrerequisiteStateSchema>;
export type OpeningPrerequisite = Static<typeof OpeningPrerequisiteSchema>;
export type OpeningPrerequisitesReading = Static<typeof OpeningPrerequisitesReadingSchema>;
