/** Whole-message greetings. Data only: edit here, not in logic. On a first message the welcome already greets, so no second greeting follows. */
export const GREETING_WORDS: readonly string[] = [
  'сайн уу', 'сайн байна уу', 'сайхан байна уу', 'мэнд', 'сайн',
  'sain uu', 'sain baina uu', 'sn uu', 'hi', 'hello', 'hey', 'hii', 'hi there',
];

const normalise = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim().replace(/^[.,!?\s]+|[.,!?\s]+$/g, '');

/** Exact match only: "сайн уу, захиалга хаана байна" is a question, not a greeting. */
export const isGreeting = (text: string) => GREETING_WORDS.includes(normalise(text));
