import { AsyncLocalStorage } from "node:async_hooks";
import {
  type LogBindings,
  type Logger,
  logContext,
  normalizeLogArguments,
  redact,
  setLogger,
} from "@remit/logger";

type Level = "debug" | "info" | "warn" | "error";

type Fields = Record<string, unknown>;

const context = new AsyncLocalStorage<Fields>();

export const withLogContext = <T>(fields: Fields, run: () => T): T =>
  context.run({ ...fields }, run);

export const annotateLog = (fields: Fields): void => {
  const store = context.getStore();
  if (store !== undefined) Object.assign(store, fields);
};

const write = (level: Level, message: string, fields: Fields): void => {
  console[level](
    JSON.stringify(
      redact({
        level,
        message,
        time: new Date().toISOString(),
        ...context.getStore(),
        ...fields,
      }),
    ),
  );
};

export const log = {
  debug: (message: string, fields: Fields = {}): void => write("debug", message, fields),
  info: (message: string, fields: Fields = {}): void => write("info", message, fields),
  warn: (message: string, fields: Fields = {}): void => write("warn", message, fields),
  error: (message: string, fields: Fields = {}): void => write("error", message, fields),
};

export const currentCorrelationId = (): string => {
  const correlationId = context.getStore()?.correlationId;
  return typeof correlationId === "string" ? correlationId : crypto.randomUUID();
};

const answered = new AsyncLocalStorage<true>();

/** Runs a request whose start and end the Worker's `http.response` line records. */
export const underHttpResponse = <T>(run: () => T): T => answered.run(true, run);

// The lines `@remit/backend` writes at the start and end of a request, at the
// level it writes them. The request log test fails when a release renames one.
const LIFECYCLE_LINES: Partial<Record<Level, readonly string[]>> = {
  debug: ["Request received", "response"],
  info: ["Request completed"],
};

const repeatsHttpResponse = (level: Level, message: string): boolean =>
  answered.getStore() === true && LIFECYCLE_LINES[level]?.includes(message) === true;

const remitLogger = (bindings: Fields): Logger => {
  let own: Fields = { ...bindings };
  const at =
    (level: Level) =>
    (first: LogBindings | string, second?: LogBindings | string): void => {
      const [fields, message] = normalizeLogArguments(first, second);
      if (repeatsHttpResponse(level, message)) return;
      write(level, message, { ...own, ...logContext(), ...fields });
    };
  return {
    trace: at("debug"),
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    fatal: at("error"),
    child: (more) => remitLogger({ ...own, ...more }),
    setBindings: (more) => {
      own = { ...own, ...more };
    },
  };
};

export const installRemitLogger = (): void => setLogger(remitLogger({}));

interface QueueConsumeBase {
  readonly family: string;
  readonly type: string;
  readonly attempt: number;
  readonly durationMs: number;
}

interface QueueFailure {
  readonly errorKind: string;
  readonly error: string;
}

export type ConsumeReport =
  | { readonly outcome: "Acked"; readonly poolWaitMs: number; readonly d1Queries: number }
  | ({
      readonly outcome: "Retried";
      readonly poolWaitMs: number;
      readonly d1Queries: number;
    } & QueueFailure);

export type QueueConsume =
  | (QueueConsumeBase & ConsumeReport)
  | (QueueConsumeBase & { readonly outcome: "Unreachable" } & QueueFailure);

export const logQueueConsume = (record: QueueConsume): void => {
  if (record.outcome === "Acked") {
    log.info("queue message consumed", { event: "queue.consume", ...record });
    return;
  }
  log.error("queue message failed", { event: "queue.consume", ...record });
};

export type QueueDeadLetter =
  | {
      readonly id: string;
      readonly attempt: number;
      readonly family: string;
      readonly type: string;
      readonly tenantId: string;
      readonly correlationId: string;
    }
  | {
      readonly id: string;
      readonly attempt: number;
      readonly type: "Unreadable";
      readonly reason: string;
    };

export const logQueueDeadLetter = (record: QueueDeadLetter): void =>
  log.error("queue message dead-lettered", { event: "queue.dlq", ...record });
