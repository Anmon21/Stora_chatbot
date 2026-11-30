import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { escapeUnicode, verifyMetaSignature } from '../src/meta/signature.js';

const secret = 'test_secret';
const sign = (data: string | Buffer) => 'sha256=' + createHmac('sha256', secret).update(data).digest('hex');

describe('verifyMetaSignature', () => {
  const body = Buffer.from(JSON.stringify({ object: 'page', entry: [] }));
  it('accepts a valid signature', () => expect(verifyMetaSignature(secret, body, sign(body))).toBe(true));
  it('rejects a wrong signature', () => expect(verifyMetaSignature(secret, body, sign('x'))).toBe(false));
  it('rejects missing or malformed headers', () => {
    expect(verifyMetaSignature(secret, body, undefined)).toBe(false);
    expect(verifyMetaSignature(secret, body, 'sha1=abc')).toBe(false);
    expect(verifyMetaSignature(secret, body, 'sha256=')).toBe(false);
  });
  it('rejects a tampered body', () => expect(verifyMetaSignature(secret, Buffer.from('{"a":2}'), sign('{"a":1}'))).toBe(false));
  it('accepts the escaped-unicode signature for non-ASCII bodies', () => {
    const text = '{"text":"сайн байна уу"}';
    const raw = Buffer.from(text);
    expect(verifyMetaSignature(secret, raw, sign(escapeUnicode(text)))).toBe(true);
    expect(verifyMetaSignature(secret, raw, sign(raw))).toBe(true);
  });
});
