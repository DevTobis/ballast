/**
 * AES-256-GCM encryption for the HMAC secrets this API has to be able to read back. Both kinds sign
 * something, so they cannot be hashed; encrypting them with a key that lives only in the API's
 * environment keeps a leaked database dump from handing out working secrets.
 *
 * Despite the folder, webhooks are only one of its two users. Each has its own key:
 *
 * | Secret | Stored in | Key | Encrypted by | Decrypted by |
 * | --- | --- | --- | --- | --- |
 * | A webhook subscription's signing secret | `webhook_subscription.secret_ciphertext`, and `previous_secret_ciphertext` during a rotation | `WEBHOOK_SECRET_KEY` | `routes/webhooks.ts` | `webhooks/outbox.ts`, to sign each delivery |
 * | An institution API key's secret | `party_api_key.secret_ciphertext` | `API_KEY_SECRET_KEY` | `routes/api-keys.ts` | `apiKeys.ts`, to check a request's signature |
 *
 * A key is 32 bytes given as 64 hex characters (`openssl rand -hex 32`). The two are separate
 * settings; nothing requires them to differ, but they should, so that one leaking does not expose
 * the other kind of secret.
 *
 * **Stored format:** `iv.tag.ciphertext`, three base64 strings joined by dots.
 *
 * - `iv`: 12 random bytes, new for every encryption.
 * - `tag`: the 16-byte GCM authentication tag. `encryptSecret` always writes 16 bytes;
 *   `decryptSecret` does not itself require that length.
 * - `ciphertext`: the UTF-8 secret, encrypted; the same number of bytes as the secret.
 *
 * No additional authenticated data (AAD) is used, so a value is not bound to its row: a ciphertext
 * copied to another row of the same kind decrypts there.
 *
 * **Key rotation is not supported.** The format carries no key id or version, and only one key per
 * kind is configured. After changing a key, every secret of that kind fails to decrypt: webhook
 * subscriptions have to be deleted and created again, and API keys issued again.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const KEY_HEX = /^[0-9a-fA-F]{64}$/;

export function isValidSecretKey(keyHex: string): boolean {
  return KEY_HEX.test(keyHex);
}

/**
 * `keyName` is the env var the key came from. The box is shared by webhook secrets
 * (`WEBHOOK_SECRET_KEY`) and API key secrets (`API_KEY_SECRET_KEY`), so the error has to name
 * the caller's variable or it sends the operator to the wrong one.
 */
function keyBuffer(keyHex: string, keyName?: string): Buffer {
  if (!isValidSecretKey(keyHex)) {
    throw new Error(`${keyName ?? "secret box key"} must be 32 bytes as 64 hex characters`);
  }
  return Buffer.from(keyHex, "hex");
}

/** Returns `iv.tag.ciphertext`, each base64. */
export function encryptSecret(plaintext: string, keyHex: string, keyName?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBuffer(keyHex, keyName), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((b) => b.toString("base64")).join(".");
}

export function decryptSecret(boxed: string, keyHex: string, keyName?: string): string {
  const [iv, tag, ciphertext] = boxed.split(".").map((p) => Buffer.from(p, "base64"));
  if (!iv || !tag || !ciphertext) throw new Error("malformed webhook secret");
  const decipher = createDecipheriv("aes-256-gcm", keyBuffer(keyHex, keyName), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
