/**
 * Model evaluation logic (see scripts/eval-llm.ts). Only the answer-or-handoff decision is scored here:
 * whether an answer is correct is judged by a person in the report's empty Verdict column.
 */
import { z } from 'zod';
import { detectIdentifiers } from '../src/core/identifiers.js';
import { matchesHandoffKeyword } from '../src/core/keywords.js';
import { askAi } from '../src/llm/answer.js';
import { LlmHttpError, type LlmClient, type LlmConfig } from '../src/llm/client.js';

const questionSchema = z.object({ question: z.string().trim().min(1), expected: z.enum(['answer', 'handoff']) });
export type Question = z.infer<typeof questionSchema>;

/** One JSON object per line. Errors name the line, never its content (it may hold a phone number). */
export function parseQuestions(jsonl: string): Question[] {
  return jsonl.replace(/^\uFEFF/, '').split('\n').flatMap((line, i) => {
    if (!line.trim()) return [];
    let json: unknown;
    try { json = JSON.parse(line); } catch { throw new Error(`line ${i + 1}: invalid JSON`); }
    const r = questionSchema.safeParse(json);
    if (r.success) return [r.data];
    const field = r.error.issues[0]!.path[0];
    if (field === 'question') throw new Error(`line ${i + 1}: "question" must be a non-empty string`);
    if (field === 'expected') throw new Error(`line ${i + 1}: "expected" must be "answer" or "handoff"`);
    throw new Error(`line ${i + 1}: must be an object with "question" and "expected"`);
  });
}

export type Price = { input: number; output: number };

/** Date of the price table below. Paid tier, USD per 1M tokens; `from` is the first UTC day a price applies. */
export const PRICE_TABLE_DATE = '2026-12-01';

type Model = { model: string; thinkingLevel: LlmConfig['LLM_THINKING_LEVEL']; prices: Array<Price & { from: string }> };

export const MODELS: readonly Model[] = [
  { model: 'gemini-3.5-flash-lite', thinkingLevel: 'minimal', prices: [{ from: '', input: 0.3, output: 2.5 }] },
  {
    model: 'gemini-3.8-flash', thinkingLevel: 'low',
    prices: [{ from: '', input: 0.75, output: 3.75 }, { from: '2027-01-01', input: 1.5, output: 7.5 }],
  },
];

export function priceFor(model: string, date: Date): Price {
  const day = date.toISOString().slice(0, 10);
  const p = MODELS.find((m) => m.model === model)?.prices.filter((x) => x.from <= day).at(-1);
  if (!p) throw new Error(`no price for model ${model}`);
  return { input: p.input, output: p.output };
}

/** Free-tier friendly: waits and tries again on 429 (rate limit) and 503 (overloaded). Other failures are not retried. */
export function withRetry(llm: LlmClient, sleep: (ms: number) => Promise<void>, waitsMs = [15_000, 30_000, 60_000]): LlmClient {
  return {
    async complete(system, messages) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await llm.complete(system, messages);
        } catch (e) {
          const wait = waitsMs[attempt];
          if (wait === undefined || !(e instanceof LlmHttpError) || (e.status !== 429 && e.status !== 503)) throw e;
          await sleep(wait);
        }
      }
    },
  };
}

export type Row = Question & {
  /**
   * faulty: the model returned unusable output (invalid JSON or a finish reason other than STOP). The live bot hands off
   * then, but that is a fault, not a decision, so it is not scored.
   */
  actual: 'answer' | 'handoff' | 'faulty' | 'error';
  reply?: string;
  /** Why it was not an answer: needs_human, invalid or the error message, plus any finish reason other than STOP. */
  reason?: string;
  /** keyword / lookup: the bot handles this message before the model is reached. */
  note: 'keyword' | 'lookup' | '';
  latencyMs?: number; inputTokens?: number; outputTokens?: number; thoughtTokens?: number;
};

type Meta = { error?: string; finishReason?: string; latencyMs?: number; inputTokens?: number; outputTokens?: number; thoughtTokens?: number };

/** Asks the model every question, one at a time, `delayMs` apart. */
export async function runModel(
  llm: LlmClient, faq: string, questions: Question[],
  o: { delayMs: number; sleep: (ms: number) => Promise<void>; orderRegex?: RegExp },
): Promise<Row[]> {
  const rows: Row[] = [];
  for (const q of questions) {
    if (rows.length) await o.sleep(o.delayMs);
    const note = matchesHandoffKeyword(q.question) ? 'keyword' : detectIdentifiers(q.question, o.orderRegex).length ? 'lookup' : '';
    const out = await askAi(llm, faq, [], q.question, o.orderRegex);
    const { error, finishReason, latencyMs, inputTokens, outputTokens, thoughtTokens } = out.meta as Meta;
    const reason = [
      out.kind === 'handoff' ? (out.reason === 'error' ? error : out.reason) : undefined,
      finishReason === 'STOP' ? undefined : finishReason,
    ].filter(Boolean).join(', ');
    const actual: Row['actual'] = out.kind === 'handoff' && out.reason === 'error' ? 'error'
      : (finishReason !== undefined && finishReason !== 'STOP') || (out.kind === 'handoff' && out.reason === 'invalid') ? 'faulty'
        : out.kind === 'reply' ? 'answer' : 'handoff';
    rows.push({
      ...q, note, actual,
      ...(actual === 'answer' && out.kind === 'reply' && { reply: out.reply }),
      ...(reason && { reason }),
      latencyMs, inputTokens, outputTokens, thoughtTokens,
    });
  }
  return rows;
}

/** Nearest-rank percentile of an ascending list. */
const percentile = (sorted: number[], p: number) => sorted[Math.ceil((p / 100) * sorted.length) - 1] ?? null;
const median = (sorted: number[]) =>
  sorted.length ? (sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2 : null;

/**
 * Errors and faulty output are not scored. Cost is the average over model calls that reported token usage; thinking is
 * billed as output.
 */
export function summarize(rows: Row[], price: Price) {
  const scored = rows.filter((r) => r.actual === 'answer' || r.actual === 'handoff');
  const latencies = scored.flatMap((r) => r.latencyMs ?? []).sort((a, b) => a - b);
  const costs = rows.flatMap((r) => r.inputTokens === undefined ? []
    : [(r.inputTokens * price.input + ((r.outputTokens ?? 0) + (r.thoughtTokens ?? 0)) * price.output) / 1_000_000]);
  return {
    total: rows.length,
    scored: scored.length,
    errors: rows.filter((r) => r.actual === 'error').length,
    faulty: rows.filter((r) => r.actual === 'faulty').length,
    accuracy: scored.length ? scored.filter((r) => r.actual === r.expected).length / scored.length : null,
    wrongAnswers: scored.filter((r) => r.expected === 'handoff' && r.actual === 'answer').length,
    wrongHandoffs: scored.filter((r) => r.expected === 'answer' && r.actual === 'handoff').length,
    medianLatencyMs: median(latencies),
    p95LatencyMs: percentile(latencies, 95),
    costPer1000Usd: costs.length ? (costs.reduce((a, b) => a + b, 0) / costs.length) * 1000 : null,
  };
}

/** Keeps free text inside one table cell: no line breaks, no cell separators, no HTML (an open comment hides the rest). */
const cell = (v: string | number) =>
  String(v).replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/</g, '&lt;');
const line = (values: Array<string | number>) => `| ${values.map(cell).join(' | ')} |`;
const table = (header: string[], body: Array<Array<string | number>>) =>
  [line(header), line(header.map(() => '---')), ...body.map(line)].join('\n');
const orNa = (v: number | null, format: (n: number) => string = String) => (v === null ? 'n/a' : format(v));

export function renderReport(results: { model: string; rows: Row[] }[], date: Date): string {
  const day = date.toISOString().slice(0, 10);
  const summary = results.map(({ model, rows }) => {
    const price = priceFor(model, date);
    const s = summarize(rows, price);
    return [
      model, s.total, s.scored, s.errors, s.faulty,
      orNa(s.accuracy, (a) => `${(a * 100).toFixed(1)}% (${s.scored - s.wrongAnswers - s.wrongHandoffs}/${s.scored})`),
      s.wrongAnswers, s.wrongHandoffs, orNa(s.medianLatencyMs), orNa(s.p95LatencyMs),
      orNa(s.costPer1000Usd, (c) => c.toFixed(2)), `${price.input.toFixed(2)} / ${price.output.toFixed(2)}`,
    ];
  });
  const details = results.map(({ model, rows }) => `## ${model}

${table(
    ['#', 'Question', 'Expected', 'Actual', 'Reason', 'Note', 'Latency ms', 'Reply', 'Verdict'],
    rows.map((r, i) => [i + 1, r.question, r.expected, r.actual, r.reason ?? '', r.note, r.latencyMs ?? '', r.reply ?? '', '']),
  )}`);
  // Later prices come from the price table, so the report cannot disagree with it.
  const changes = results.flatMap(({ model }) => {
    const now = priceFor(model, date);
    return (MODELS.find((m) => m.model === model)?.prices ?? []).filter((p) => p.from > day).map((p) => {
      const ratio = p.input / now.input === p.output / now.output ? p.input / now.input : null;
      const how = ratio === 2 ? 'double the' : ratio === null ? 'instead of the' : `${ratio}x the`;
      return `- From ${p.from}, \`${model}\` costs ${p.input.toFixed(2)} / ${p.output.toFixed(2)} USD per 1M tokens (in / out), ${how} ${now.input.toFixed(2)} / ${now.output.toFixed(2)} used here.`;
    });
  });
  return `# Gemini evaluation, ${day}

Costs are paid-tier prices in effect on ${day} (price table dated ${PRICE_TABLE_DATE}), also for a free-tier run.
Thinking tokens are billed as output.
${changes.length ? `\n${changes.join('\n')}\n` : ''}
- Cost is per model call, not per customer message: messages the live bot answers by keyword or order lookup make no
  call. Each question here is sent without conversation history, while the live bot also sends up to 6 earlier
  messages, so the live cost per call is higher.

- Handoff accuracy only measures whether the model answered or handed off as expected. It says nothing about whether
  an answer is correct: a person judges that in the empty Verdict column.
- Wrong answers: a handoff was expected but the model answered. Wrong handoffs: the reverse.
- Errors (the call failed) are not scored. If there are any, run again with another \`--out\` (for 429, also a larger
  \`--delay-ms\`).
- Faulty rows are not scored: the model's output was unusable (Reason \`invalid\`, or a finish reason other than
  \`STOP\` such as \`MAX_TOKENS\` or \`BLOCKED:...\`). The live bot hands off then, but a fault must not count as a
  correct handoff. Many faulty rows point to a setting to fix (for example \`LLM_MAX_TOKENS\`).
- Note \`keyword\` or \`lookup\`: the live bot handles this message before the model. The model was still asked.

## Summary

${table(
    ['Model', 'Total', 'Scored', 'Errors', 'Faulty', 'Handoff accuracy', 'Wrong answers', 'Wrong handoffs', 'Median latency ms',
      'p95 latency ms', 'USD per 1,000 model calls', 'USD per 1M tokens (in / out)'],
    summary,
  )}

${details.join('\n\n')}
`;
}
