export type ExecutableFrequency = 'DAILY' | 'WEEKLY' | 'MONTHLY';
export type RecurrenceFrequency = ExecutableFrequency | 'CUSTOM';

export interface RecurrenceScheduleInput {
  frequency: RecurrenceFrequency;
  intervalValue: number;
  timezone: string;
  startAt: Date;
  endAt?: Date | null;
  occurrenceLimit?: number | null;
  generatedCount?: number;
  anchorDay?: number | null;
  latestGeneratedScheduledFor?: Date | null;
}

export interface RecurrenceUpdateInput extends RecurrenceScheduleInput {
  effectiveChangeTime: Date;
  latestGeneratedScheduledFor: Date;
}

type LocalTime = { year: number; month: number; day: number; hour: number; minute: number; second: number; millisecond: number };

function parts(instant: Date, timezone: string): LocalTime {
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone: timezone, calendar: 'iso8601', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const values = Object.fromEntries(formatter.formatToParts(instant).map((part) => [part.type, Number(part.value)]));
  return { year: values.year, month: values.month, day: values.day, hour: values.hour, minute: values.minute, second: values.second, millisecond: instant.getUTCMilliseconds() };
}

function fromLocal(local: LocalTime, timezone: string): Date {
  const guess = new Date(Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second, local.millisecond));
  const localAtGuess = parts(guess, timezone);
  const offset = Date.UTC(localAtGuess.year, localAtGuess.month - 1, localAtGuess.day, localAtGuess.hour, localAtGuess.minute, localAtGuess.second, localAtGuess.millisecond) - guess.getTime();
  return new Date(guess.getTime() - offset);
}

function addDays(local: LocalTime, days: number): LocalTime {
  const next = new Date(Date.UTC(local.year, local.month - 1, local.day + days, local.hour, local.minute, local.second, local.millisecond));
  return { ...local, year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
}

function addMonths(local: LocalTime, months: number, anchorDay: number): LocalTime {
  const next = new Date(Date.UTC(local.year, local.month - 1 + months, 1));
  const year = next.getUTCFullYear();
  const month = next.getUTCMonth() + 1;
  const day = Math.min(anchorDay, new Date(Date.UTC(year, month, 0)).getUTCDate());
  return { ...local, year, month, day };
}

function isExecutable(frequency: RecurrenceFrequency): frequency is ExecutableFrequency {
  return frequency === 'DAILY' || frequency === 'WEEKLY' || frequency === 'MONTHLY';
}

export function validateExecutableRecurrence(input: RecurrenceScheduleInput): void {
  if (!isExecutable(input.frequency)) throw new Error('UNSUPPORTED_RECURRENCE_RULE');
  if (!Number.isInteger(input.intervalValue) || input.intervalValue <= 0) throw new Error('VALIDATION_ERROR');
  if (input.endAt && input.occurrenceLimit) throw new Error('VALIDATION_ERROR');
  if (input.occurrenceLimit != null && (!Number.isInteger(input.occurrenceLimit) || input.occurrenceLimit <= 0)) throw new Error('VALIDATION_ERROR');
  if (input.frequency === 'MONTHLY' && input.anchorDay != null && (!Number.isInteger(input.anchorDay) || input.anchorDay < 1 || input.anchorDay > 31)) throw new Error('VALIDATION_ERROR');
}

function occurrence(input: RecurrenceScheduleInput, index: number): Date {
  const local = parts(input.startAt, input.timezone);
  if (input.frequency === 'DAILY') return fromLocal(addDays(local, index * input.intervalValue), input.timezone);
  if (input.frequency === 'WEEKLY') return fromLocal(addDays(local, index * input.intervalValue * 7), input.timezone);
  return fromLocal(addMonths(local, index * input.intervalValue, input.anchorDay ?? local.day), input.timezone);
}

function passesEnd(input: RecurrenceScheduleInput, candidate: Date): boolean {
  return !input.endAt || candidate <= input.endAt;
}

function localDayNumber(value: LocalTime): number {
  return Date.UTC(value.year, value.month - 1, value.day) / 86400000;
}

function nextCandidate(input: RecurrenceScheduleInput, after: Date): Date | null {
  const local = parts(input.startAt, input.timezone);
  if (input.frequency === 'DAILY' || input.frequency === 'WEEKLY') {
    const stepDays = input.frequency === 'DAILY' ? input.intervalValue : input.intervalValue * 7;
    const deltaDays = Math.max(0, localDayNumber(parts(after, input.timezone)) - localDayNumber(local));
    let index = Math.max(1, Math.ceil(deltaDays / stepDays));
    let candidate = fromLocal(addDays(local, index * stepDays), input.timezone);
    if (candidate <= after) candidate = fromLocal(addDays(local, ++index * stepDays), input.timezone);
    return passesEnd(input, candidate) ? candidate : null;
  }
  const anchorDay = input.anchorDay ?? local.day;
  const monthStep = input.intervalValue;
  const elapsedMonths = Math.max(0, (parts(after, input.timezone).year - local.year) * 12 + parts(after, input.timezone).month - local.month);
  let index = Math.max(1, Math.ceil(elapsedMonths / monthStep));
  while (true) {
    const candidate = fromLocal(addMonths(local, index * monthStep, anchorDay), input.timezone);
    if (candidate > after) return passesEnd(input, candidate) ? candidate : null;
    index += 1;
  }
}

export function resolveFirstOccurrence(input: RecurrenceScheduleInput): Date {
  validateExecutableRecurrence(input);
  const first = occurrence(input, 0);
  if (!passesEnd(input, first)) throw new Error('VALIDATION_ERROR');
  return first;
}

export function resolveNextOccurrence(input: RecurrenceScheduleInput): Date | null {
  validateExecutableRecurrence(input);
  if (input.occurrenceLimit != null && (input.generatedCount ?? 0) >= input.occurrenceLimit) return null;
  return nextCandidate(input, input.latestGeneratedScheduledFor ?? input.startAt);
}

export function resolveNextOccurrenceAfterUpdate(input: RecurrenceUpdateInput): Date | null {
  validateExecutableRecurrence(input);
  if (input.occurrenceLimit != null && (input.generatedCount ?? 0) >= input.occurrenceLimit) return null;
  return nextCandidate(input, new Date(Math.max(input.effectiveChangeTime.getTime(), input.latestGeneratedScheduledFor.getTime())));
}

export function resolveOccurrenceDueAt(scheduledFor: Date, value: unknown, timezone: string, dayOffset: unknown = 0): string | null {
  if (typeof dayOffset !== 'number' || !Number.isSafeInteger(dayOffset) || dayOffset < 0) throw new Error('VALIDATION_ERROR');
  if (value == null) {
    if (dayOffset !== 0) throw new Error('VALIDATION_ERROR');
    return null;
  }
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value)) throw new Error('VALIDATION_ERROR');
  const [hour, minute, second = 0] = value.split(':').map(Number);
  const local = { ...addDays(parts(scheduledFor, timezone), dayOffset), hour, minute, second, millisecond: 0 };
  const stamp = (time: LocalTime) => Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second, time.millisecond);
  if (!Number.isFinite(stamp(local))) throw new Error('VALIDATION_ERROR');
  const initial = fromLocal(local, timezone);
  const due = new Date(initial.getTime() + stamp(local) - stamp(parts(initial, timezone)));
  if (stamp(parts(due, timezone)) !== stamp(local)) throw new Error('VALIDATION_ERROR');
  validateGeneratedSchedule(scheduledFor, due);
  return due.toISOString();
}

export function resolveSnapshotDueAt(scheduledFor: Date, snapshot: Record<string, unknown>, timezone: string): string | null {
  if (Object.prototype.hasOwnProperty.call(snapshot, 'due_day_offset')) {
    if (snapshot.due_day_offset === undefined) throw new Error('VALIDATION_ERROR');
    return resolveOccurrenceDueAt(scheduledFor, snapshot.due_time, timezone, snapshot.due_day_offset);
  }
  if (snapshot.due_time != null && (typeof snapshot.due_time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(snapshot.due_time))) return null;
  return resolveOccurrenceDueAt(scheduledFor, snapshot.due_time, timezone);
}

export function validateGeneratedSchedule(startAt: Date | null, dueAt: Date | null): void {
  if (startAt && dueAt && dueAt < startAt) throw new Error('VALIDATION_ERROR');
}
