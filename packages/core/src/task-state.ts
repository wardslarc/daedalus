export class NotImplementedError extends Error {
  override name = "NotImplementedError";
}

export type TaskStatus = "queued" | "running" | "check-failed" | "in-review" | "done";

export type TaskState = {
  status: TaskStatus;
  attempts: number;
};

export type TaskEvent =
  | { type: "start" }
  | { type: "check-passed" }
  | { type: "check-failed" }
  | { type: "approve" }
  | { type: "requeue" };

export type Transition = {
  state: TaskState;
  inbox: "failed_check" | null;
};

function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}

function invalidTransition(status: TaskStatus, event: TaskEvent): never {
  throw new Error(`Invalid task transition: cannot apply "${event.type}" in status "${status}"`);
}

/**
 * Computes the next task state and optional inbox notification for an event.
 */
export function transition(state: TaskState, event: TaskEvent): Transition {
  switch (state.status) {
    case "queued":
      switch (event.type) {
        case "start":
          return { state: { status: "running", attempts: 1 }, inbox: null };
        case "check-passed":
        case "check-failed":
        case "approve":
        case "requeue":
          return invalidTransition(state.status, event);
        default:
          return assertNever(event);
      }
    case "running":
      switch (event.type) {
        case "check-passed":
          return { state: { status: "in-review", attempts: state.attempts }, inbox: null };
        case "check-failed":
          if (state.attempts < 2) {
            return { state: { status: "running", attempts: state.attempts + 1 }, inbox: null };
          }
          return {
            state: { status: "check-failed", attempts: state.attempts },
            inbox: "failed_check",
          };
        case "start":
        case "approve":
        case "requeue":
          return invalidTransition(state.status, event);
        default:
          return assertNever(event);
      }
    case "check-failed":
      switch (event.type) {
        case "requeue":
          return { state: { status: "queued", attempts: 0 }, inbox: null };
        case "start":
        case "check-passed":
        case "check-failed":
        case "approve":
          return invalidTransition(state.status, event);
        default:
          return assertNever(event);
      }
    case "in-review":
      switch (event.type) {
        case "approve":
          return { state: { status: "done", attempts: state.attempts }, inbox: null };
        case "requeue":
          return { state: { status: "queued", attempts: 0 }, inbox: null };
        case "start":
        case "check-passed":
        case "check-failed":
          return invalidTransition(state.status, event);
        default:
          return assertNever(event);
      }
    case "done":
      switch (event.type) {
        case "start":
        case "check-passed":
        case "check-failed":
        case "approve":
        case "requeue":
          return invalidTransition(state.status, event);
        default:
          return assertNever(event);
      }
    default:
      return assertNever(state.status);
  }
}
