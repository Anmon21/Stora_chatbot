import { describe, expect, it } from 'vitest';
import { isOptIn, isOptOut } from '../src/core/opt-out.js';
import { matchesHandoffKeyword } from '../src/core/keywords.js';

describe('isOptOut', () => {
  it.each(['зогс', 'Зогс', '  ЗОГС  ', 'зогсоо', 'зогсоох', 'stop', 'STOP', 'Stop!', 'unsubscribe', 'зогс.', '...зогс?!', 'зогс   '])('matches %j', (t) => expect(isOptOut(t)).toBe(true));
  it.each(['зогсоол', 'зогсоол хаана вэ', 'машины зогсоол', 'please stop', 'stop it now', 'bus stop', 'зогс гэж бичнэ', 'stopped', '', '   ', 'эхлэх'])('does not match %j', (t) => expect(isOptOut(t)).toBe(false));
});
describe('isOptIn', () => {
  it.each(['эхлэх', 'Эхлэх', ' START ', 'start.', 'эхлэх!'])('matches %j', (t) => expect(isOptIn(t)).toBe(true));
  it.each(['эхлэх үү', 'restart', 'starter', 'зогс', '', 'start now'])('does not match %j', (t) => expect(isOptIn(t)).toBe(false));
});
describe('deletion handoff keywords', () => {
  it.each(['устга', 'Delete my data', 'delete data please'])('%j hands off', (t) => expect(matchesHandoffKeyword(t)).not.toBeNull());
});
