/**
 * Compares the two Gemini models in MODELS on real past questions and writes a Markdown report.
 *   npm run eval [-- --questions eval/questions.jsonl --faq content/faq.md --out report.md --delay-ms 6000 --model gemini-3.5-flash-lite]
 * Questions: one {"question": "...", "expected": "answer" | "handoff"} per line (see eval/questions.example.jsonl).
 * Reads only GEMINI_API_KEY, FAQ_PATH and ORDER_NUMBER_REGEX, so the rest of the bot need not be configured.
 * An existing report is never overwritten: it may hold a person's verdicts.
 */
import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { createLlmClient } from '../src/llm/client.js';
import { MODELS, parseQuestions, renderReport, runModel, summarize, priceFor, withRetry, type Row } from './eval-lib.js';

const read = (path: string, what: string) => readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => {
  throw new Error(`cannot read the ${what} file ${path} (${e.code})`);
});

const reportExists = (path: string) => new Error(`the report ${path} already exists and will not be overwritten: pass --out with another path`);

async function main() {
  const date = new Date();
  const { values } = parseArgs({
    options: {
      questions: { type: 'string', default: 'eval/questions.jsonl' },
      faq: { type: 'string', default: process.env.FAQ_PATH || 'content/faq.md' },
      out: { type: 'string', default: `eval/report-${date.toISOString().slice(0, 10)}.md` },
      'delay-ms': { type: 'string', default: '6000' },
      model: { type: 'string' },
    },
  });
  if (!/^\d+$/.test(values['delay-ms'])) throw new Error('--delay-ms must be a whole number of milliseconds');
  const delayMs = Number(values['delay-ms']);

  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) throw new Error('GEMINI_API_KEY is not set');
  // fetch quotes an invalid header value in its error message, which would put the key in the report.
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Error('GEMINI_API_KEY contains spaces, line breaks or non-ASCII characters');

  let orderRegex: RegExp | undefined;
  try {
    if (process.env.ORDER_NUMBER_REGEX) orderRegex = new RegExp(process.env.ORDER_NUMBER_REGEX);
  } catch {
    throw new Error('ORDER_NUMBER_REGEX is not a valid regex');
  }

  const faq = (await read(values.faq, 'FAQ')).trim();
  if (!faq) throw new Error(`the FAQ file ${values.faq} is empty`);
  const text = await read(values.questions, 'questions');
  let questions;
  try { questions = parseQuestions(text); } catch (e) { throw new Error(`${values.questions}: ${(e as Error).message}`); }
  if (!questions.length) throw new Error(`no questions in ${values.questions}`);

  // Fail before spending the quota, not after, if the report cannot be written.
  if (await lstat(values.out).then(() => true, (e: NodeJS.ErrnoException) => e.code !== 'ENOENT')) throw reportExists(values.out);
  await mkdir(dirname(values.out), { recursive: true });
  await access(dirname(values.out), constants.W_OK);

  const results: { model: string; rows: Row[] }[] = [];
  const chosen = values.model ? MODELS.filter((m) => m.model === values.model) : MODELS;
  if (!chosen.length) throw new Error(`--model must be one of: ${MODELS.map((m) => m.model).join(', ')}`);
  for (const { model, thinkingLevel } of chosen) {
    console.log(`${model}: asking ${questions.length} questions, ${delayMs} ms apart...`);
    const client = createLlmClient({
      GEMINI_API_KEY: key, LLM_MODEL: model, LLM_THINKING_LEVEL: thinkingLevel, LLM_TIMEOUT_MS: 30_000, LLM_MAX_TOKENS: 1024,
    })!;
    const retrying = withRetry(client, async (ms) => {
      console.log(`${model}: rate limited or overloaded, retrying in ${ms / 1000} s`);
      await sleep(ms);
    });
    const rows = await runModel(retrying, faq, questions, { delayMs, sleep: (ms) => sleep(ms), orderRegex });
    const s = summarize(rows, priceFor(model, date));
    console.log(`${model}: done, ${s.errors} errors, ${s.faulty} faulty`);
    results.push({ model, rows });
  }
  // 'wx' fails instead of overwriting a file that appeared during the run.
  await writeFile(values.out, renderReport(results, date), { flag: 'wx' }).catch((e: NodeJS.ErrnoException) => {
    throw e.code === 'EEXIST' ? reportExists(values.out) : e;
  });
  console.log(`report written to ${values.out}`);
}

main().catch((e) => {
  console.error(`eval failed: ${(e as Error).message}`);
  process.exitCode = 1;
});
