import { seatCredentialHash } from './seatsSql';

/**
 * Seat credentials are stored as `sha256:<hex>` in `matches.metadata`, never
 * in plaintext. The browser keeps the plaintext; an in-memory match that has
 * not been restored yet still holds it, a restored one holds the stored form.
 * `<hex>` is {@link seatCredentialHash}, the same value `match_seats` keeps in
 * `credential_hash`, and `osv_seat_credential_key` in SQL computes it too.
 */
const PREFIX = 'sha256:';
const STORED = /^sha256:[0-9a-f]{64}$/;

export const isStoredCredential = (value: unknown): value is string => typeof value === 'string' && STORED.test(value);

/** Hash a credential a user presented. Always hashes, even a string that already looks stored. */
export const hashCredential = (plain: string): string => PREFIX + seatCredentialHash(plain);

/** Plaintext becomes `sha256:<hex>`; an already stored value is returned as is. */
export const storedCredential = (value: string): string => (isStoredCredential(value) ? value : hashCredential(value));

/**
 * The `match_seats.credential_hash` value of a credential held in memory or in
 * `metadata` (plaintext or stored). Never use it on what a user sent: that
 * would accept the stored hash itself as a credential.
 */
export const credentialKey = (stored: string): string =>
  isStoredCredential(stored) ? stored.slice(PREFIX.length) : seatCredentialHash(stored);

/**
 * Does what a user presented belong to the credential in metadata? The
 * presented value is always plaintext. A seat without credentials admits no
 * presented one here (callers decide what an open seat means).
 */
export const credentialMatches = (presented: string | undefined, stored: string | undefined): boolean => {
  if (!presented || !stored) return presented === stored;
  return isStoredCredential(stored) ? hashCredential(presented) === stored : presented === stored;
};

interface AuthArgs {
  playerID: string;
  credentials?: string;
  metadata: { players: Record<string, { credentials?: string } | undefined> };
}

/**
 * Make an Auth instance accept a plaintext credential for a seat whose stored
 * credential is a hash. Wraps the method on the shared instance, so the lobby
 * routes and the socket Master (which hold the same object) all see it. What a
 * client sends is always hashed, so sending the stored hash itself fails.
 */
export function acceptHashedCredentials(auth: { authenticateCredentials(args: AuthArgs): boolean | Promise<boolean> }): void {
  const authenticate = auth.authenticateCredentials.bind(auth);
  auth.authenticateCredentials = (args) => {
    const stored = args.metadata?.players?.[args.playerID as never]?.credentials;
    if (!isStoredCredential(stored) || typeof args.credentials !== 'string' || !args.credentials) return authenticate(args);
    return authenticate({ ...args, credentials: hashCredential(args.credentials) });
  };
}
