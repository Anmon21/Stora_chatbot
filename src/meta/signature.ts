import { createHmac, timingSafeEqual } from 'node:crypto';

/** Messenger signs an escaped-unicode form of the body: non-ASCII chars become \uXXXX (lowercase hex). */
export function escapeUnicode(body: string): string {
  return body.replace(/[\u0080-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function hmacHex(secret: string, data: Buffer | string): string {
  return createHmac('sha256', secret).update(data).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Verifies X-Hub-Signature-256 ("sha256=<hex>") over the raw body. Constant-time. */
export function verifyMetaSignature(secret: string, rawBody: Buffer, header: string | undefined): boolean {
  if (!header || !header.startsWith('sha256=')) return false;
  const given = header.slice('sha256='.length).toLowerCase();
  if (safeEqualHex(hmacHex(secret, rawBody), given)) return true;
  // Fallback for the Messenger escaped-unicode caveat.
  const text = rawBody.toString('utf8');
  const escaped = escapeUnicode(text);
  return escaped !== text && safeEqualHex(hmacHex(secret, escaped), given);
}
