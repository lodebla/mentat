/**
 * The draft keys of a chat on a node (ONECHAT, `mentat-tutor-draft:<session>:<node>`), and the key a draft had before ONECHAT, per session
 * only (`mentat-tutor-draft:<session>`). The old key is built from the session id, never cut from the new one: node ids may contain colons.
 */
export function draftKeys(sessionId: string, nodeId: string): { key: string; legacyKey: string } {
  return { key: `mentat-tutor-draft:${sessionId}:${nodeId}`, legacyKey: `mentat-tutor-draft:${sessionId}` };
}
