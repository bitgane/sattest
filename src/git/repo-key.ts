import { hkdfSync } from 'crypto';

/**
 * Repository identity derivation, kept free of `vscode` and git so the
 * inspector script (`scripts/sattest-inspect.mjs`) uses exactly this code
 * instead of a copy. See `repo-identity.ts` for why the root commit is used.
 */

const HKDF_SALT = 'sattest:v1';

export interface RepoIdentity {
  /** Root commit the identity is derived from. Never published. */
  rootSha: string;
  /** Public scope id — the `r` tag on bounty and claim events. */
  repoId: string;
  /** 32-byte NIP-44 v2 conversation key for bounty content. */
  repoKey: Uint8Array;
}

/** Derive the public id and the content key from a root commit sha. */
export function deriveRepoIdentity(rootSha: string): RepoIdentity {
  const normalized = rootSha.trim().toLowerCase();
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(normalized)) {
    throw new Error('Root commit must be a 40- or 64-character hex object id');
  }
  const derive = (label: string) =>
    new Uint8Array(hkdfSync('sha256', normalized, HKDF_SALT, label, 32));
  return {
    rootSha: normalized,
    repoId: Buffer.from(derive('repo-id')).toString('hex'),
    repoKey: derive('repo-key'),
  };
}

/**
 * Pick the identifying root out of `git rev-list --max-parents=0 HEAD` output.
 * A history can have several roots (unrelated histories merged together); the
 * lexicographically smallest is chosen so every clone picks the same one.
 */
export function pickRootCommit(revListOutput: string): string | undefined {
  const roots = revListOutput
    .split('\n')
    .map((line) => line.trim().toLowerCase())
    .filter((line) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(line))
    .sort();
  return roots[0];
}
