/**
 * An Ed25519 SSH key pair made in the app itself, in the formats OpenSSH reads: the one-line public key
 * for `authorized_keys` and an unencrypted `OPENSSH PRIVATE KEY` file. Nothing leaves the app: the
 * operator saves the private key and pastes the public line onto the server by hand.
 */

const te = new TextEncoder();

const u32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
/** An SSH "string": a length, then the bytes. */
const str = (data: Uint8Array | string) => {
  const bytes = typeof data === "string" ? te.encode(data) : data;
  return concat(u32(bytes.length), bytes);
};
const base64 = (bytes: Uint8Array) => {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
};

export interface SshKeyPair {
  /** `ssh-ed25519 AAAA… comment`, one line. */
  publicKey: string;
  /** The `-----BEGIN OPENSSH PRIVATE KEY-----` file, with a trailing newline. */
  privateKey: string;
}

/** `comment` ends up in both files; keep it to letters, digits and `._:-`. */
export async function generateSshKey(comment: string): Promise<SshKeyPair> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" } as never, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  // PKCS#8 for Ed25519 is a 16-byte header followed by the 32-byte seed.
  const seed = pkcs8.slice(pkcs8.length - 32);
  if (pub.length !== 32 || seed.length !== 32) throw new Error("Unexpected Ed25519 key size");

  const blob = concat(str("ssh-ed25519"), str(pub));
  const check = crypto.getRandomValues(new Uint8Array(4));
  let body = concat(check, check, str("ssh-ed25519"), str(pub), str(concat(seed, pub)), str(comment));
  const pad = (8 - (body.length % 8)) % 8;
  body = concat(body, new Uint8Array(Array.from({ length: pad }, (_, i) => i + 1)));
  const file = concat(te.encode("openssh-key-v1\0"), str("none"), str("none"), str(""), u32(1), str(blob), str(body));
  const wrapped = base64(file).match(/.{1,70}/g)!.join("\n");
  return {
    publicKey: `ssh-ed25519 ${base64(blob)} ${comment}`,
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrapped}\n-----END OPENSSH PRIVATE KEY-----\n`,
  };
}
