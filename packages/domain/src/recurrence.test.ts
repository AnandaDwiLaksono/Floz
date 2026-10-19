import { describe, expect, test } from 'vitest';
import {
  resolveFirstOccurrence,
  resolveNextOccurrence,
  resolveNextOccurrenceAfterUpdate,
  resolveOccurrenceDueAt,
  resolveSnapshotDueAt,
  validateExecutableRecurrence,
  validateGeneratedSchedule,
  type RecurrenceScheduleInput,
} from './recurrence.js';

const base = (overrides: Partial<RecurrenceScheduleInput> = {}): RecurrenceScheduleInput => ({
  frequency: 'MONTHLY', intervalValue: 1, timezone: 'Asia/Jakarta', startAt: new Date('2027-01-31T02:00:00Z'), ...overrides,
});

const sequence = (input: RecurrenceScheduleInput, count: number) => {
  const values = [resolveFirstOccurrence(input)];
  for (let i = 1; i < count; i += 1) values.push(resolveNextOccurrence({ ...input, latestGeneratedScheduledFor: values[i - 1] })!);
  return values.map((value) => value.toISOString());
};

describe('recurrence calculator', () => {
  test.each([
    ['UTC', '2026-10-18T01:00:00.000Z', '17:30', '2026-10-18T17:30:00.000Z'],
    ['Asia/Jakarta', '2026-10-17T18:00:00.000Z', '17:30:45', '2026-10-18T10:30:45.000Z'],
    ['UTC', '2026-10-18T01:00:00.000Z', null, null],
    ['Asia/Jakarta', '2026-10-17T18:00:00.000Z', undefined, null],
  ])('resolves occurrence-local deadline in %s (%s, %s)', (timezone, start, due, expected) => {
    expect(resolveOccurrenceDueAt(new Date(start), due, timezone)).toBe(expected);
  });
  test.each([
    ['UTC', '2026-10-18T09:00:00Z', 1, '2026-10-19T17:30:00.000Z'],
    ['Asia/Jakarta', '2026-10-17T18:00:00Z', 3, '2026-10-21T10:30:00.000Z'],
    ['UTC', '2026-12-31T09:00:00Z', 2, '2027-01-02T17:30:00.000Z'],
    ['Asia/Jakarta', '2028-02-28T18:00:00Z', 1, '2028-03-01T10:30:00.000Z'],
    ['America/New_York', '2027-03-13T14:00:00Z', 1, '2027-03-14T21:30:00.000Z'],
    ['America/New_York', '2027-11-06T13:00:00Z', 1, '2027-11-07T22:30:00.000Z'],
  ])('preserves calendar offset in %s (%s +%s)', (timezone, start, offset, expected) => {
    expect(resolveOccurrenceDueAt(new Date(start), '17:30', timezone, offset)).toBe(expected);
  });
  test.each([
    ['24:00', 0], ['17:60', 0], ['17:30:60', 0], ['', 0], ['bad', 0],
    ['17:30', -1], ['17:30', 1.5], ['17:30', null], ['17:30', '1'],
    [null, 1], ['08:00', 0],
  ])('rejects invalid deadline %s offset %s', (time, offset) => {
    expect(() => resolveOccurrenceDueAt(new Date('2026-10-18T09:00:00Z'), time, 'UTC', offset)).toThrow('VALIDATION_ERROR');
  });
  test('keeps deadlines empty with a zero or legacy offset', () => {
    expect(resolveOccurrenceDueAt(new Date('2026-10-18T09:00:00Z'), null, 'UTC', 0)).toBeNull();
  });
  test.each(['24:00', '17:60', '', 'bad', 17, undefined, null])('treats malformed legacy due_time %s without an offset as no deadline', (due_time) => {
    expect(resolveSnapshotDueAt(new Date('2026-10-18T09:00:00Z'), { due_time }, 'UTC')).toBeNull();
  });
  test('keeps valid legacy due_time without an offset', () => {
    expect(resolveSnapshotDueAt(new Date('2026-10-18T09:00:00Z'), { due_time: '17:30' }, 'UTC')).toBe('2026-10-18T17:30:00.000Z');
  });
  test.each([0, null, undefined, -1, '1'])('rejects malformed due_time with explicit offset %s', (due_day_offset) => {
    expect(() => resolveSnapshotDueAt(new Date('2026-10-18T09:00:00Z'), { due_time: '24:00', due_day_offset }, 'UTC')).toThrow('VALIDATION_ERROR');
  });
  test.each([null, undefined, -1, '1'])('rejects invalid explicit offset %s with valid due_time', (due_day_offset) => {
    expect(() => resolveSnapshotDueAt(new Date('2026-10-18T09:00:00Z'), { due_time: '17:30', due_day_offset }, 'UTC')).toThrow('VALIDATION_ERROR');
  });
  test('resolves valid early hours after DST without silently shifting the clock', () => {
    expect(resolveOccurrenceDueAt(new Date('2027-03-13T14:00:00Z'), '03:30', 'America/New_York', 1)).toBe('2027-03-14T07:30:00.000Z');
    expect(resolveOccurrenceDueAt(new Date('2027-11-06T13:00:00Z'), '02:30', 'America/New_York', 1)).toBe('2027-11-07T07:30:00.000Z');
  });
  test('rejects a nonexistent DST deadline rather than changing it', () => {
    expect(() => resolveOccurrenceDueAt(new Date('2027-03-13T14:00:00Z'), '02:30', 'America/New_York', 1)).toThrow('VALIDATION_ERROR');
  });
  test('monthly 31 falls back and returns to anchor', () => expect(sequence(base(), 3)).toEqual(['2027-01-31T02:00:00.000Z', '2027-02-28T02:00:00.000Z', '2027-03-31T02:00:00.000Z']));
  test('monthly fallback handles leap year', () => expect(sequence(base({ startAt: new Date('2028-01-31T02:00:00Z') }), 3)).toEqual(['2028-01-31T02:00:00.000Z', '2028-02-29T02:00:00.000Z', '2028-03-31T02:00:00.000Z']));
  test('march 31 falls back in april then returns in may', () => expect(sequence(base({ startAt: new Date('2027-03-31T02:00:00Z') }), 3)).toEqual(['2027-03-31T02:00:00.000Z', '2027-04-30T02:00:00.000Z', '2027-05-31T02:00:00.000Z']));
  test('monthly 30 falls back in february without drift', () => {
    expect(sequence(base({ startAt: new Date('2027-01-30T02:00:00Z') }), 3)).toEqual(['2027-01-30T02:00:00.000Z', '2027-02-28T02:00:00.000Z', '2027-03-30T02:00:00.000Z']);
    expect(sequence(base({ startAt: new Date('2028-01-30T02:00:00Z') }), 3)).toEqual(['2028-01-30T02:00:00.000Z', '2028-02-29T02:00:00.000Z', '2028-03-30T02:00:00.000Z']);
  });
  test('monthly interval preserves anchor', () => expect(sequence(base({ intervalValue: 2 }), 3)).toEqual(['2027-01-31T02:00:00.000Z', '2027-03-31T02:00:00.000Z', '2027-05-31T02:00:00.000Z']));
  test('daily and weekly preserve local anchors', () => {
    expect(sequence(base({ frequency: 'DAILY', startAt: new Date('2027-01-31T02:00:00Z') }), 2)).toEqual(['2027-01-31T02:00:00.000Z', '2027-02-01T02:00:00.000Z']);
    expect(sequence(base({ frequency: 'WEEKLY', intervalValue: 2, startAt: new Date('2027-01-06T02:00:00Z') }), 2)).toEqual(['2027-01-06T02:00:00.000Z', '2027-01-20T02:00:00.000Z']);
  });
  test('limits include first occurrence', () => expect(resolveNextOccurrence(base({ occurrenceLimit: 1, generatedCount: 1 }))).toBeNull());
  test('first occurrence equal to end has no next occurrence', () => expect(resolveNextOccurrence(base({ endAt: new Date('2027-01-31T02:00:00Z'), latestGeneratedScheduledFor: new Date('2027-01-31T02:00:00Z') }))).toBeNull());
  test('monthly interval fallback uses canonical anchor across short month', () => expect(sequence(base({ startAt: new Date('2027-12-31T02:00:00Z'), intervalValue: 2 }), 3)).toEqual(['2027-12-31T02:00:00.000Z', '2028-02-29T02:00:00.000Z', '2028-04-30T02:00:00.000Z']));
  test('end boundary is inclusive', () => expect(resolveNextOccurrence(base({ endAt: new Date('2027-02-28T02:00:00Z'), latestGeneratedScheduledFor: new Date('2027-01-31T02:00:00Z') }))?.toISOString()).toBe('2027-02-28T02:00:00.000Z'));
  test('end before first rejects', () => expect(() => resolveFirstOccurrence(base({ endAt: new Date('2027-01-30T02:00:00Z') }))).toThrow('VALIDATION_ERROR'));
  test('due time earlier than start rejects', () => expect(() => validateGeneratedSchedule(new Date('2027-01-01T10:00:00Z'), new Date('2027-01-01T09:00:00Z'))).toThrow('VALIDATION_ERROR'));
  test('custom and invalid intervals reject', () => {
    expect(() => validateExecutableRecurrence(base({ frequency: 'CUSTOM' }))).toThrow('UNSUPPORTED_RECURRENCE_RULE');
    expect(() => validateExecutableRecurrence(base({ intervalValue: 0 }))).toThrow('VALIDATION_ERROR');
  });
  test('updates are prospective without backfill or anchor drift', () => expect(resolveNextOccurrenceAfterUpdate({ ...base({ frequency: 'WEEKLY', startAt: new Date('2027-01-06T02:00:00Z') }), effectiveChangeTime: new Date('2027-03-10T10:00:00Z'), latestGeneratedScheduledFor: new Date('2027-03-01T09:00:00Z') })?.toISOString()).toBe('2027-03-17T02:00:00.000Z'));
  test('updates respect occurrence limits', () => expect(resolveNextOccurrenceAfterUpdate({ ...base({ occurrenceLimit: 2, generatedCount: 2 }), effectiveChangeTime: new Date('2027-02-01T00:00:00Z'), latestGeneratedScheduledFor: new Date('2027-01-31T02:00:00Z') })).toBeNull());
  test('prospective monthly update keeps canonical anchor after fallback', () => expect(resolveNextOccurrenceAfterUpdate({ ...base({ startAt: new Date('2027-01-31T02:00:00Z') }), effectiveChangeTime: new Date('2027-03-01T00:00:00Z'), latestGeneratedScheduledFor: new Date('2027-02-28T02:00:00Z') })?.toISOString()).toBe('2027-03-31T02:00:00.000Z'));
  test('long-running daily recurrence does not stop at an artificial cap', () => expect(resolveNextOccurrence({ ...base({ frequency: 'DAILY', startAt: new Date('2027-01-01T02:00:00Z') }), latestGeneratedScheduledFor: new Date('2055-01-01T02:00:00Z') })?.toISOString()).toBe('2055-01-02T02:00:00.000Z'));
  test('long-range daily lookup returns the next structural occurrence', () => expect(resolveNextOccurrence({ ...base({ frequency: 'DAILY', startAt: new Date('2027-01-01T02:00:00Z') }), latestGeneratedScheduledFor: new Date('2105-01-01T02:00:00Z') })?.toISOString()).toBe('2105-01-02T02:00:00.000Z'));
  test('daily fallback transition preserves the next local wall-clock occurrence', () => expect(resolveNextOccurrence({ ...base({ frequency: 'DAILY', timezone: 'America/New_York', startAt: new Date('2027-11-06T13:30:00Z') }), latestGeneratedScheduledFor: new Date('2027-11-07T14:30:00Z') })?.toISOString()).toBe('2027-11-08T14:30:00.000Z'));
});
