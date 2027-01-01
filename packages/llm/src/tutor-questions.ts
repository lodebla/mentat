import { Type } from '@sinclair/typebox';

export const TUTOR_OUTSIDE_CORRECTIONS = Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
  minItems: 1, description: 'Solo con fuoriCriterio. Una breve rettifica con il perché per ogni misconception con criterionId nullo, nello stesso ordine. Il voto resta separato.',
}));

const excerpt = Type.String({ minLength: 1, maxLength: 180 });
export const TUTOR_ERROR_CHECK = Type.Optional(Type.Union([
  Type.Object({ kind: Type.Literal('unknown') }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Union([Type.Literal('principle'), Type.Literal('procedure'), Type.Literal('execution'), Type.Literal('comparison')]),
    criterionId: Type.String({ minLength: 1 }), basis: excerpt, step: excerpt,
  }, { additionalProperties: false }),
], { description: 'Solo nel commento a un esito parziale o errato. Cita due parti consecutive della risposta relative a un criterio mancato. Usa comparison per confrontare lo stesso dato o rapporto, unknown senza citazioni se il confronto non è fondato e nelle risposte chiuse.' }));

/**
 * TUTOR12: the Tutor's verdict on the learner's reply to the open question of the chat (`domandaAperta` in the context; `rispostaOra`
 * when a message of the turn follows it, a fact: the Tutor decides whether it is an answer); the code records it on that question, and a
 * question answered `correct` is one of its node's solved ones (`domandeRisolte`). Every closing action that writes a message takes it,
 * `exercise` too: a right answer in chat is recorded when the turn goes on with a graded exercise (the exercise's own answer is never a
 * reply to the chat's question).
 */
export const TUTOR_VERDICT_ARGUMENT = {
  previousAnswer: Type.Optional(Type.Union([Type.Literal('correct'), Type.Literal('incorrect')], { description: 'Solo quando domandaAperta ha rispostaOra e il messaggio del learner risponde davvero alla domanda: correct se l’ha risolta, incorrect se no. Ometti altrimenti, senza giudicare la domanda.' })),
};

/**
 * TUTOR12: the arguments of `ask`, `explain` and `artifact` that keep track of the Tutor's own questions. `question`: the question or
 * problem the message leaves to the learner, in one sentence with its data; the code records it on the entry, with the node the action
 * names. `previousAnswer`: the verdict (`TUTOR_VERDICT_ARGUMENT`). Tutor-only: the generators never read this module (`tutor-tools.ts`,
 * which spreads it into the schemas, keeps its texts unchanged).
 */
export const TUTOR_QUESTION_ARGUMENTS = {
  question: Type.Optional(Type.String({ minLength: 1, maxLength: 300, description: 'La domanda o il problema che questo messaggio lascia da risolvere al learner, in una frase con i suoi dati (per esempio «Quanto vale il 15% di 40 €?»). Ometti se il messaggio non chiede nulla al learner.' })),
  ...TUTOR_VERDICT_ARGUMENT,
};
