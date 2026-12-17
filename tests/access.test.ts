import assert from 'node:assert/strict';
import { test } from 'vitest';
import { generateKeyPair, SignJWT } from 'jose';
import { accessPolicy } from '../server/access.js';

test('only signed morpho-ec-checker application tokens grant access', async () => {
  assert.equal(accessPolicy(undefined, undefined), undefined);
  assert.throws(() => accessPolicy('example', undefined));
  assert.throws(() => accessPolicy(undefined, 'example-app'));
  const hasAccess = accessPolicy('example', 'example-app')!;
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const getKey = async () => publicKey;
  const claims = {
    iss: 'https://example.cloudflareaccess.com',
    aud: ['example-app'],
    type: 'app',
    exp: Math.floor(Date.now() / 1000) + 60,
  };
  const sign = (changes = {}) =>
    new SignJWT({ ...claims, ...changes }).setProtectedHeader({ alg: 'RS256' }).sign(privateKey);

  const valid = await sign();
  assert.ok(await hasAccess(valid, getKey));
  assert.ok(!(await hasAccess(undefined, getKey)));
  assert.ok(!(await hasAccess(valid, async () => (await generateKeyPair('RS256')).publicKey)));
  for (const changes of [{ aud: ['other'] }, { iss: 'other' }, { type: 'meta' }, { exp: 1 }, { exp: undefined }]) {
    assert.ok(!(await hasAccess(await sign(changes), getKey)));
  }
});
