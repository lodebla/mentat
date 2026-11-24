import { describe, expect, it } from 'vitest';
import { ChartDataError } from './chart-data';
import { REFRESH_MESSAGES, refreshFailureMessage } from './artifact-data-refresh';

// FIXT22 F4: the learner reads why a refresh failed; an internal fault is never presented as the site not answering.
describe('refreshFailureMessage', () => {
  it('names the site only for failures of the download itself', () => {
    expect(refreshFailureMessage(new ChartDataError('unreachable', 'timeout'), 'download')).toBe(REFRESH_MESSAGES.unreachable);
    expect(refreshFailureMessage(new TypeError('fetch failed'), 'download')).toBe(REFRESH_MESSAGES.unreachable);
    expect(refreshFailureMessage(new ChartDataError('too_large', 'over 1 MB'), 'download')).toBe(REFRESH_MESSAGES.checks);
    expect(refreshFailureMessage(new ChartDataError('site_not_allowed', 'not listed'), 'download')).toBe(REFRESH_MESSAGES.site_not_allowed);
  });

  it('reports database or scheduling faults after the download as internal', () => {
    expect(refreshFailureMessage(new Error('connection terminated'), 'after_download')).toBe(REFRESH_MESSAGES.internal);
    expect(REFRESH_MESSAGES.internal).not.toBe(REFRESH_MESSAGES.unreachable);
  });
});
