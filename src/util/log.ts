/**
 * Diagnostics. Inside VS Code they go to the "Sattest" output channel (Output
 * panel), which honours the user's log level; until activation sets that up,
 * and in tests and scripts, they go to the console.
 *
 * This module doesn't import `vscode`, so code that the inspect script loads
 * from out/ can log too.
 *
 * Never log a secret: an NWC connection string, a key, or a bunker token.
 */

export interface LogSink {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

let sink: LogSink = console;

/** Send log lines to `next`; `undefined` goes back to the console. */
export function setLogSink(next: LogSink | undefined): void {
  sink = next ?? console;
}

export const log: LogSink = {
  debug: (message, ...args) => sink.debug(message, ...args),
  info: (message, ...args) => sink.info(message, ...args),
  warn: (message, ...args) => sink.warn(message, ...args),
  error: (message, ...args) => sink.error(message, ...args),
};

/** Errors as text (stack included), so no channel turns one into `{}`. */
function plain(args: unknown[]): unknown[] {
  return args.map((a) => (a instanceof Error ? (a.stack ?? `${a.name}: ${a.message}`) : a));
}

/** A sink writing to a VS Code LogOutputChannel (or anything shaped like one). */
export function channelSink(channel: LogSink): LogSink {
  return {
    debug: (message, ...args) => channel.debug(message, ...plain(args)),
    info: (message, ...args) => channel.info(message, ...plain(args)),
    warn: (message, ...args) => channel.warn(message, ...plain(args)),
    error: (message, ...args) => channel.error(message, ...plain(args)),
  };
}
