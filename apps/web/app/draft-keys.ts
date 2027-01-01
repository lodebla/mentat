/** A versioned record keeps the draft and its citation together. Older keys contain arbitrary plain text, even valid JSON. */
export function draftKeys(sessionId: string, nodeId: string) {
  const legacyKey = `mentat-tutor-draft:${sessionId}`;
  return { key: `mentat-tutor-draft:v2:${sessionId}:${nodeId}`, previousKey: `${legacyKey}:${nodeId}`, legacyKey };
}
