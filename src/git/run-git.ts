import { execFile } from 'child_process';

/**
 * The one way Sattest runs git: asynchronously (never blocking the extension
 * host), with an argument array (never a shell string), a timeout and an
 * output cap.
 */

export const GIT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BUFFER = 4 * 1024 * 1024;

export class GitError extends Error {
  constructor(
    message: string,
    /** git's exit code, when it ran and failed. */
    public readonly exitCode?: number,
    /** True when git was killed for running past its timeout. */
    public readonly timedOut = false
  ) {
    super(message);
    this.name = 'GitError';
  }
}

/** Run git in `cwd` and resolve with trimmed stdout. Rejects with a GitError. */
export function runGit(
  cwd: string,
  args: string[],
  opts: { timeoutMs?: number; maxBuffer?: number } = {}
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'utf-8',
        timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(String(stdout).trim());
          return;
        }
        const timedOut = Boolean((error as { killed?: boolean }).killed);
        const code =
          typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : undefined;
        const message = timedOut
          ? 'git took too long to answer'
          : String(stderr ?? '').trim() || error.message;
        reject(new GitError(message, code, timedOut));
      }
    );
  });
}
