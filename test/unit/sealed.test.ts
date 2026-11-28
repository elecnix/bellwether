// Tier 1: the sealed format Bellwether shares with your-attention, and the
// four refusals a sealed value rests on. Nothing here touches a daemon.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SEALED_ALG, checkPublicKey, isSealed, keyId, newSealKeys, openSealed, sealValue } from '../../src/core/sealed.ts';

const VALUE = 'sk-not-a-real-value-0123456789';

test('a value sealed to a key opens only with that key', async () => {
  const mine = await newSealKeys();
  const theirs = await newSealKeys();
  const sealed = await sealValue(mine.publicKey, VALUE);
  assert.equal(sealed.alg, SEALED_ALG);
  assert.equal(await openSealed(mine.privateKey, sealed), VALUE);
  await assert.rejects(() => openSealed(theirs.privateKey, sealed), /operation|decrypt|data/i);
  // A value sealed to the wrong key fails before decryption too, by its kid.
  assert.notEqual(mine.kid, theirs.kid);
});

test('a sealed value carries no plaintext, in any of its four fields', async () => {
  const keys = await newSealKeys();
  const sealed = await sealValue(keys.publicKey, VALUE);
  const wire = JSON.stringify(sealed);
  assert.ok(!wire.includes(VALUE));
  // Two characters of base64 can fall out of random bytes; a whole word of 9 cannot.
  for (const part of VALUE.split('-')) assert.ok(part.length < 8 || !wire.includes(part), `the wire leaked ${part}`);
  assert.ok(Buffer.from(sealed.data, 'base64').length > 0);
});

test('the public key a record keeps has no private member, and is refused if it does', async () => {
  const keys = await newSealKeys();
  assert.deepEqual(Object.keys(keys.publicKey).sort(), ['e', 'kty', 'n']);
  assert.equal(checkPublicKey(keys.publicKey), undefined);
  assert.match(checkPublicKey({ ...keys.publicKey, d: 'secret' }) ?? '', /private member d/);
  assert.match(checkPublicKey({ kty: 'EC', crv: 'P-256' }) ?? '', /kty is not RSA/);
  assert.match(checkPublicKey('nope') ?? '', /not a JWK/);
});

test('a kid is the JWK thumbprint, the same for the same key and different for another', async () => {
  const keys = await newSealKeys();
  assert.equal(await keyId(keys.publicKey), keys.kid);
  assert.equal(await keyId({ e: keys.publicKey.e, kty: 'RSA', n: keys.publicKey.n }), keys.kid);
  const other = await newSealKeys();
  assert.notEqual(other.kid, keys.kid);
});

test('a value in another format is refused without being read', async () => {
  assert.equal(isSealed({ alg: 'RSA-OAEP', key: 'a', iv: 'b', data: 'c' }), false);
  assert.equal(isSealed({ alg: SEALED_ALG, key: 'a', iv: 'b' }), false);
  assert.equal(isSealed({ alg: SEALED_ALG, key: 'a', iv: 'b', data: 'not base64!' }), false);
  const keys = await newSealKeys();
  await assert.rejects(() => openSealed(keys.privateKey, { alg: 'RSA-OAEP', key: 'a', iv: 'b', data: 'c' }), /not in the RSA-OAEP-256\+A256GCM format/);
});
