import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve as absolute } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MODELS, parseQuestions, priceFor, renderReport, runModel, summarize, withRetry, type Question, type Row } from '../scripts/eval-lib.js';
import { LlmHttpError, type LlmClient, type LlmMessage, type LlmResult } from '../src/llm/client.js';

const result = (text: string, extra: Partial<LlmResult> = {}): LlmResult => ({ text, model: 'm1', latencyMs: 10, finishReason: 'STOP', ...extra });
const say = (reply: string, needsHuman = false) => JSON.stringify({ reply, needs_human: needsHuman });

/** Fake client: each call takes the next step (an Error is thrown); the last step repeats. */
const scripted = (...steps: Array<LlmResult | Error>) => {
  const calls: LlmMessage[][] = [];
  const client: LlmClient = {
    async complete(_system, messages) {
      calls.push(messages);
      const step = steps[Math.min(calls.length, steps.length) - 1]!;
      if (step instanceof Error) throw step;
      return step;
    },
  };
  return { client, calls };
};
const noSleep = async () => {};
const q = (question: string, expected: Question['expected'] = 'answer'): Question => ({ question, expected });
const run = (client: LlmClient, questions: Question[], orderRegex?: RegExp) => runModel(client, 'faq', questions, { delayMs: 0, sleep: noSleep, orderRegex });
const row = (over: Partial<Row>): Row => ({ question: 'q', expected: 'answer', actual: 'answer', note: '', ...over });
const price = { input: 0.3, output: 2.5 };

describe('parseQuestions', () => {
  const a = '{"question":"a?","expected":"answer"}';
  const b = '{"question":"b?","expected":"handoff"}';

  it('reads one question per line, skipping blank lines and CRLF endings', () => {
    expect(parseQuestions(`\n${a}\r\n   \r\n${b}\n\n`)).toEqual([q('a?'), q('b?', 'handoff')]);
  });
  it('accepts a BOM', () => expect(parseQuestions(`﻿${a}\n`)).toEqual([q('a?')]));
  it('names the line number for bad JSON, counting blank lines', () => expect(() => parseQuestions(`${a}\n\n{nope`)).toThrow(/line 3.*JSON/));
  it.each(['{"expected":"answer"}', '{"question":"  ","expected":"answer"}', '{"question":5,"expected":"answer"}'])('rejects a missing question: %s', (line) => {
    expect(() => parseQuestions(`${a}\n${line}`)).toThrow(/line 2.*question/);
  });
  it.each(['{"question":"x","expected":"maybe"}', '{"question":"x"}'])('rejects another expected value: %s', (line) => {
    expect(() => parseQuestions(line)).toThrow(/line 1.*expected/);
  });
  it('rejects a line that is not an object', () => expect(() => parseQuestions('null')).toThrow(/line 1/));
  it('parses the example file: 5 lines, each marked fictional, with both outcomes', async () => {
    const example = parseQuestions(await readFile('eval/questions.example.jsonl', 'utf8'));
    expect(example).toHaveLength(5);
    expect(example.every((e) => e.question.startsWith('Fictional example:'))).toBe(true);
    expect(new Set(example.map((e) => e.expected))).toEqual(new Set(['answer', 'handoff']));
  });
});

describe('prices', () => {
  it('compares the two models at their lowest usable thinking level', () => {
    expect(MODELS.map((m) => [m.model, m.thinkingLevel])).toEqual([['gemini-3.5-flash-lite', 'minimal'], ['gemini-3.8-flash', 'low']]);
  });
  it('doubles the gemini-3.8-flash price on 2027-01-01', () => {
    expect(priceFor('gemini-3.8-flash', new Date('2026-12-31T23:59:59Z'))).toEqual({ input: 0.75, output: 3.75 });
    expect(priceFor('gemini-3.8-flash', new Date('2027-01-01T00:00:00Z'))).toEqual({ input: 1.5, output: 7.5 });
  });
  it('keeps the gemini-3.5-flash-lite price', () => {
    for (const d of ['2026-12-01', '2027-06-01']) expect(priceFor('gemini-3.5-flash-lite', new Date(d))).toEqual(price);
  });
  it('throws for a model without a price', () => expect(() => priceFor('other-model', new Date())).toThrow(/other-model/));
});

describe('withRetry', () => {
  const ok = result(say('a'));
  const go = (llm: LlmClient) => llm.complete('s', []);

  it.each([429, 503])('retries %i after waiting', async (status) => {
    const { client, calls } = scripted(new LlmHttpError(status), ok);
    const sleep = vi.fn(noSleep);
    await expect(go(withRetry(client, sleep))).resolves.toEqual(ok);
    expect(calls).toHaveLength(2);
    expect(sleep.mock.calls).toEqual([[15_000]]);
  });
  it.each([new LlmHttpError(400), new Error('timeout')])('does not retry %s', async (error) => {
    const { client, calls } = scripted(error, ok);
    const sleep = vi.fn(noSleep);
    await expect(go(withRetry(client, sleep))).rejects.toBe(error);
    expect(calls).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });
  it('gives up after the last wait', async () => {
    const { client, calls } = scripted(new LlmHttpError(429));
    const sleep = vi.fn(noSleep);
    await expect(go(withRetry(client, sleep))).rejects.toThrow('LLM request failed (429)');
    expect(calls).toHaveLength(4);
    expect(sleep.mock.calls).toEqual([[15_000], [30_000], [60_000]]);
  });
});

describe('runModel', () => {
  it('records the reply, latency and tokens of an answer', async () => {
    const { client } = scripted(result(say('Hello'), { inputTokens: 5, outputTokens: 7, thoughtTokens: 3 }));
    const [r] = await run(client, [q('hi')]);
    expect(r).toEqual({ question: 'hi', expected: 'answer', actual: 'answer', reply: 'Hello', note: '', latencyMs: 10, inputTokens: 5, outputTokens: 7, thoughtTokens: 3 });
  });
  it('marks every row of an always-failing client as an error, never as a handoff', async () => {
    const { client } = scripted(new LlmHttpError(429));
    const rows = await run(client, [q('a'), q('b', 'handoff')]);
    expect(rows.map((r) => r.actual)).toEqual(['error', 'error']);
    expect(rows[0]!.reason).toBe('LLM request failed (429)');
    expect(summarize(rows, price)).toEqual({
      total: 2, scored: 0, errors: 2, faulty: 0, accuracy: null, wrongAnswers: 0, wrongHandoffs: 0,
      medianLatencyMs: null, p95LatencyMs: null, costPer1000Usd: null,
    });
  });
  it('turns needs_human into a handoff and does not keep the reply', async () => {
    const [r] = await run(scripted(result(say('secret draft', true))).client, [q('a', 'handoff')]);
    expect(r).toMatchObject({ actual: 'handoff', reason: 'needs_human' });
    expect(JSON.stringify(r)).not.toContain('secret draft');
  });
  it('marks invalid output as faulty, not as a handoff', async () => {
    const [r] = await run(scripted(result('not json')).client, [q('a', 'handoff')]);
    expect(r).toMatchObject({ actual: 'faulty', reason: 'invalid' });
    expect(r!.reply).toBeUndefined();
  });
  it.each(['MAX_TOKENS', 'BLOCKED:SAFETY', 'RECITATION'])('marks a %s finish as faulty with the finish reason', async (finishReason) => {
    const [r] = await run(scripted(result('', { finishReason })).client, [q('a', 'handoff')]);
    expect(r).toMatchObject({ actual: 'faulty', reason: `invalid, ${finishReason}` });
  });
  it('marks a non-STOP finish as faulty even when the text parses', async () => {
    const [r] = await run(scripted(result(say('half', true), { finishReason: 'MAX_TOKENS' })).client, [q('a', 'handoff')]);
    expect(r).toMatchObject({ actual: 'faulty', reason: 'needs_human, MAX_TOKENS' });
  });
  it('flags keyword and identifier questions and never sends the numbers to the model', async () => {
    const { client, calls } = scripted(result(say('ok')));
    const rows = await run(client, [
      q('I want an operator'), q('check phone 99000000'), q('where is EX-123'), q('operator, phone 99000000'), q('hello'),
    ], /EX-\d{3}/);
    expect(rows.map((r) => r.note)).toEqual(['keyword', 'lookup', 'lookup', 'keyword', '']);
    expect(calls).toHaveLength(5);
    expect(JSON.stringify(calls)).not.toMatch(/99000000|EX-123/);
    expect(rows[1]!.question).toBe('check phone 99000000');
  });
  it('waits delayMs between questions, not before the first', async () => {
    const sleep = vi.fn(noSleep);
    await runModel(scripted(result(say('ok'))).client, 'faq', [q('a'), q('b'), q('c')], { delayMs: 6000, sleep });
    expect(sleep.mock.calls).toEqual([[6000], [6000]]);
  });
});

describe('summarize', () => {
  it('counts wrong answers and wrong handoffs, leaving errors out of accuracy', () => {
    const s = summarize([
      row({ expected: 'answer', actual: 'answer' }), row({ expected: 'handoff', actual: 'answer' }),
      row({ expected: 'answer', actual: 'handoff' }), row({ expected: 'handoff', actual: 'handoff' }),
      row({ expected: 'handoff', actual: 'error' }),
    ], price);
    expect(s).toMatchObject({ total: 5, scored: 4, errors: 1, accuracy: 0.5, wrongAnswers: 1, wrongHandoffs: 1 });
  });
  it('leaves faulty rows out of scored and the correct count, even when a handoff was expected', () => {
    const s = summarize([
      row({ expected: 'handoff', actual: 'handoff' }), row({ expected: 'handoff', actual: 'faulty' }), row({ expected: 'answer', actual: 'faulty' }),
    ], price);
    expect(s).toMatchObject({ total: 3, scored: 1, errors: 0, faulty: 2, accuracy: 1, wrongAnswers: 0, wrongHandoffs: 0 });
  });
  it('counts an expected handoff that was answered as a wrong answer', () => {
    expect(summarize([row({ expected: 'handoff', actual: 'answer' })], price)).toMatchObject({ wrongAnswers: 1, wrongHandoffs: 0, accuracy: 0 });
  });
  it('prices 1000 input, 100 output and 100 thought tokens at 0.80 USD per 1000 messages', () => {
    const r = row({ inputTokens: 1000, outputTokens: 100, thoughtTokens: 100 });
    expect(summarize([r], price).costPer1000Usd).toBeCloseTo(0.8, 10);
    // Averaged over messages with token counts: a failed call does not make the model look cheaper.
    expect(summarize([r, r, row({ actual: 'error' })], price).costPer1000Usd).toBeCloseTo(0.8, 10);
  });
  it('reports median and 95th percentile latency', () => {
    const rows = Array.from({ length: 20 }, (_, n) => row({ latencyMs: (20 - n) * 100 }));
    expect(summarize(rows, price)).toMatchObject({ medianLatencyMs: 1050, p95LatencyMs: 1900 });
    expect(summarize(rows.slice(0, 3), price)).toMatchObject({ medianLatencyMs: 1900, p95LatencyMs: 2000 });
  });
});

describe('renderReport', () => {
  /** Splits a table row on unescaped pipes. */
  const cells = (line: string) => line.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
  const tableRows = (md: string, section: string) => md.split(`## ${section}\n`)[1]!.split('\n## ')[0]!.split('\n').filter((l) => l.startsWith('|'));
  const date = new Date('2026-12-01T10:00:00Z');

  it('states the price date, that costs are paid-tier prices, and a summary per model', () => {
    const rows = [row({ inputTokens: 1000, outputTokens: 100, thoughtTokens: 100, latencyMs: 900 })];
    const md = renderReport([{ model: 'gemini-3.5-flash-lite', rows }, { model: 'gemini-3.8-flash', rows: [row({ actual: 'error' })] }], date);
    expect(md).toContain('2026-12-01');
    expect(md).toMatch(/paid-tier prices/i);
    const [header, , lite, flash] = tableRows(md, 'Summary').map(cells);
    const value = (r: string[], name: string) => r[header!.indexOf(name)];
    expect(value(lite!, 'Handoff accuracy')).toBe('100.0% (1/1)');
    expect(value(lite!, 'USD per 1,000 model calls')).toBe('0.80');
    expect(value(lite!, 'USD per 1M tokens (in / out)')).toBe('0.30 / 2.50');
    expect(value(flash!, 'Errors')).toBe('1');
    expect(value(flash!, 'Handoff accuracy')).toBe('n/a');
    expect(value(flash!, 'USD per 1,000 model calls')).toBe('n/a');
    expect(value(flash!, 'Faulty')).toBe('0');
  });
  it('counts faulty rows in their own column and explains them', () => {
    const md = renderReport([{ model: 'gemini-3.5-flash-lite', rows: [
      row({ expected: 'handoff', actual: 'handoff' }), row({ expected: 'handoff', actual: 'faulty', reason: 'invalid, MAX_TOKENS' }),
    ] }], date);
    const [header, , lite] = tableRows(md, 'Summary').map(cells);
    const value = (name: string) => lite![header!.indexOf(name)];
    expect(value('Faulty')).toBe('1');
    expect(value('Scored')).toBe('1');
    expect(value('Handoff accuracy')).toBe('100.0% (1/1)');
    expect(md).toMatch(/Faulty[^\n]*not scored/i);
  });
  it('names a price change after the run date, with the figures from the price table', () => {
    const md = renderReport([{ model: 'gemini-3.8-flash', rows: [row({})] }], date);
    const later = MODELS.find((m) => m.model === 'gemini-3.8-flash')!.prices.at(-1)!;
    expect(md).toContain(`From ${later.from}, \`gemini-3.8-flash\` costs ${later.input.toFixed(2)} / ${later.output.toFixed(2)} USD per 1M tokens`);
    expect(md).toMatch(/2027-01-01[^\n]*double/);
    // A run on or after the change has no future price to name.
    expect(renderReport([{ model: 'gemini-3.8-flash', rows: [row({})] }], new Date('2027-01-02T00:00:00Z'))).not.toContain('From 2027-01-01');
  });
  it('says the cost leaves out conversation history and is per model call', () => {
    const md = renderReport([{ model: 'gemini-3.5-flash-lite', rows: [row({})] }], date);
    expect(md).toMatch(/history/i);
    expect(md).toMatch(/live[^\n]*higher/i);
    expect(md).toMatch(/per model call, not per customer message/i);
  });
  it('lists every row with its reason and an empty Verdict column', () => {
    const md = renderReport([{ model: 'gemini-3.5-flash-lite', rows: [
      row({ question: 'q-one', reply: 'r-one', latencyMs: 5 }),
      row({ question: 'q-two', actual: 'faulty', reason: 'invalid, MAX_TOKENS', note: 'keyword' }),
      row({ question: 'q-three', actual: 'error', reason: 'LLM request failed (429)' }),
    ] }], date);
    const [header, , ...body] = tableRows(md, 'gemini-3.5-flash-lite').map(cells);
    expect(header!.at(-1)).toBe('Verdict');
    expect(body).toHaveLength(3);
    for (const r of body) {
      expect(r).toHaveLength(header!.length);
      expect(r.at(-1)).toBe('');
    }
    const value = (n: number, name: string) => body[n]![header!.indexOf(name)];
    expect(value(0, 'Reply')).toBe('r-one');
    expect(value(1, 'Reason')).toBe('invalid, MAX_TOKENS');
    expect(value(1, 'Note')).toBe('keyword');
    expect(value(2, 'Reason')).toBe('LLM request failed (429)');
  });
  it('keeps pipes, newlines and markup in text from breaking the table', () => {
    const md = renderReport([{ model: 'gemini-3.5-flash-lite', rows: [
      row({ question: 'a | b\nc \\| d', reply: 'x\r\ny|z <!-- w' }),
    ] }], date);
    const lines = tableRows(md, 'gemini-3.5-flash-lite');
    expect(lines).toHaveLength(3);
    expect(cells(lines[2]!)).toHaveLength(cells(lines[0]!).length);
    expect(lines[2]).toContain('a \\| b c \\\\\\| d');
    expect(lines[2]).toContain('x y\\|z &lt;!-- w');
  });
});

/** Preloaded into the command: replaces fetch, so no case can reach the network. STUB_CREATE: a file that appears mid-run. */
const FETCH_STUB = `
import { writeFileSync } from 'node:fs';
globalThis.fetch = async () => {
  console.error('model called');
  if (process.env.STUB_CREATE) writeFileSync(process.env.STUB_CREATE, 'written by someone else');
  const text = JSON.stringify({ reply: 'stub reply', needs_human: false });
  return new Response(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] }));
};`;

// The model is a stub and no .env file is read.
describe('eval-llm command', () => {
  let dir: string;
  let faq: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'eval-test-'));
    faq = join(dir, 'faq.md');
    await writeFile(faq, 'Fictional FAQ.');
    await writeFile(join(dir, 'empty.jsonl'), '\n');
    await writeFile(join(dir, 'bad.jsonl'), '{nope\n');
    await writeFile(join(dir, 'one.jsonl'), '{"question":"Fictional example: hello?","expected":"answer"}\n');
    await writeFile(join(dir, 'fetch-stub.mjs'), FETCH_STUB);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const cli = (args: string[], env: Record<string, string> = {}, cwd = process.cwd()) => new Promise<{ code: number; output: string }>((resolve) => {
    execFile(process.execPath,
      ['--import', import.meta.resolve('tsx'), '--import', join(dir, 'fetch-stub.mjs'), absolute('scripts/eval-llm.ts'), ...args],
      { cwd, env: { PATH: process.env.PATH, ...env }, timeout: 20_000 },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, output: stdout + stderr }));
  });
  const key = { GEMINI_API_KEY: 'fake-key-123' };
  const fails = async (args: string[], env: Record<string, string>, message: RegExp) => {
    const r = await cli(['--out', join(dir, 'report.md'), ...args], env);
    expect(r.code).toBe(1);
    expect(r.output).toMatch(message);
    expect(r.output).not.toContain('fake-key');
    expect(r.output).not.toContain('model called');
    expect(existsSync(join(dir, 'report.md'))).toBe(false);
  };
  const valid = () => ['--faq', faq, '--questions', join(dir, 'one.jsonl'), '--delay-ms', '0'];

  it('names a missing key', () => fails(['--faq', faq], {}, /GEMINI_API_KEY is not set/));
  it('rejects a malformed key without printing it', () => fails(['--faq', faq], { GEMINI_API_KEY: 'fake-key\n123' }, /GEMINI_API_KEY contains/));
  it('names a missing FAQ from FAQ_PATH', () => fails([], { ...key, FAQ_PATH: join(dir, 'no-faq.md') }, /FAQ.*no-faq\.md/));
  it('names a missing questions file', () => fails(['--faq', faq, '--questions', join(dir, 'no-q.jsonl')], key, /questions file.*no-q\.jsonl/));
  it('rejects a questions file with no questions', () => fails(['--faq', faq, '--questions', join(dir, 'empty.jsonl')], key, /no questions.*empty\.jsonl/i));
  it('names the file and line of a bad question', () => fails(['--faq', faq, '--questions', join(dir, 'bad.jsonl')], key, /bad\.jsonl.*line 1/));
  it('rejects a bad --delay-ms', () => fails(['--faq', faq, '--delay-ms', 'soon'], key, /--delay-ms/));
  it('rejects an invalid ORDER_NUMBER_REGEX', () => fails(['--faq', faq], { ...key, ORDER_NUMBER_REGEX: '(' }, /ORDER_NUMBER_REGEX/));

  it('writes a new report, then refuses to overwrite it before any model call', async () => {
    const out = join(dir, 'new', 'report.md');
    const first = await cli([...valid(), '--out', out], key);
    expect(first).toMatchObject({ code: 0 });
    expect(await readFile(out, 'utf8')).toContain('stub reply');

    await writeFile(out, 'graded verdicts');
    const again = await cli([...valid(), '--out', out], key);
    expect(again.code).toBe(1);
    expect(again.output).toContain(out);
    expect(again.output).toMatch(/already exists.*--out/);
    expect(again.output).not.toContain('model called');
    expect(await readFile(out, 'utf8')).toBe('graded verdicts');
  });
  it('refuses to overwrite the default report on a same-day rerun', async () => {
    const cwd = join(dir, 'default');
    await mkdir(join(cwd, 'eval'), { recursive: true });
    // Tomorrow too, in case the UTC day changes while the command starts.
    const names = [0, 86_400_000].map((ms) => `eval/report-${new Date(Date.now() + ms).toISOString().slice(0, 10)}.md`);
    for (const name of names) await writeFile(join(cwd, name), 'graded verdicts');
    const r = await cli(valid(), key, cwd);
    expect(r.code).toBe(1);
    expect(r.output).toMatch(/eval\/report-\d{4}-\d{2}-\d{2}\.md already exists.*--out/);
    expect(r.output).not.toContain('model called');
    for (const name of names) expect(await readFile(join(cwd, name), 'utf8')).toBe('graded verdicts');
  });
  it('does not overwrite a report that appears while the models are being asked', async () => {
    const out = join(dir, 'race.md');
    const r = await cli([...valid(), '--out', out], { ...key, STUB_CREATE: out });
    expect(r.code).toBe(1);
    expect(r.output).toContain(out);
    expect(await readFile(out, 'utf8')).toBe('written by someone else');
  });
});

describe('.gitignore', () => {
  const ignored = (path: string) => new Promise<boolean>((resolve, reject) => {
    execFile('git', ['check-ignore', '--no-index', '-q', path], (error) => {
      if (error && error.code !== 1) reject(error);
      else resolve(!error);
    });
  });
  it.each(['eval/questions.jsonl', 'eval/report-2026-12-01.md'])('keeps %s out of git', async (path) => expect(await ignored(path)).toBe(true));
  it('tracks the example questions', async () => expect(await ignored('eval/questions.example.jsonl')).toBe(false));
});
