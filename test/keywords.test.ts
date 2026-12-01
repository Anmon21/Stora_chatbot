import { describe, expect, it } from 'vitest';
import { matchesHandoffKeyword } from '../src/core/keywords.js';

describe('matchesHandoffKeyword', () => {
  it('matches a Cyrillic stem inside a longer word', () => expect(matchesHandoffKeyword('Ажилтантай холбоорой')).toBe('ажилтан'));
  it('matches Latin spelling, any case', () => expect(matchesHandoffKeyword('AJILTAN bn uu')).toBe('ajiltan'));
  it('matches a two-word keyword across extra whitespace', () => expect(matchesHandoffKeyword('бараа алга  болсон')).toBe('алга болсон'));
  it('returns null for an ordinary question', () => expect(matchesHandoffKeyword('хэд хоног болно')).toBeNull());
  it('returns null for empty text', () => expect(matchesHandoffKeyword('')).toBeNull());
  it('uses a custom list when given', () => expect(matchesHandoffKeyword('hello', ['hell'])).toBe('hell'));
});
