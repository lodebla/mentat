import { Type } from '@sinclair/typebox';

/**
 * TUTOR12: the arguments of `ask`, `explain` and `artifact` that keep track of the Tutor's own questions. `question`: the question or
 * problem the message leaves to the learner, in one sentence with its data; the code records it on the entry. `previousAnswer`: the
 * Tutor's verdict on the learner's reply to the open question of the chat (`domandaAperta` in the context); the code records it on that
 * question, and a question answered `correct` is one of the node's solved ones (`domandeRisolte`). Tutor-only: the generators never read
 * this module (`tutor-tools.ts`, which spreads it into the schemas, keeps its texts unchanged).
 */
export const TUTOR_QUESTION_ARGUMENTS = {
  question: Type.Optional(Type.String({ minLength: 1, maxLength: 300, description: 'La domanda o il problema che questo messaggio lascia da risolvere al learner, in una frase con i suoi dati (per esempio «Quanto vale il 15% di 40 €?»). Ometti se il messaggio non chiede nulla al learner.' })),
  previousAnswer: Type.Optional(Type.Union([Type.Literal('correct'), Type.Literal('incorrect')], { description: 'Solo quando il learner ha appena risposto alla domanda di domandaAperta: correct se l’ha risolta, incorrect se no. Ometti altrimenti.' })),
};

