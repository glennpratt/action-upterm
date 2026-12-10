import {parseAuthorizedKeys} from './authorizedKeys';

// Throwaway keys, with the fingerprints ssh-keygen -lf printed for them.
const ED25519 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAy/GiQFcrTNnpzSUtTl12cyt37vfbvrEdKaf8ecax+X';
const ED25519_FP = 'SHA256:lU9WFexw0j6kEkGZX1gAa409ITCNKW9EE1S8F5zdOxY';
const RSA =
  'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC8ApAMCxCWCT65fQW0UGkn9Q+Jj1ntixE/ZCU5Yc5GICad9sLZV3ORlYH8hhRMgvyEalZ1vUuF0B1lm+aqZ39NFnRuDw+YdDId5Mkd3zoORAK+N7d+sVpVHS8GDn2laPJbwx7dIoMorhfrq+hCj7/6+UBINSR2oJ1K+NSo+NknmLpFLlyxlaHcyImaKgofLeD+C8K58ePqzJLgEP+vlgzcHu9vxwrRwJmJtGYelgRDIxbS8cb5ywmyZTe2OALnTCjBXSd0pFA8nPC/O2R2ajl4P1hSpNCAYZ5boi/oVh7zfBE0mUCtcfvSiR6yYap4dHI7tyzgcYDcfDavy5RknYNh';
const RSA_FP = 'SHA256:vlXq//Vsb0rqbj/yL2t+CMfittfLUEGpSl9DST9ym0k';
const ECDSA = 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBLPCAmk8VuRpPUqT4N6NJ9cNfmHXqidTYAO3R4iVHNqZJcwrJPmLl+Dj8sEmfsWAwMqebgO9feq8tHXrPT8/hck=';
const ECDSA_FP = 'SHA256:HUZaLekHCEBa77CFEkpcEaICi2z2Ls4ekOvSWczJAaw';

function errorOf(input: string): string {
  const result = parseAuthorizedKeys(input);
  if (!(result instanceof Error)) throw new Error(`expected an error, got ${JSON.stringify(result)}`);
  return result.message;
}

describe('parseAuthorizedKeys', () => {
  it('is empty for an empty input', () => {
    expect(parseAuthorizedKeys('')).toEqual([]);
    expect(parseAuthorizedKeys('\n  \n')).toEqual([]);
  });

  it('reads each key with its comment, and fingerprints it as ssh-keygen -lf does', () => {
    expect(parseAuthorizedKeys(`${ED25519} agent run 42\n${RSA}\n${ECDSA} e`)).toEqual([
      {line: `${ED25519} agent run 42`, fingerprint: ED25519_FP, comment: 'agent run 42'},
      {line: RSA, fingerprint: RSA_FP, comment: ''},
      {line: `${ECDSA} e`, fingerprint: ECDSA_FP, comment: 'e'}
    ]);
  });

  it('skips blank lines and # comments, takes CRLF, and trims', () => {
    const keys = parseAuthorizedKeys(`# the agent's key\r\n\r\n   ${ED25519}   x  \r\n`);
    expect(keys).toEqual([{line: `${ED25519} x`, fingerprint: ED25519_FP, comment: 'x'}]);
  });

  it.each([
    ['an OpenSSH private key', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----'],
    ['a PEM private key', `${ED25519}\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----`],
    ['a PuTTY key', 'PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none']
  ])('refuses %s without repeating it', (_label, input) => {
    const message = errorOf(input);
    expect(message).toContain('holds a private key');
    expect(message).not.toContain('b3BlbnNz');
    expect(message).not.toContain('MIIE');
  });

  it.each([['expiry-time="20261231" ' + ED25519], ['from="10.0.0.0/8" ' + ED25519], ['restrict ' + ED25519], ['no-pty,no-port-forwarding ' + ED25519], ['command="echo hi" ' + ED25519]])(
    'refuses options, which upterm would ignore: %s',
    input => {
      expect(errorOf(input)).toContain('line 1 starts with authorized_keys options');
    }
  );

  it('names the line, and not its content, for something that is not a key', () => {
    const message = errorOf(`${ED25519}\nnot-a-key b3BlbnNzaC1rZXk`);
    expect(message).toContain('authorized-keys line 2 is not an SSH public key');
    expect(message).not.toContain('b3BlbnNzaC1rZXk');
  });

  it('refuses a key type upterm does not take', () => {
    expect(errorOf('ssh-dss AAAAB3NzaC1kc3M=')).toContain('line 1 is not an SSH public key');
  });

  it('refuses a type with no key data, or data that is not base64', () => {
    expect(errorOf('ssh-ed25519')).toContain('has no base64 key data');
    expect(errorOf('ssh-ed25519 not*base64')).toContain('has no base64 key data');
  });

  it('refuses data that is not the type it claims', () => {
    expect(errorOf(`ssh-rsa ${ED25519.split(' ')[1]}`)).toContain('line 1 is not a valid ssh-rsa key');
    expect(errorOf('ssh-ed25519 AAAA')).toContain('is not a valid ssh-ed25519 key');
    expect(errorOf('ssh-ed25519 QQ==')).toContain('is not a valid ssh-ed25519 key');
  });
});
