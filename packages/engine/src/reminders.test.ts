import { describe, expect, it } from 'vitest';
import { decideReminder, reminderMessage, type ReminderInput } from './reminders';

const at = (iso: string) => new Date(iso);
const base: ReminderInput = {
  accountActive: true,
  optedIn: true,
  channel: 'email',
  availableChannels: { email: true, push: true },
  localTime: '18:30',
  timeZone: 'Europe/Rome',
  dueReviewCount: 4,
  sentAt: [],
  inFlightAt: [],
  lastFailedAt: undefined,
  lastStudyActivityAt: undefined,
};
// 18:30 in Rome on 2026-11-12 (CET, UTC+1) is 17:30Z.
const due = at('2026-11-12T17:30:00Z');

describe('decideReminder', () => {
  it('sends on the chosen channel at the chosen local time when reviews are due', () => {
    expect(decideReminder(base, due)).toEqual({ send: true, channel: 'email', localDate: '2026-11-12' });
    expect(decideReminder({ ...base, channel: 'push' }, due)).toMatchObject({ send: true, channel: 'push' });
  });

  it('waits for the chosen time in the learner’s time zone, across daylight saving', () => {
    expect(decideReminder(base, at('2026-11-12T17:29:00Z'))).toEqual({ send: false, reason: 'before_chosen_time' });
    // In July Rome is UTC+2: 18:30 local is 16:30Z.
    expect(decideReminder(base, at('2026-07-10T16:29:00Z'))).toEqual({ send: false, reason: 'before_chosen_time' });
    expect(decideReminder(base, at('2026-07-10T16:30:00Z'))).toMatchObject({ send: true, localDate: '2026-07-10' });
    expect(decideReminder({ ...base, timeZone: 'America/Los_Angeles' }, due)).toEqual({ send: false, reason: 'before_chosen_time' });
  });

  it('counts a zone the runtime does not know as UTC instead of failing every check (TZ)', () => {
    // 18:30 UTC: due in UTC, not yet at 17:30Z, whatever the stored name.
    expect(decideReminder({ ...base, timeZone: 'Not/AZone' }, at('2026-11-12T18:29:00Z'))).toEqual({ send: false, reason: 'before_chosen_time' });
    expect(decideReminder({ ...base, timeZone: 'Not/AZone' }, at('2026-11-12T18:30:00Z'))).toEqual({ send: true, channel: 'email', localDate: '2026-11-12' });
  });

  it.each<[Partial<ReminderInput>, string]>([
    [{ accountActive: false }, 'account_inactive'],
    [{ optedIn: false }, 'not_opted_in'],
    [{ channel: undefined }, 'no_channel'],
    [{ dueReviewCount: 0 }, 'nothing_due'],
  ])('does not send with %j', (change, reason) => {
    expect(decideReminder({ ...base, ...change }, due)).toEqual({ send: false, reason });
  });

  it('never falls back to the channel the learner did not choose', () => {
    expect(decideReminder({ ...base, availableChannels: { email: false, push: true } }, due)).toEqual({ send: false, reason: 'channel_unavailable' });
    expect(decideReminder({ ...base, channel: 'push', availableChannels: { email: false, push: true } }, due)).toMatchObject({ send: true, channel: 'push' });
  });

  it('sends at most once per local day', () => {
    const sentThisMorning = { ...base, localTime: '08:00', sentAt: [at('2026-11-12T07:00:00Z')] };
    expect(decideReminder(sentThisMorning, due)).toEqual({ send: false, reason: 'already_sent_today' });
    // 23:30Z on the 11th is already the 12th in Rome.
    expect(decideReminder({ ...base, sentAt: [at('2026-11-11T23:30:00Z')] }, due)).toEqual({ send: false, reason: 'already_sent_today' });
    expect(decideReminder({ ...base, sentAt: [at('2026-11-11T22:30:00Z')] }, due)).toMatchObject({ send: true });
  });

  it('stops after three reminders without study and resumes only after effective study activity', () => {
    const three = [at('2026-11-09T17:30:00Z'), at('2026-11-10T17:30:00Z'), at('2026-11-11T17:30:00Z')];
    expect(decideReminder({ ...base, sentAt: three.slice(0, 2) }, due)).toMatchObject({ send: true });
    expect(decideReminder({ ...base, sentAt: three }, due)).toEqual({ send: false, reason: 'stopped_until_study' });
    // Study before the last send does not answer it.
    expect(decideReminder({ ...base, sentAt: three, lastStudyActivityAt: at('2026-11-08T10:00:00Z') }, due)).toEqual({ send: false, reason: 'stopped_until_study' });
    expect(decideReminder({ ...base, sentAt: three, lastStudyActivityAt: at('2026-11-10T20:00:00Z') }, due)).toMatchObject({ send: true });
    expect(decideReminder({ ...base, sentAt: three, lastStudyActivityAt: at('2026-11-12T09:00:00Z') }, due)).toMatchObject({ send: true });
  });

  it('counts a reminder whose outcome is unknown for the day, never as unanswered', () => {
    const two = [at('2026-11-09T17:30:00Z'), at('2026-11-10T17:30:00Z')];
    expect(decideReminder({ ...base, sentAt: two, inFlightAt: [at('2026-11-11T17:30:00Z')] }, due)).toMatchObject({ send: true });
    expect(decideReminder({ ...base, inFlightAt: [at('2026-11-12T17:00:00Z')] }, due)).toEqual({ send: false, reason: 'already_sent_today' });
  });

  it('waits the configured minutes after a handover that certainly failed before trying again', () => {
    const failed = { ...base, lastFailedAt: at('2026-11-12T17:30:00Z') };
    expect(decideReminder(failed, at('2026-11-12T17:44:59Z'))).toEqual({ send: false, reason: 'retry_later' });
    expect(decideReminder(failed, at('2026-11-12T17:45:00Z'))).toMatchObject({ send: true });
    expect(decideReminder(failed, at('2026-11-12T17:35:00Z'), { maxPerDay: 1, stopAfterUnanswered: 3, retryAfterFailureMinutes: 5 })).toMatchObject({ send: true });
  });

  it('honours configured limits and rejects a malformed time', () => {
    const one = [at('2026-11-11T17:30:00Z')];
    expect(decideReminder({ ...base, sentAt: one }, due, { maxPerDay: 1, stopAfterUnanswered: 1, retryAfterFailureMinutes: 15 })).toEqual({ send: false, reason: 'stopped_until_study' });
    expect(() => decideReminder({ ...base, localTime: '25:00' }, due)).toThrow(RangeError);
  });
});

describe('reminderMessage', () => {
  it('repeats the «se… allora» plan when there is one, without points, streaks or counts', () => {
    const withPlan = reminderMessage({ returnPlan: 'Quando finisco il caffè del mattino, faccio le review', appUrl: 'https://mentat.example.test' });
    expect(withPlan.text).toContain('Quando finisco il caffè del mattino, faccio le review');
    expect(withPlan.text).toContain('https://mentat.example.test');
    const withoutPlan = reminderMessage({ returnPlan: null, appUrl: null });
    expect(withoutPlan.text).not.toContain('piano');
    for (const message of [withPlan, withoutPlan]) {
      const all = `${message.subject}\n${message.text}`;
      expect(all).not.toMatch(/streak|\bpunti\b|\bpunteggio\b|arretrat/i);
      expect(all.replace('https://mentat.example.test', '')).not.toMatch(/\d/);
    }
  });
});
