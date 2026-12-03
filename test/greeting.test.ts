import { describe, expect, it } from 'vitest';
import { isGreeting } from '../src/core/greeting.js';

describe('isGreeting', () => {
  it.each(['Сайн байна уу', ' сайн уу! ', 'Hi', 'HELLO.', 'sain baina uu'])('%s is a greeting', (t) => expect(isGreeting(t)).toBe(true));
  it.each(['сайн байна уу захиалга хаана байна', 'hi, where is my order', 'сайн уу 99112233', 'ажилтан', ''])('%s is not', (t) => expect(isGreeting(t)).toBe(false));
});
