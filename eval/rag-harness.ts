/**
 * Shared setup for the RAG eval harnesses.
 *
 * Builds a real in-memory FTS5 index from the bundled monographs — the same
 * chunk table and weighted-BM25 SQL the app runs on device — so both the
 * deterministic retrieval eval and the LLM-as-judge quality eval measure the
 * real retrieval path, not a mock.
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
import type { ClinicalDbLike } from '../src/ai/rag';

export interface GoldenQuery {
  q: string;
  expect: string[];
  active?: string[];
  tag?: string;
  /** Section that should answer this query (checked within the top 3). */
  section?: string;
}

export function loadGolden(): GoldenQuery[] {
  const goldenPath = path.join(__dirname, 'rag-golden.json');
  return JSON.parse(fs.readFileSync(goldenPath, 'utf8')) as GoldenQuery[];
}

export function buildSeededDb(): ClinicalDbLike {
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
