/**
 * Deterministic RAG retrieval evaluation harness for the clinical knowledge base.
 *
 * Measures ONLY retrieval quality (no LLM, no API keys, ~1s):
 *   - hit@1 / hit@3 / hit@5: is an expected drug among the top-k chunks?
 *   - MRR:               reciprocal rank of the first expected drug
 *   - Urdu-script hit@1: subgroup metric (script cleaning + aliases)
 *
 * Runs the real retrieval path (`searchClinicalKnowledgeWithDb`) against a real
 * FTS5 index built in-memory from the bundled monographs — the same SQL the app
 * executes on device — so a regression here is a regression on the phone.
 *
 * Usage:
 *   npx tsx eval/rag-eval.ts        (or: npm run eval:rag)
 *
 * Exits 1 when a metric falls below threshold, so CI gates retrieval quality.
 */
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { DRUG_MONOGRAPHS } from '../src/db/schemas/drugMonographs';
import { buildMonographChunks } from '../src/db/schemas/monographChunks';
import {
  CREATE_DRUG_MONOGRAPH_CHUNKS_FTS_TABLE,
  CREATE_DRUG_MONOGRAPH_CHUNKS_TABLE,
} from '../src/db/schema';
import { searchClinicalKnowledgeWithDb, type ClinicalDbLike } from '../src/ai/rag';

interface GoldenQuery {
  q: string;
  expect: string[];
  active?: string[];
  tag?: string;
  /** Section that should answer this query (checked within the top 3). */
  section?: string;
}

const GOLDEN_PATH = path.join(__dirname, 'rag-golden.json');
const K_VALUES = [1, 3, 5] as const;
const EVAL_LIMIT = 5;

// Gates are set below the measured baseline with headroom so the suite is a
// regression alarm, not a flaky reminder of last week's exact score.
const THRESHOLDS = {
  hitAt1: 0.8,
  hitAt5: 0.92,
  mrr: 0.85,
  urduHitAt1: 0.6,
  sectionAt3: 0.85,
};

function buildSeededDb(): ClinicalDbLike {
  const db = new DatabaseSync(':memory:');
  db.exec(CREATE_DRUG_MONOGRAPH_CHUNKS_TABLE);
  db.exec(CREATE_DRUG_MONOGRAPH_CHUNKS_FTS_TABLE);

  const insert = db.prepare(
    `INSERT INTO drug_monograph_chunks
       (id, monograph_id, generic_name, brand_names, drug_class, section, content)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  for (const chunk of buildMonographChunks(DRUG_MONOGRAPHS)) {
    insert.run(
      chunk.id,
      chunk.monograph_id,
      chunk.generic_name,
      chunk.brand_names,
      chunk.drug_class,
      chunk.section,
      chunk.content
    );
  }
  db.exec(`INSERT INTO drug_monograph_chunks_fts(drug_monograph_chunks_fts) VALUES('rebuild')`);

  return {
    async getAllAsync<T = unknown>(sql: string, params: (string | number | null)[] = []): Promise<T[]> {
      return db.prepare(sql).all(...params) as T[];
    },
  };
}

function isRelevant(genericName: string, expected: string[]): boolean {
  const name = genericName.toLowerCase();
  return expected.some((e) => name.startsWith(e.toLowerCase()));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2 : (sorted[mid] ?? 0);
}

async function main(): Promise<void> {
  const golden: GoldenQuery[] = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));
  const db = buildSeededDb();

  const hits: Record<number, number> = { 1: 0, 3: 0, 5: 0 };
  let reciprocalRankSum = 0;
  const urduHit1: number[] = [];
  const sectionChecks: number[] = [];
  const latencies: number[] = [];
  const failures: string[] = [];

  for (const item of golden) {
    const startedAt = performance.now();
    let matches;
    try {
      matches = await searchClinicalKnowledgeWithDb(db, item.q, {
        limit: EVAL_LIMIT,
        activeMedicines: item.active,
      });
    } catch (err) {
      failures.push(`ERROR  ${item.q} — ${(err as Error).message}`);
      continue;
    }
    latencies.push(performance.now() - startedAt);

    const firstRank = matches.findIndex((m) => isRelevant(m.generic_name, item.expect)) + 1;
    for (const k of K_VALUES) {
      if (firstRank > 0 && firstRank <= k) hits[k] = (hits[k] ?? 0) + 1;
    }
    if (firstRank > 0) reciprocalRankSum += 1 / firstRank;
    if (item.tag === 'urdu-script') urduHit1.push(firstRank > 0 && firstRank <= 1 ? 1 : 0);

    if (item.section) {
      const sectionOk = matches
        .slice(0, 3)
        .some((m) => m.section === item.section && isRelevant(m.generic_name, item.expect));
      sectionChecks.push(sectionOk ? 1 : 0);
      if (!sectionOk) {
        const got = matches.map((m) => m.section ?? '?').join(', ');
        console.log(`SECT  wanted ${item.section}, top sections: ${got}  — ${item.q}`);
        failures.push(`SECTION ${item.q}`);
      }
    }

    if (firstRank > 0) {
      const top = matches[firstRank - 1];
      const section = top?.section ? `/${top.section}` : '';
      console.log(`PASS  #${firstRank}  ${top?.generic_name}${section}  — ${item.q}`);
    } else {
      const top = matches[0];
      const seen = top ? `${top.generic_name}${top.section ? `/${top.section}` : ''}` : 'no results';
      console.log(`MISS  ${item.expect.join(' | ')} not in top-${EVAL_LIMIT} (top: ${seen})  — ${item.q}`);
      failures.push(item.q);
    }
  }

  const n = golden.length;
  const hitAt1 = (hits[1] ?? 0) / n;
  const hitAt3 = (hits[3] ?? 0) / n;
  const hitAt5 = (hits[5] ?? 0) / n;
  const mrr = reciprocalRankSum / n;
  const urduHitAt1 = urduHit1.length > 0 ? urduHit1.reduce((a, b) => a + b, 0) / urduHit1.length : 1;
  const sectionAt3 =
    sectionChecks.length > 0 ? sectionChecks.reduce((a, b) => a + b, 0) / sectionChecks.length : 1;

  console.log('\n=== RAG Retrieval Evaluation ===');
  console.log(`Queries:   ${n}`);
  console.log(`hit@1:     ${(hitAt1 * 100).toFixed(1)}%  (threshold ${(THRESHOLDS.hitAt1 * 100).toFixed(0)}%)`);
  console.log(`hit@3:     ${(hitAt3 * 100).toFixed(1)}%`);
  console.log(`hit@5:     ${(hitAt5 * 100).toFixed(1)}%  (threshold ${(THRESHOLDS.hitAt5 * 100).toFixed(0)}%)`);
  console.log(`MRR:       ${mrr.toFixed(3)}  (threshold ${THRESHOLDS.mrr.toFixed(2)})`);
  console.log(
    `Urdu hit@1:${(urduHitAt1 * 100).toFixed(1)}%  (${urduHit1.length} queries, threshold ${(THRESHOLDS.urduHitAt1 * 100).toFixed(0)}%)`
  );
  console.log(
    `Section@3: ${(sectionAt3 * 100).toFixed(1)}%  (${sectionChecks.length} queries, threshold ${(THRESHOLDS.sectionAt3 * 100).toFixed(0)}%)`
  );
  console.log(`Latency:   median ${median(latencies).toFixed(2)}ms per query (node:sqlite, in-memory)`);

  const failuresByMetric: string[] = [];
  if (hitAt1 < THRESHOLDS.hitAt1) failuresByMetric.push(`hit@1 ${(hitAt1 * 100).toFixed(1)}% < ${THRESHOLDS.hitAt1 * 100}%`);
  if (hitAt5 < THRESHOLDS.hitAt5) failuresByMetric.push(`hit@5 ${(hitAt5 * 100).toFixed(1)}% < ${THRESHOLDS.hitAt5 * 100}%`);
  if (mrr < THRESHOLDS.mrr) failuresByMetric.push(`MRR ${mrr.toFixed(3)} < ${THRESHOLDS.mrr}`);
  if (urduHitAt1 < THRESHOLDS.urduHitAt1) failuresByMetric.push(`Urdu hit@1 ${(urduHitAt1 * 100).toFixed(1)}% < ${THRESHOLDS.urduHitAt1 * 100}%`);
  if (sectionAt3 < THRESHOLDS.sectionAt3)
    failuresByMetric.push(`Section@3 ${(sectionAt3 * 100).toFixed(1)}% < ${THRESHOLDS.sectionAt3 * 100}%`);

  if (failuresByMetric.length > 0) {
    console.error(`\nFAIL: ${failuresByMetric.join('; ')}`);
    process.exit(1);
  }
  console.log('\nPASS: all retrieval metrics above threshold.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
