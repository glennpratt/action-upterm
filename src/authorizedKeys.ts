import {createHash} from 'crypto';

/** One key from the authorized-keys input, ready for upterm's authorized_keys file. */
export interface AuthorizedKey {
  /** The line to write: TYPE BASE64 [COMMENT]. */
  line: string;
  /** As ssh-keygen -lf prints it: SHA256:... */
  fingerprint: string;
  /** The key's comment, or '' for none. */
  comment: string;
}

// The public key types upterm's SSH library accepts as a guest's key.
const KEY_TYPES = new Set(['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com']);

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

// authorized_keys options, which a line may start with. upterm reads only the
// key and drops them, so a restriction such as expiry-time= or from= would look
// set and not be enforced.
const OPTION = /^(?:[a-z-]+=|restrict$|cert-authority$|no-[a-z-]+$|permit-[a-z-]+$|[a-z-]+,)/i;

/**
 * The authorized-keys input, one public key per line; blank lines and lines
 * starting with # are skipped. Returns an Error, rather than throwing, so the
 * caller decides when to fail, as knownHostsFor() does.
 *
 * The messages never repeat the input: a private key pasted by mistake must not
 * reach the log, so they give line numbers only.
 */
export function parseAuthorizedKeys(input: string): AuthorizedKey[] | Error {
  if (/PRIVATE KEY|PuTTY-User-Key-File/.test(input)) {
    return new Error('authorized-keys holds a private key. Give only the public key (the .pub file), and treat that private key as exposed: workflow inputs are visible in the run.');
  }

  const keys: AuthorizedKey[] = [];
  const lines = input.split(/\r?\n/);
  for (const [i, raw] of lines.entries()) {
    const text = raw.trim();
    if (!text || text.startsWith('#')) continue;
    const where = `authorized-keys line ${i + 1}`;

    const [type, data, ...rest] = text.split(/\s+/);
    if (!KEY_TYPES.has(type)) {
      if (OPTION.test(type)) {
        return new Error(`${where} starts with authorized_keys options, which are not supported: upterm ignores them, so a restriction such as expiry-time= would not be enforced. Give the key alone: TYPE BASE64 [COMMENT].`);
      }
      return new Error(`${where} is not an SSH public key: expected TYPE BASE64 [COMMENT], with TYPE one of ${[...KEY_TYPES].join(', ')}.`);
    }
    if (!data || !BASE64.test(data)) {
      return new Error(`${where} has no base64 key data after ${type}.`);
    }

    // The key blob starts with its own type, as a length-prefixed string: one
    // that doesn't match the line's type is corrupt or mislabelled.
    const blob = Buffer.from(data, 'base64');
    const length = blob.length >= 4 ? blob.readUInt32BE(0) : -1;
    if (length < 0 || 4 + length > blob.length || blob.subarray(4, 4 + length).toString('latin1') !== type) {
      return new Error(`${where} is not a valid ${type} key: its data does not start with the type it claims.`);
    }

    const comment = rest.join(' ');
    keys.push({
      line: comment ? `${type} ${data} ${comment}` : `${type} ${data}`,
      fingerprint: `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`,
      comment
    });
  }
  return keys;
}
