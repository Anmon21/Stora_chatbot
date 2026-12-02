/** Exact words (after normalising) that stop or restart automated replies. Data only: edit here, not in logic. */
export const OPT_OUT_WORDS: readonly string[] = ['зогс', 'зогсоо', 'зогсоох', 'stop', 'unsubscribe'];
export const OPT_IN_WORDS: readonly string[] = ['эхлэх', 'start'];

/** Trim, lowercase, collapse spaces, strip punctuation (.,!?) around the text. */
const normalise = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim().replace(/^[.,!?\s]+|[.,!?\s]+$/g, '');

/** Whole-message match only: "зогсоол" (a parking lot) or "please stop" are not opt-outs. */
export const isOptOut = (text: string) => OPT_OUT_WORDS.includes(normalise(text));
export const isOptIn = (text: string) => OPT_IN_WORDS.includes(normalise(text));
