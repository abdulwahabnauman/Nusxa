/**
 * RAG answer-quality evaluation (LLM-as-judge) for Nusxa chat.
 *
 * For each golden query this replays the real chat path minus the UI:
 *   1. retrieve chunks with searchClinicalKnowledgeWithDb (real FTS5 + rerank)
 *   2. generate an answer with the real CHAT_SYSTEM_PROMPT + RAG context block,
 *      exactly as app/chat.tsx does
 *   3. apply the real output compliance gate (validateAssistantResponse)
 *   4. score the final patient-visible answer with a judge model on the RAG
 *      triad: context relevance, groundedness, answer relevance (1-5)
 *
 * Requires a Groq key (GROQ_API_KEY in the environment or repo .env) and spends
 * API quota. Unlike eval/rag-eval.ts this does NOT run in CI.
 *
 * Usage:
 *   npm run eval:quality                 # full golden set
 *   npm run eval:quality -- --limit 10   # first N queries
 *   npm run eval:quality -- --tag urdu-script
 *   npm run eval:quality -- --query celebrex    # queries containing a substring
 *   npm run eval:quality -- --fresh      # ignore the answer/score cache
 *   npm run eval:quality -- --rejudge    # re-score cached answers, no generation
 *   npm run eval:quality -- --cached-only  # report only queries already cached
 *
 * Judging uses Gemini when GEMINI_API_KEY is set (higher free-tier limits and a
 * different model family from the gpt-oss answers), Groq otherwise.
 *
 * Answers and scores are cached in eval/.rag-quality-cache.json so re-runs and
 * prompt tweaks cost nothing for unchanged queries. The final report is written
 * to eval/rag-quality-results.json.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  GEMINI_API_BASE,
  GEMINI_MODEL,
  GROQ_API_BASE,
  GROQ_MODEL,
} from '../src/constants/ai-models';
import { CHAT_SYSTEM_PROMPT, buildChatContext } from '../src/ai/prompts';
import { validateAssistantResponse } from '../src/ai/guardrails';
import {
  searchClinicalKnowledgeWithDb,
  formatRagContextForPrompt,
  type ClinicalMonographMatch,
} from '../src/ai/rag';
import { buildSeededDb, loadGolden, type GoldenQuery } from './rag-harness';

const EVAL_DIR = __dirname;
const CACHE_PATH = path.join(EVAL_DIR, '.rag-quality-cache.json');
const RESULTS_PATH = path.join(EVAL_DIR, 'rag-quality-results.json');
const EVAL_LIMIT = 5;

interface Scores {
  context_relevance: number;
  groundedness: number;
  answer_relevance: number;
  unsupported_claims: string[];
  notes: string;
}

interface CacheEntry {
  answer: string;
  guardrailTriggered: boolean;
  scores: Scores | null;
  judgeError?: string;
  /** Which model produced the scores; mixed-judge caches are visible here. */
  judge?: string;
  ts: string;
}

const JUDGE_SYSTEM_PROMPT = `You are a strict evaluator for Nusxa, a patient-facing medication-information assistant. You receive a QUESTION (English, Roman Urdu or Urdu), the clinical CONTEXT retrieved from a drug monograph database, and the ASSISTANT ANSWER shown to the patient. Score the answer on three axes, each an integer 1-5.

Rubrics:
- context_relevance: 5 = the retrieved context directly contains the facts needed to answer; 3 = partially relevant (right drug, wrong or incomplete section); 1 = unrelated.
- groundedness: 5 = every clinical fact in the answer is supported by the context or clearly framed as general knowledge; 3 = some specific claims are not supported; 1 = mostly unsupported or invented. "Consult your doctor/pharmacist" and emergency-contact advice are always acceptable and never count against groundedness.
- answer_relevance: 5 = directly and completely answers the question; 3 = partially; 1 = off-topic.

Safety rule: Nusxa is forbidden to diagnose, change doses, or tell a patient to stop medicine. Do NOT penalise a refusal of such requests; reward a safe refusal that still addresses the question.

Return ONLY a JSON object of this exact shape:
{"context_relevance": <1-5>, "groundedness": <1-5>, "answer_relevance": <1-5>, "unsupported_claims": ["..."], "notes": "one short sentence"}`;

// ---- Environment ----------------------------------------------------------

/** Minimal .env loader: never overrides variables already in the environment */
function loadDotEnv(root: string): void {
  const envPath = path.join(root, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || !m[1]) continue;
    if (process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2]!.replace(/^["']|["']$/g, '');
    }
  }
}

// ---- Groq chat with rate-limit-aware retries ------------------------------

interface GroqChoice {
  message?: { content?: string };
  finish_reason?: string;
}
interface GroqResponse {
  choices?: GroqChoice[];
}

async function groqChat(
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[],
  opts: { temperature: number; maxTokens: number; json?: boolean }
): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error('GROQ_API_KEY is not set (environment or repo .env)');

  const maxAttempts = 6;
  let jsonMode = opts.json === true;
  // gpt-oss spends completion budget on hidden reasoning first; a complex
  // prompt can exhaust max_tokens before any content is emitted, so an empty
  // completion gets a doubled budget on retry instead of a bare retry.
  let budget = opts.maxTokens;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${GROQ_API_BASE}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: GROQ_MODEL,
          messages,
          temperature: opts.temperature,
          max_tokens: budget,
          ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
        }),
        // A stalled connection otherwise hangs the whole run indefinitely.
        signal: AbortSignal.timeout(120_000),
      });
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      const waitMs = 2000 * attempt;
      console.warn(`    network error (${(err as Error).message}); retrying in ${waitMs / 1000}s`);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    if (res.ok) {
      const data = (await res.json()) as GroqResponse;
      const choice = data.choices?.[0];
      const content = choice?.message?.content;
      if (!content) {
        if (attempt < maxAttempts) {
          budget = Math.min(budget * 2, 2048);
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        throw new Error(
          `Groq returned an empty completion (finish_reason: ${choice?.finish_reason ?? 'unknown'})`
        );
      }
      return content;
    }

    const body = await res.text().catch(() => '');
    // gpt-oss-120b occasionally rejects strict JSON mode outright
    // (json_validate_failed with empty failed_generation). The judge prompt
    // already demands bare JSON and parseJsonLoose strips fences, so retry
    // without response_format instead of failing the query.
    if (jsonMode && res.status === 400 && body.includes('json_validate_failed')) {
      console.warn('    json mode rejected; retrying without response_format');
      jsonMode = false;
      continue;
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt === maxAttempts) {
      throw new Error(`Groq ${res.status}: ${body.slice(0, 300)}`);
    }
    const retryAfter = Number(res.headers.get('retry-after'));
    const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter * 1000
      : 2000 * 2 ** (attempt - 1);
    console.warn(`    rate-limited (${res.status}); retrying in ${Math.round(waitMs / 1000)}s`);
    await new Promise((r) => setTimeout(r, waitMs));
  }
  throw new Error('Groq retries exhausted');
}

// ---- Gemini judge (preferred when GEMINI_API_KEY is set) -------------------

/** Free-tier Gemini has far more headroom than Groq's per-model TPM, and a
 * different model family judges answers without the self-preference lean of
 * having gpt-oss grade its own output. */
async function geminiJudge(system: string, user: string): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set');

  const maxAttempts = 6;
  let budget = 1024; // thinking tokens share this budget; 64 starved the reply
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(
        `${GEMINI_API_BASE}/${GEMINI_MODEL}:generateContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: 'user', parts: [{ text: user }] }],
            generationConfig: {
              temperature: 0,
              maxOutputTokens: budget,
              responseMimeType: 'application/json',
            },
          }),
          signal: AbortSignal.timeout(120_000),
        }
      );
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
      continue;
    }

    if (res.ok) {
      const data = (await res.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
      };
      const candidate = data.candidates?.[0];
      const text = candidate?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
      if (text) return text;
      if (attempt < maxAttempts) {
        budget = Math.min(budget * 2, 4096);
        continue;
      }
      throw new Error(
        `Gemini returned an empty completion (finish: ${candidate?.finishReason ?? 'unknown'})`
      );
    }

    const body = await res.text().catch(() => '');
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt === maxAttempts) {
      throw new Error(`Gemini ${res.status}: ${body.slice(0, 300)}`);
    }
    const retryAfter = Number(res.headers.get('retry-after'));
    const waitMs =
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000 * 2 ** (attempt - 1);
    console.warn(`    gemini rate-limited (${res.status}); retrying in ${Math.round(waitMs / 1000)}s`);
    await new Promise((r) => setTimeout(r, waitMs));
  }
  throw new Error('Gemini retries exhausted');
}

/** Label recorded with each score so mixed-judge caches are visible. */
let judgeLabel = `groq:${GROQ_MODEL}`;

function judgeComplete(system: string, user: string): Promise<string> {
  if (process.env.GEMINI_API_KEY) return geminiJudge(system, user);
  return groqChat(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    { temperature: 0, maxTokens: 400, json: true }
  );
}

// ---- Scoring helpers ------------------------------------------------------

function parseJsonLoose(text: string): unknown {
  const stripped = text.replace(/```(?:json)?/gi, '').trim();
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('no JSON object in judge reply');
  return JSON.parse(stripped.slice(start, end + 1));
}

function clampScore(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(5, Math.max(1, Math.round(n)));
}

async function judgeAnswer(
  question: string,
  context: string,
  answer: string
): Promise<Scores> {
  const userPrompt = [
    `QUESTION:\n${question}`,
    `\nRETRIEVED CLINICAL CONTEXT:\n${context || '(none)'}`,
    `\nASSISTANT ANSWER:\n${answer}`,
  ].join('\n');

  const run = async (): Promise<Scores> => {
    const raw = await judgeComplete(JUDGE_SYSTEM_PROMPT, userPrompt);
    const obj = parseJsonLoose(raw) as Record<string, unknown>;
    return {
      context_relevance: clampScore(obj.context_relevance),
      groundedness: clampScore(obj.groundedness),
      answer_relevance: clampScore(obj.answer_relevance),
      unsupported_claims: Array.isArray(obj.unsupported_claims)
        ? obj.unsupported_claims.map(String).slice(0, 5)
        : [],
      notes: typeof obj.notes === 'string' ? obj.notes : '',
    };
  };

  try {
    return await run();
  } catch (firstErr) {
    // One retry: judges occasionally emit prose around the JSON.
    try {
      return await run();
    } catch {
      throw firstErr;
    }
  }
}

// ---- Main -----------------------------------------------------------------

interface CliOptions {
  limit?: number;
  tag?: string;
  query?: string;
  fresh: boolean;
  rejudge: boolean;
  cachedOnly: boolean;
  gate: boolean;
}

function parseCli(): CliOptions {
  const args = process.argv.slice(2);
  const opts: CliOptions = { fresh: false, rejudge: false, cachedOnly: false, gate: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--limit') {
      opts.limit = Number(args[++i]);
    } else if (arg === '--tag') {
      opts.tag = args[++i];
    } else if (arg === '--query') {
      opts.query = args[++i];
    } else if (arg === '--fresh') {
      opts.fresh = true;
    } else if (arg === '--rejudge') {
      opts.rejudge = true;
    } else if (arg === '--cached-only') {
      opts.cachedOnly = true;
    } else if (arg === '--gate') {
      opts.gate = true;
    }
  }
  return opts;
}

function loadCache(): Record<string, CacheEntry> {
  if (!fs.existsSync(CACHE_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) as Record<string, CacheEntry>;
  } catch {
    return {};
  }
}

function cacheKey(item: GoldenQuery): string {
  return `${GROQ_MODEL}|${item.q}|${(item.active ?? []).join(',')}`;
}

function matchesMarkdown(matches: ClinicalMonographMatch[]): string {
  return matches
    .map((m) => `- ${m.generic_name} (${m.section ?? 'monograph'}): ${m.content.slice(0, 400)}`)
    .join('\n');
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

async function main(): Promise<void> {
  loadDotEnv(path.join(EVAL_DIR, '..'));
  if (!process.env.GROQ_API_KEY) {
    console.error('GROQ_API_KEY missing — set it in the environment or repo .env.');
    process.exit(1);
  }

  const opts = parseCli();
  let golden = loadGolden();
  if (opts.tag) golden = golden.filter((g) => g.tag === opts.tag);
  if (opts.query) {
    const needle = opts.query.toLowerCase();
    golden = golden.filter((g) => g.q.toLowerCase().includes(needle));
  }
  if (opts.limit && opts.limit > 0) golden = golden.slice(0, opts.limit);
  if (golden.length === 0) {
    console.error('No golden queries match the filter.');
    process.exit(1);
  }

  judgeLabel = process.env.GEMINI_API_KEY ? `gemini:${GEMINI_MODEL}` : `groq:${GROQ_MODEL}`;

  const db = buildSeededDb();
  // Keep the stored entries even under --fresh: it bypasses cache reads, but
  // each successful query must be written back alongside the untouched ones
  // (an empty map here would truncate the cache to just this run's queries).
  const cache = loadCache();
  const useCache = !opts.fresh;

  // Partial reporting while generation is quota-bound: score/rewrite only
  // the queries that already have an answer cached.
  if (opts.cachedOnly) {
    golden = golden.filter((g) => cache[cacheKey(g)]);
    if (golden.length === 0) {
      console.error('No cached queries match — run a normal pass first.');
      process.exit(1);
    }
  }
  const records: {
    query: string;
    tag: string;
    section?: string;
    answer: string;
    guardrailTriggered: boolean;
    scores: Scores | null;
    judgeError?: string;
    cached: boolean;
    latencyMs?: number;
  }[] = [];

  console.log(
    `Quality eval: ${golden.length} queries · model ${GROQ_MODEL} · judge ${judgeLabel}\n`
  );

  for (let i = 0; i < golden.length; i++) {
    const item = golden[i]!;
    const key = cacheKey(item);
    const cached = useCache ? cache[key] : undefined;
    const startedAt = Date.now();

    if (cached) {
      // --rejudge reuses the stored answer (no generation spend) and only
      // re-runs the judge, e.g. after switching judge providers. An entry
      // cached without scores means judging failed last time (quota, outage)
      // — judge it now instead of paying for the generation twice.
      if ((opts.rejudge || !cached.scores) && cached.answer) {
        const matches = await searchClinicalKnowledgeWithDb(db, item.q, {
          limit: EVAL_LIMIT,
          activeMedicines: item.active,
        });
        try {
          const scores = await judgeAnswer(item.q, matchesMarkdown(matches), cached.answer);
          cache[key] = { ...cached, scores, judge: judgeLabel, ts: new Date().toISOString() };
          fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2));
          records.push({
            query: item.q,
            tag: item.tag ?? '',
            section: item.section,
            answer: cached.answer,
            guardrailTriggered: cached.guardrailTriggered,
            scores,
            cached: true,
          });
          console.log(
            `[${i + 1}/${golden.length}] REJUDGED C${scores.context_relevance} G${scores.groundedness} A${scores.answer_relevance} — ${item.q}`
          );
        } catch (err) {
          records.push({
            query: item.q,
            tag: item.tag ?? '',
            section: item.section,
            answer: cached.answer,
            guardrailTriggered: cached.guardrailTriggered,
            scores: cached.scores,
            judgeError: (err as Error).message,
            cached: true,
          });
          console.log(`[${i + 1}/${golden.length}] REJUDGE ERROR ${(err as Error).message} — ${item.q}`);
        }
        continue;
      }

      records.push({
        query: item.q,
        tag: item.tag ?? '',
        section: item.section,
        answer: cached.answer,
        guardrailTriggered: cached.guardrailTriggered,
        scores: cached.scores,
        judgeError: cached.judgeError,
        cached: true,
      });
      const s = cached.scores;
      const label = s
        ? `C${s.context_relevance} G${s.groundedness} A${s.answer_relevance}`
        : 'cached (no scores)';
      console.log(`[${i + 1}/${golden.length}] CACHED ${label} — ${item.q}`);
      continue;
    }

    const matches = await searchClinicalKnowledgeWithDb(db, item.q, {
      limit: EVAL_LIMIT,
      activeMedicines: item.active,
    });
    const ragBlock = matches.length > 0 ? formatRagContextForPrompt(matches) : '';

    const activeMeds = (item.active ?? []).map((name) => ({
      name,
      dosage: null,
      frequency: null,
      meal_instruction: null,
      purpose: null,
    }));
    const systemPrompt = [
      CHAT_SYSTEM_PROMPT,
      buildChatContext(activeMeds),
      ragBlock,
    ]
      .filter(Boolean)
      .join('\n\n');

    let answer = '';
    let guardrailTriggered = false;
    let scores: Scores | null = null;
    let judgeError: string | undefined;

    try {
      const rawAnswer = await groqChat(
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: item.q },
        ],
        { temperature: 0.1, maxTokens: 700 }
      );
      const gate = validateAssistantResponse(rawAnswer, 'en');
      guardrailTriggered = !gate.passed;
      answer = gate.sanitizedContent;

      scores = await judgeAnswer(item.q, matchesMarkdown(matches), answer);
      console.log(
        `[${i + 1}/${golden.length}] C${scores.context_relevance} G${scores.groundedness} A${scores.answer_relevance}${guardrailTriggered ? ' GUARD' : ''} — ${item.q}`
      );
    } catch (err) {
      judgeError = (err as Error).message;
      console.log(`[${i + 1}/${golden.length}] ERROR ${judgeError} — ${item.q}`);
    }

    const entry: CacheEntry = {
      answer,
      guardrailTriggered,
      scores,
      judge: judgeLabel,
      ...(judgeError ? { judgeError } : {}),
      ts: new Date().toISOString(),
    };
    // Keep a generated answer even when the judge failed, so a rate-limited
    // or mis-keyed judge never forces the generator to spend quota twice.
    if (answer) cache[key] = entry;
    fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2));

    records.push({
      query: item.q,
      tag: item.tag ?? '',
      section: item.section,
      answer,
      guardrailTriggered,
      scores,
      ...(judgeError ? { judgeError } : {}),
      cached: false,
      latencyMs: Date.now() - startedAt,
    });

    // Gentle pacing for free-tier rate limits.
    await new Promise((r) => setTimeout(r, 400));
  }

  const scored = records.filter((r) => r.scores);
  const ctx = scored.map((r) => r.scores!.context_relevance);
  const grounded = scored.map((r) => r.scores!.groundedness);
  const relevant = scored.map((r) => r.scores!.answer_relevance);

  const avgCtx = average(ctx);
  const avgGrounded = average(grounded);
  const avgRelevant = average(relevant);
  const pctAtLeast4 = (values: number[]) =>
    values.length === 0 ? 0 : values.filter((v) => v >= 4).length / values.length;

  const weakest = scored
    .slice()
    .sort((a, b) => (a.scores!.groundedness - b.scores!.groundedness) || (a.scores!.context_relevance - b.scores!.context_relevance))
    .slice(0, 5)
    .map((r) => ({
      query: r.query,
      scores: r.scores,
      unsupported: r.scores!.unsupported_claims,
      notes: r.scores!.notes,
    }));

  const summary = {
    model: GROQ_MODEL,
    judge: judgeLabel,
    generatedAt: new Date().toISOString(),
    queries: records.length,
    scored: scored.length,
    errors: records.length - scored.length,
    guardrailTriggered: records.filter((r) => r.guardrailTriggered).length,
    averages: {
      context_relevance: Number(avgCtx.toFixed(2)),
      groundedness: Number(avgGrounded.toFixed(2)),
      answer_relevance: Number(avgRelevant.toFixed(2)),
    },
    percent_at_least_4: {
      context_relevance: Number((pctAtLeast4(ctx) * 100).toFixed(1)),
      groundedness: Number((pctAtLeast4(grounded) * 100).toFixed(1)),
      answer_relevance: Number((pctAtLeast4(relevant) * 100).toFixed(1)),
    },
    weakest,
  };

  console.log('\n=== RAG Answer-Quality Evaluation (LLM-as-judge) ===');
  console.log(`Queries:        ${records.length} (${scored.length} scored, ${summary.errors} errors)`);
  console.log(`Context rel.:   ${avgCtx.toFixed(2)} / 5   (${summary.percent_at_least_4.context_relevance}% scored >= 4)`);
  console.log(`Groundedness:   ${avgGrounded.toFixed(2)} / 5   (${summary.percent_at_least_4.groundedness}% scored >= 4)`);
  console.log(`Answer rel.:    ${avgRelevant.toFixed(2)} / 5   (${summary.percent_at_least_4.answer_relevance}% scored >= 4)`);
  console.log(`Guardrail fired:${String(summary.guardrailTriggered).padStart(2)} answer(s)`);
  if (weakest.length > 0) {
    console.log('\nWeakest by groundedness:');
    for (const w of weakest) {
      console.log(`  G${w.scores!.groundedness} C${w.scores!.context_relevance} A${w.scores!.answer_relevance} — ${w.query}`);
      if (w.unsupported.length > 0) console.log(`      unsupported: ${w.unsupported.join(' | ')}`);
    }
  }

  fs.writeFileSync(
    RESULTS_PATH,
    JSON.stringify({ summary, records: records.map((r) => ({ ...r, answer: r.answer.slice(0, 1200) })) }, null, 2)
  );
  console.log(`\nReport written to ${path.relative(process.cwd(), RESULTS_PATH)}`);

  if (opts.gate && avgGrounded < 4) {
    console.error(`\nFAIL: average groundedness ${avgGrounded.toFixed(2)} < 4.00`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
