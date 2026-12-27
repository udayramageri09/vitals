const MINUTE_MS = 60_000;

/** How long after a check that changed something the site is checked again. */
const RECHECK_MS = 5000;
/** Failures further apart than this are not "in a row". */
const MAX_FAILURE_GAP_MS = 2 * MINUTE_MS;
/** An outage this soon after the last one ended means the site is flapping. */
const FLAPPING_WINDOW_MS = 30 * MINUTE_MS;
/** How long a flapping site must stay up before it counts as recovered. */
export const FLAPPING_RECOVERY_MS = 10 * MINUTE_MS;

/** The probe's reason for an address that it refuses to connect to. */
const BLOCKED = 'blocked_address';

export type Status = 'up' | 'suspect' | 'down' | 'recovering';

/** The parts of a check result that matter here. */
export interface Result {
  scheduledAt: Date;
  startedAt: Date;
  totalMs: number;
  ok: boolean;
  /** Null only when ok is true. */
  failureReason: string | null;
}

/** What is remembered about one monitor. */
export interface AlertState {
  status: Status;
  /**
   * When the first failure (suspect) or first success (recovering) started.
   * Null in the other two states.
   */
  since: Date | null;
  /** The reason of that first failure. Null unless suspect. */
  reason: string | null;
  /** The newest result that was applied. Older ones change nothing. */
  lastScheduledAt: Date | null;
  /** When the last incident ended. */
  lastClosedAt: Date | null;
  /** True if the current outage began soon after the last one. */
  flapping: boolean;
  /** True once a check has succeeded. */
  wasUp: boolean;
}

/** Each event is one change of an incident, and one message to the user. */
export type AlertEvent =
  | { type: 'opened'; openedAt: Date; cause: string; flapping: boolean }
  | { type: 'closed'; closedAt: Date };

export interface Step {
  state: AlertState;
  event: AlertEvent | null;
}

/** A monitor without results counts as up until a check says otherwise. */
export const INITIAL_STATE: Readonly<AlertState> = {
  status: 'up',
  since: null,
  reason: null,
  lastScheduledAt: null,
  lastClosedAt: null,
  flapping: false,
  wasUp: false,
};

/**
 * Applies one result. A result that is repeated, or older than the newest one
 * applied, returns the same state and no event.
 */
export function step(state: AlertState, result: Result): Step {
  const { lastScheduledAt } = state;
  if (lastScheduledAt && result.scheduledAt <= lastScheduledAt) {
    return { state, event: null };
  }
  const next = {
    ...state,
    lastScheduledAt: result.scheduledAt,
    wasUp: state.wasUp || result.ok,
  };
  if (result.ok) return applySuccess(next, result);
  // The site never worked, so this is a mistake in the setup, not an outage. An
  // incident that is open for another reason stays open.
  if (result.failureReason === BLOCKED && !next.wasUp) {
    return { state: next, event: null };
  }
  return applyFailure(next, result, result.failureReason ?? 'unknown');
}

/**
 * When to check again because of this result, or null if it didn't start a
 * possible change. It depends only on its input, so a job that runs twice asks
 * for the same run twice, and not for two.
 */
export function recheckAt(state: AlertState, result: Result): Date | null {
  const { status, since, lastScheduledAt, flapping } = state;
  const startedChange =
    (status === 'suspect' || status === 'recovering') &&
    isSameTime(lastScheduledAt, result.scheduledAt) &&
    isSameTime(since, result.startedAt);
  if (!startedChange) return null;

  const endedAt = result.startedAt.getTime() + result.totalMs;
  const at =
    status === 'recovering' && flapping
      ? Math.max(result.startedAt.getTime() + FLAPPING_RECOVERY_MS, endedAt)
      : endedAt + RECHECK_MS;
  // Normal runs use whole seconds. Two runs at the same time would share one
  // row, so one of the results would be lost.
  return new Date(at % 1000 === 0 ? at + 1 : at);
}

function applySuccess(state: AlertState, { startedAt }: Result): Step {
  switch (state.status) {
    case 'up':
      return { state, event: null };
    case 'suspect':
      // Only one failure, so nobody needs to know.
      return {
        state: { ...state, status: 'up', since: null, reason: null },
        event: null,
      };
    case 'down':
      return {
        state: { ...state, status: 'recovering', since: startedAt },
        event: null,
      };
    case 'recovering': {
      const closedAt = state.since ?? startedAt;
      const upMs = startedAt.getTime() - closedAt.getTime();
      if (state.flapping && upMs < FLAPPING_RECOVERY_MS) {
        return { state, event: null };
      }
      return {
        state: {
          ...state,
          status: 'up',
          since: null,
          lastClosedAt: closedAt,
          flapping: false,
        },
        event: { type: 'closed', closedAt },
      };
    }
  }
}

function applyFailure(
  state: AlertState,
  { startedAt }: Result,
  reason: string,
): Step {
  const suspect: Step = {
    state: { ...state, status: 'suspect', since: startedAt, reason },
    event: null,
  };
  switch (state.status) {
    case 'up':
      return suspect;
    case 'suspect': {
      const openedAt = state.since ?? startedAt;
      // Nobody knows how the site was in between, so start again.
      if (startedAt.getTime() - openedAt.getTime() > MAX_FAILURE_GAP_MS) {
        return suspect;
      }
      const flapping =
        state.lastClosedAt !== null &&
        openedAt.getTime() - state.lastClosedAt.getTime() < FLAPPING_WINDOW_MS;
      return {
        state: {
          ...state,
          status: 'down',
          since: null,
          reason: null,
          flapping,
        },
        event: {
          type: 'opened',
          openedAt,
          cause: state.reason ?? reason,
          flapping,
        },
      };
    }
    case 'down':
      return { state, event: null };
    case 'recovering':
      // Still the same outage, so there is no new message.
      return { state: { ...state, status: 'down', since: null }, event: null };
  }
}

function isSameTime(a: Date | null, b: Date): boolean {
  return a?.getTime() === b.getTime();
}
