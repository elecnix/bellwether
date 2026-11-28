// A sealed value: one text sealed to an RSA public key, so only the holder of
// the private half can open it. Bellwether's format matches your-attention's
// sealed format byte for byte, so a source written for that inbox seals for a
// Bellwether child unchanged. Nothing here imports that project.
//
// A fresh AES-256-GCM key encrypts the value, and a 3072-bit RSA-OAEP key
// wraps that key. Web Crypto does all of it, so no dependency arrives with
// this file.
//
// The format leaves out associated data, a recipient id and a sender. Anyone
// with the public key can seal to it, and a value is unbound to a name, a
// card or a purpose. What binds a value is Bellwether's own record: the kid
// the request recorded, the one grant a request takes, and the key the
// child's adapter drops once it opens that grant.
export const SEALED_ALG = 'RSA-OAEP-256+A256GCM';

/** The modulus Bellwether makes for a request. It matches your-attention's `newSealKeys`. */
export const SEAL_KEY_BITS = 3072;

/** One sealed value, as it travels on the wire and as it sits on a record. */
export interface SealedValue {
  /** Always `SEALED_ALG`. A value in any other format is refused unread. */
  alg: string;
  /** Base64 of the AES key wrapped by RSA-OAEP. */
  key: string;
  /** Base64 of the 96-bit AES-GCM nonce. */
  iv: string;
  /** Base64 of the ciphertext, tag included. */
  data: string;
}

/** A recipient key pair, with the id its thumbprint gives it. */
export interface SealKeys {
  publicKey: JsonWebKey;
  privateKey: CryptoKey;
  kid: string;
}

function subtle(): SubtleCrypto {
  const webcrypto = (globalThis as { crypto?: Crypto }).crypto;
  if (!webcrypto?.subtle) throw new Error('this Node has no Web Crypto, so Bellwether cannot seal a value');
  return webcrypto.subtle;
}

function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString('base64');
}

function fromBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'base64'));
}

/** The private key's use, which only ever unwraps: it never encrypts anything. */
const RSA_PRIVATE_USE: KeyUsage[] = ['decrypt'];
const RSA_PUBLIC_USE: KeyUsage[] = ['encrypt'];

/** Make one recipient key pair for one request. The private half never leaves this process. */
export async function newSealKeys(): Promise<SealKeys> {
  const pair = await subtle().generateKey(
    { name: 'RSA-OAEP', modulusLength: SEAL_KEY_BITS, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    RSA_PRIVATE_USE,
  ) as CryptoKeyPair;
  const publicKey = await subtle().exportKey('jwk', pair.publicKey);
  // The exported JWK carries only n and e. Keep it to the public members, so a
  // record can never hold a private one.
  const clean: JsonWebKey = { kty: 'RSA', n: publicKey.n, e: publicKey.e };
  return { publicKey: clean, privateKey: pair.privateKey, kid: await keyId(clean) };
}

/**
 * The key's id: its JWK thumbprint, as RFC 7638 defines it. A kid names a key
 * without carrying it, so a record, a message and a log can say which key a
 * grant was sealed to without holding the key itself.
 */
export async function keyId(publicKey: JsonWebKey): Promise<string> {
  const canonical = JSON.stringify({ e: publicKey.e, kty: 'RSA', n: publicKey.n });
  const digest = await subtle().digest('SHA-256', new TextEncoder().encode(canonical));
  return toBase64(digest).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Why a value is not a usable RSA public key, or undefined when it is one.
 * A JWK that carries a private member is refused: a public key has no `d`.
 */
export function checkPublicKey(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return 'it is not a JWK object';
  const jwk = value as Record<string, unknown>;
  if (jwk['kty'] !== 'RSA') return 'its kty is not RSA';
  if (typeof jwk['n'] !== 'string' || !jwk['n']) return 'it has no modulus';
  if (typeof jwk['e'] !== 'string' || !jwk['e']) return 'it has no exponent';
  for (const secret of ['d', 'p', 'q', 'dp', 'dq', 'qi']) {
    if (jwk[secret] !== undefined) return `it carries the private member ${secret}`;
  }
  // The modulus of a 2048-bit key is 342 base64url characters; anything far
  // shorter cannot be a key this format uses.
  if (jwk['n'].length < 256) return 'its modulus is too short for an RSA-OAEP-256 key';
  return undefined;
}

/** Whether a value is a sealed value in this format, and the fields are base64. */
export function isSealed(value: unknown): value is SealedValue {
  if (typeof value !== 'object' || value === null) return false;
  const sealed = value as Record<string, unknown>;
  if (sealed['alg'] !== SEALED_ALG) return false;
  for (const field of ['key', 'iv', 'data']) {
    const text = sealed[field];
    if (typeof text !== 'string' || !text) return false;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return false;
  }
  return true;
}

/** Seal one value to a public key. Only the private half can open it. */
export async function sealValue(publicKey: JsonWebKey, text: string): Promise<SealedValue> {
  const refused = checkPublicKey(publicKey);
  if (refused) throw new Error(`this value cannot be sealed: ${refused}`);
  const wrapping = await subtle().importKey('jwk', { kty: 'RSA', n: publicKey.n, e: publicKey.e, alg: 'RSA-OAEP-256', ext: true }, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, RSA_PUBLIC_USE);
  const aes = await subtle().generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const iv = (globalThis as { crypto: Crypto }).crypto.getRandomValues(new Uint8Array(12));
  const data = await subtle().encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, aes, new TextEncoder().encode(text));
  const raw = await subtle().exportKey('raw', aes);
  const key = await subtle().encrypt({ name: 'RSA-OAEP' }, wrapping, raw as ArrayBuffer);
  return { alg: SEALED_ALG, key: toBase64(key), iv: toBase64(iv), data: toBase64(data) };
}

/**
 * Open a sealed value with the private half of the key it was sealed to. A
 * value sealed to another key fails here, and so does one in another format.
 */
export async function openSealed(privateKey: CryptoKey, sealed: SealedValue): Promise<string> {
  if (!isSealed(sealed)) throw new Error(`this value is not in the ${SEALED_ALG} format`);
  const raw = await subtle().decrypt({ name: 'RSA-OAEP' }, privateKey, fromBase64(sealed.key) as BufferSource);
  const aes = await subtle().importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt']);
  const plain = await subtle().decrypt({ name: 'AES-GCM', iv: fromBase64(sealed.iv) as BufferSource }, aes, fromBase64(sealed.data) as BufferSource);
  return new TextDecoder().decode(plain);
}
