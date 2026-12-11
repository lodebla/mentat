/**
 * The facts a Tutor turn received, read from the body of its request to a fake OpenAI-compatible provider: the user message that wraps the
 * turn's context in `<dati_non_attendibili>` (packages/llm/src/tutor-agent.ts). Tests assert on these facts, never on the prompt's words.
 */
export function tutorRequestContext(body: string): Record<string, unknown> {
  const messages = (JSON.parse(body) as { messages: { role: string; content: string | { text?: string }[] }[] }).messages;
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const text = typeof message.content === 'string' ? message.content : message.content.map((part) => part.text ?? '').join('');
    const wrapped = /^<dati_non_attendibili>\n([\s\S]*)\n<\/dati_non_attendibili>$/.exec(text);
    if (wrapped) return JSON.parse(wrapped[1]!) as Record<string, unknown>;
  }
  throw new Error('The request carries no Tutor context.');
}
