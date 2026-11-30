import { describe, expect, it } from 'vitest';
import { detectIdentifiers } from '../src/core/identifiers.js';

const first = (t: string, re?: RegExp) => detectIdentifiers(t, re)[0];

describe('detectIdentifiers (spec 7.1)', () => {
  it.each([
    ['99112233', '99112233'],
    ['+976 9911 2233', '99112233'],
    ['976-9911-2233', '99112233'],
    ['сайн байна уу 9911 2233 бараа хаана явна', '99112233'],
    ['utas 99112233 zahialga haana', '99112233'],
    ['50000 99112233', '99112233'],
  ])('finds a phone in %j', (text, phone) => expect(first(text)).toEqual({ kind: 'phone', value: phone }));

  it.each(['50000 төгрөг', '1234567', '991122334', 'сайн байна уу'])('finds nothing in %j', (text) =>
    expect(detectIdentifiers(text)).toEqual([]));

  it('detects order numbers only when a pattern is configured', () => {
    // Without a pattern the 8 digits are read as a phone number (harmless: the lookup finds nothing).
    expect(first('SM-20264821 хаана вэ')).toEqual({ kind: 'phone', value: '20264821' });
    expect(first('SM-20264821 хаана вэ', /SM-\d{8}/)).toEqual({ kind: 'order', value: 'SM-20264821' });
  });
  it('returns identifiers in text order', () => {
    expect(detectIdentifiers('SM-20264821 эсвэл 99112233', /SM-\d{8}/).map((x) => x.kind)).toEqual(['order', 'phone']);
  });
  it('accepts a 991122334 that matches an order format', () => {
    expect(first('991122334', /(?<!\d)\d{9}(?!\d)/)).toEqual({ kind: 'order', value: '991122334' });
  });
});
