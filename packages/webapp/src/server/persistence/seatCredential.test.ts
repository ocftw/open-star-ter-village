import { acceptHashedCredentials, credentialKey, credentialMatches, hashCredential, isStoredCredential, storedCredential } from './seatCredential';
import { seatCredentialHash } from './seatsSql';

const plain = 'seat-credential-fixture';

describe('seat credential storage form', () => {
  it('stores plaintext as sha256:<seatCredentialHash> and leaves a stored value alone', () => {
    const stored = storedCredential(plain);
    expect(stored).toBe(`sha256:${seatCredentialHash(plain)}`);
    expect(isStoredCredential(stored)).toBe(true);
    expect(storedCredential(stored)).toBe(stored);
  });

  it('gives credentialKey the same result for both forms', () => {
    expect(credentialKey(plain)).toBe(seatCredentialHash(plain));
    expect(credentialKey(storedCredential(plain))).toBe(seatCredentialHash(plain));
  });

  it('always hashes what a user presented, so the stored hash is no credential', () => {
    const stored = storedCredential(plain);
    expect(credentialMatches(plain, stored)).toBe(true);
    expect(credentialMatches(stored, stored)).toBe(false);
    expect(credentialMatches(seatCredentialHash(plain), stored)).toBe(false);
    expect(hashCredential(stored)).not.toBe(stored);
    expect(credentialMatches(plain, plain)).toBe(true);
    expect(credentialMatches('other', stored)).toBe(false);
  });

  it('lets an Auth accept plaintext for a hashed seat and refuse the hash', async () => {
    const auth = {
      authenticateCredentials: ({ playerID, credentials, metadata }: { playerID: string; credentials?: string; metadata: { players: Record<string, { credentials?: string } | undefined> } }) =>
        Boolean(credentials) && metadata.players[playerID]?.credentials === credentials,
    };
    acceptHashedCredentials(auth);
    const stored = storedCredential(plain);
    const metadata = { players: { 0: { credentials: stored }, 1: { credentials: plain } } };
    expect(await auth.authenticateCredentials({ playerID: '0', credentials: plain, metadata })).toBe(true);
    expect(await auth.authenticateCredentials({ playerID: '0', credentials: stored, metadata })).toBe(false);
    expect(await auth.authenticateCredentials({ playerID: '0', credentials: '', metadata })).toBe(false);
    // A seat still holding plaintext (not restored yet) compares as before.
    expect(await auth.authenticateCredentials({ playerID: '1', credentials: plain, metadata })).toBe(true);
  });
});
