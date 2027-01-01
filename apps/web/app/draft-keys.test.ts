import { describe, expect, it } from 'vitest';
import { draftKeys } from './draft-keys';

describe('draftKeys', () => {
  it('keeps a draft per chat and node, and finds the draft saved per session before ONECHAT even when the node id has colons', () => {
    const session = '0190a9a4-0000-7000-8000-000000000001';
    expect(draftKeys(session, 'sql:where').previousKey).toBe(`mentat-tutor-draft:${session}:sql:where`);
    expect(draftKeys(session, 'sql:where').legacyKey).toBe(`mentat-tutor-draft:${session}`);
    expect(draftKeys(session, 'sql').key).not.toBe(draftKeys(session, 'sql:where').key);
    expect(draftKeys(session, 'sql').legacyKey).toBe(draftKeys(session, 'sql:where').legacyKey);
  });
});
