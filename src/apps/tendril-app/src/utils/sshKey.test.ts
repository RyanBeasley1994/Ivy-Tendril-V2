import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { generateSshKey } from "./sshKey";

test("makes a key pair that OpenSSH itself accepts and that match each other", async () => {
  const key = await generateSshKey("tendril:test");
  const dir = mkdtempSync(join(tmpdir(), "sshkey-"));
  const file = join(dir, "id");
  writeFileSync(file, key.privateKey);
  chmodSync(file, 0o600);
  // ssh-keygen derives the public key from the private file: it must be the one we made.
  const derived = execFileSync("ssh-keygen", ["-y", "-f", file]).toString().trim();
  expect(derived.split(" ").slice(0, 2)).toEqual(key.publicKey.split(" ").slice(0, 2));
  expect(key.publicKey.endsWith(" tendril:test")).toBe(true);
  expect(key.privateKey.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----\n")).toBe(true);
});
