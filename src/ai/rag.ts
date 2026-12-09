/**
 * On-Device Clinical Knowledge Retrieval Engine (RAG)
 * Utilizes SQLite FTS5 full-text search with BM25 keyword relevance ranking
 * over section-level chunks of an authoritative drug monograph knowledge base.
 *
 * Runs 100% on-device (<2ms latency), completely offline, and free of token costs.
 *
 * Pipeline (mirrors the production reference architecture):
 *   1. Query construction  — entity/topic extraction, brand aliases, Urdu script
 *   2. Retrieval           — weighted BM25 over chunks (name columns dominate)
 *   3. Reranking           — deterministic score: name hit + intent-section fit + BM25
 *   4. Graceful fallbacks  — ordered LIKE on chunks, then bundled in-memory chunks
 */

import { DRUG_MONOGRAPHS } from '../db/schemas/drugMonographs';
import { SOUTH_ASIAN_BRAND_TO_GENERIC } from '../constants/medical';
import {
  MONOGRAPH_SECTIONS,
  buildMonographChunks,
  type MonographChunk,
  type MonographSection,
  SECTION_LABELS,
} from '../db/schemas/monographChunks';
import type { SQLiteDatabase } from 'expo-sqlite';

export interface ClinicalMonographMatch {
  id?: string;
  generic_name: string;
  brand_names: string;
  drug_class: string;
  content: string;
  /** Which clinical section this chunk came from (food, contraindications, ...) */
  section?: MonographSection;
  chunk_id?: string;
  rank?: number;
  score?: number;
}

export interface RagSearchResult {
  matches: ClinicalMonographMatch[];
  queryUsed: string | null;
  retrievalStrategy: 'fts5_bm25' | 'sql_like_fallback' | 'in_memory_fallback';
}

/** Minimal DB surface shared by expo-sqlite and the eval harness (node:sqlite). */
export interface ClinicalDbLike {
  getAllAsync<T = unknown>(sql: string, params?: (string | number | null)[]): Promise<T[]>;
}

export type QueryIntent = 'food' | 'timing' | 'interactions' | 'side_effects' | 'safety' | 'indication' | 'administration' | null;

/** Common English and Urdu stopwords to prevent false-positive token matches */
const STOPWORDS = new Set([
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'am', 'an', 'and', 'any', 'are', 'as', 'at',
  'be', 'because', 'been', 'before', 'being', 'below', 'between', 'both', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'doing', 'down', 'during',
  'each', 'few', 'fine', 'for', 'from', 'further',
  'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers', 'herself', 'him', 'himself', 'his', 'how',
  'i', 'if', 'in', 'into', 'is', 'it', 'its', 'itself',
  'just', 'like', 'make', 'me', 'more', 'most', 'my', 'myself',
  'no', 'nor', 'not', 'now', 'of', 'off', 'on', 'once', 'only', 'or', 'other', 'ought', 'our', 'ours', 'ourselves', 'out', 'over', 'own',
  'same', 'she', 'should', 'so', 'some', 'such',
  'than', 'that', 'the', 'their', 'theirs', 'them', 'themselves', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to', 'too',
  'under', 'until', 'up', 'very',
  'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'whom', 'why', 'with', 'would',
  'you', 'your', 'yours', 'yourself', 'yourselves',
  // Urdu function words (script)
  'کے', 'کا', 'کی', 'میں', 'ساتھ', 'سے', 'ہے', 'ہیں', 'ہوں', 'کیا', 'کیسے', 'کیوں',
  'لے', 'سکتا', 'سکتی', 'کر', 'کرنا', 'ایک', 'یہ', 'وہ', 'پر', 'کو', 'نے', 'تو', 'بھی',
  'اور', 'یا', 'نہیں', 'کہ', 'لیا', 'رہا', 'رہی',
]);

/**
 * Words that appear inside generic names as salts/esters, not as the active
 * ingredient. Treating "calcium" (from "Atorvastatin Calcium") or "sodium"
 * (from "Warfarin Sodium") as drugs poisons the FTS query and drags the
 * wrong monographs into the ranking.
 */
const NON_ENTITY_TOKENS = new Set([
  'calcium', 'sodium', 'potassium', 'acid', 'hydrochloride', 'sulfate', 'sulphate',
  'phosphate', 'maleate', 'besylate', 'fumarate', 'oxalate', 'bisulfate', 'chloride',
  'complex', 'vitamin', 'divalproex',
]);

/**
 * Common Urdu-script spellings for the bundled monographs. The monograph
 * content is English, so script queries must be mapped to the canonical
 * English token before retrieval. (Roman Urdu works via BRAND_MAP.)
 */
const URDU_DRUG_ALIASES: Record<string, string> = {
  'پیراسیٹامول': 'paracetamol',
  'پیراسٹامول': 'paracetamol',
  'سیپروفلوکساسین': 'ciprofloxacin',
  'اموکسیسلین': 'amoxicillin',
  'اموکسیسیلن': 'amoxicillin',
  'میٹفارمین': 'metformin',
  'میٹفورمن': 'metformin',
  'آئبوپروفن': 'ibuprofen',
  'ابوپروفن': 'ibuprofen',
  'اسپرین': 'aspirin',
  'وارفرین': 'warfarin',
  'اومیپرازول': 'omeprazole',
  'ایزیتھرومائسن': 'azithromycin',
  'ازیٹھرومائسن': 'azithromycin',
  'لیووتھائروکسین': 'levothyroxine',
  'ایٹورواسٹیٹن': 'atorvastatin',
  'ڈیکلوفینک': 'diclofenac',
  'ٹرامادول': 'tramadol',
  'لوسارٹن': 'losartan',
  'املوڈیپین': 'amlodipine',
  'سیٹریزین': 'cetirizine',
  'اینالاپریل': 'enalapril',
  'مونٹیلوکاسٹ': 'montelukast',
  'آئرن': 'iron',
};

/** Clinical topic synonyms across English, Urdu script, and Roman Urdu */
const CLINICAL_TOPIC_SYNONYMS: Record<string, string[]> = {
  milk: ['milk', 'dairy', 'calcium', 'yogurt', 'yoghurt', 'cheese', 'doodh', 'dahi', 'دودھ', 'دہی'],
  food: ['food', 'meal', 'meals', 'eating', 'stomach', 'empty stomach', 'khana', 'nashta', 'bhojan', 'کھانا', 'کھانے', 'ناشتہ'],
  alcohol: ['alcohol', 'wine', 'beer', 'liquor', 'drinking', 'sharab', 'شراب'],
  pregnancy: ['pregnancy', 'pregnant', 'breastfeeding', 'nursing', 'lactation', 'hamal', 'حمل', 'رضاعت'],
  interactions: ['interaction', 'interactions', 'together', 'combine', 'taking with', 'concurrent', 'milakar', 'ek sath', 'تعامل', 'ایک ساتھ'],
  timing: ['morning', 'night', 'bedtime', 'evening', 'subah', 'raat', 'schedule', 'timing', 'time', 'empty stomach', 'khali pet', 'صبح', 'رات', 'خالی پیٹ'],
  side_effects: ['side effect', 'side effects', 'nausea', 'vomiting', 'headache', 'dizziness', 'rash', 'allergy', 'nuksan', 'ضمنی اثرات', 'مضر اثرات', 'الٹی', 'چکر'],
};

/**
 * English search anchors per topic. Urdu-script and Roman-Urdu synonyms never
 * enter the FTS query themselves — the monograph text is English, so a raw
 * phrase like "مضر اثرات" would AND against nothing and kill retrieval.
 */
const TOPIC_ENGLISH_TERMS: Record<string, string[]> = {
  milk: ['milk', 'calcium', 'dairy', 'food'],
  food: ['food', 'meal'],
  alcohol: ['alcohol'],
  pregnancy: ['pregnancy', 'breastfeeding'],
  interactions: ['interaction', 'concurrent'],
  timing: ['morning', 'bedtime', 'evening', 'night'],
  side_effects: [],
};

/** Roman-Urdu topic words that would also never match English FTS content. */
const NON_ENGLISH_TOPIC_WORDS = new Set([
  'doodh', 'dahi', 'khana', 'nashta', 'bhojan', 'sharab', 'hamal', 'milakar', 'ek sath',
  'subah', 'raat', 'khali pet', 'nuksan',
]);

/** ASCII words match by substring (so "interact" catches "interaction");
 * Arabic-script words need word boundaries — naive includes() matched "رات"
 * (night) inside "اثرات" (effects) and routed side-effect questions to timing. */
function containsTerm(haystack: string, term: string): boolean {
  if (!term) return false;
  if (/^[\x00-\x7F]+$/.test(term)) return haystack.includes(term);
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(haystack);
}

function isEnglishTopicWord(synonym: string): boolean {
  return !/[\u0600-\u06FF]/.test(synonym) && !NON_ENGLISH_TOPIC_WORDS.has(synonym);
}

/** Intent keyword lists, checked in this order (first hit wins). */
const INTENT_KEYWORDS: { intent: Exclude<QueryIntent, null>; words: string[] }[] = [
  {
    intent: 'food',
    words: ['milk', 'dairy', 'yogurt', 'yoghurt', 'cheese', 'calcium', 'food', 'meal', 'meals', 'eating', 'tea', 'chai', 'coffee', 'juice', 'alcohol', 'wine', 'beer', 'drinking', 'khana', 'nashta', 'bhojan', 'doodh', 'dahi', 'sharab', 'کھانا', 'کھانے', 'دودھ', 'دہی', 'ناشتہ', 'شراب'],
  },
  {
    intent: 'timing',
    words: ['morning', 'night', 'bedtime', 'evening', 'subah', 'raat', 'schedule', 'timing', 'time', 'before bed', 'empty stomach', 'khali pet', 'صبح', 'رات', 'خالی پیٹ'],
  },
  {
    intent: 'interactions',
    words: ['interaction', 'interact', 'together', 'combine', 'concurrent', 'milakar', 'ek sath', 'تعامل', 'ایک ساتھ'],
  },
  {
    intent: 'side_effects',
    words: [
      'side effect', 'side effects', 'adverse', 'nuksan', 'nausea', 'vomiting', 'headache', 'dizziness', 'rash', 'allergy',
      // symptoms patients actually ask about
      'pain', 'swelling', 'edema', 'oedema', 'cough', 'drowsiness', 'drowsy', 'sleepy', 'sedation', 'toxicity',
      'bleeding', 'bruising', 'hair loss', 'tremor', 'itching', 'itch', 'fever', 'sweating', 'diarrhea', 'diarrhoea',
      'constipation', 'weight gain', 'weight loss', 'stomach', 'dard', 'khujli', 'سوجن', 'کھانسی', 'درد', 'ضمنی اثرات', 'مضر اثرات', 'الٹی', 'چکر',
    ],
  },
  {
    intent: 'safety',
    words: [
      'safe', 'safety', 'pregnancy', 'pregnant', 'breastfeeding', 'contraindication', 'avoid', 'risk',
      'kidney', 'renal', 'liver', 'seizure', 'محفوظ', 'حمل', 'گردہ', 'گردے',
    ],
  },
  {
    intent: 'indication',
    words: ['used for', 'use of', 'indication', 'what is it for', 'what is this for', 'kis liye', 'کا استعمال', 'کس لیے'],
  },
  {
    intent: 'administration',
    words: ['how to use', 'how do i use', 'how to take', 'how should i take', 'inhaler technique', 'technique', 'spacer', 'puff', 'puffs', 'کیسے استعمال'],
  },
];

/** Which sections answer each intent; index 0 is the primary section. */
const INTENT_SECTIONS: Record<Exclude<QueryIntent, null>, MonographSection[]> = {
  food: ['food_interactions'],
  timing: ['food_interactions', 'precautions'],
  interactions: ['severe_interactions', 'contraindications'],
  side_effects: ['side_effects'],
  safety: ['contraindications', 'severe_interactions', 'precautions'],
  indication: ['indications'],
  administration: ['precautions'],
};

/** Pre-indexed known generic names from monographs for exact token matching */
const KNOWN_GENERIC_TOKENS = new Set<string>();
for (const m of DRUG_MONOGRAPHS) {
  const parts = m.generic_name.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/);
  for (const p of parts) {
    if (p.length >= 3 && !STOPWORDS.has(p) && !NON_ENTITY_TOKENS.has(p) && !/^\d/.test(p)) {
      KNOWN_GENERIC_TOKENS.add(p);
    }
  }
}

/** Pre-indexed fast brand map combining formulary constants and common brands */
const BRAND_MAP: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(SOUTH_ASIAN_BRAND_TO_GENERIC).map(([brand, generics]) => [
      brand.toLowerCase(),
      generics[0] ?? brand,
    ])
  ),
  novidat: 'ciprofloxacin',
  cipro: 'ciprofloxacin',
  ciprobay: 'ciprofloxacin',
  cravit: 'levofloxacin',
  panadol: 'paracetamol',
  calpol: 'paracetamol',
  febrol: 'paracetamol',
  brufen: 'ibuprofen',
  motrin: 'ibuprofen',
  advil: 'ibuprofen',
  nurofen: 'ibuprofen',
  voltral: 'diclofenac',
  voltaren: 'diclofenac',
  caflam: 'diclofenac',
  cataflam: 'diclofenac',
  ponstan: 'mefenamic acid',
  synflex: 'naproxen',
  aleve: 'naproxen',
  celebrex: 'celecoxib',
  ultram: 'tramadol',
  glucophage: 'metformin',
  risek: 'omeprazole',
  losec: 'omeprazole',
  prilosec: 'omeprazole',
  nexum: 'esomeprazole',
  zopent: 'pantoprazole',
  eziday: 'losartan',
  cozaar: 'losartan',
  norvasc: 'amlodipine',
  amcard: 'amlodipine',
  lipitor: 'atorvastatin',
  atorva: 'atorvastatin',
  crestor: 'rosuvastatin',
  rovista: 'rosuvastatin',
  augmentin: 'amoxicillin',
  amoxil: 'amoxicillin',
  flagyl: 'metronidazole',
  azomax: 'azithromycin',
  zithromax: 'azithromycin',
  ventolin: 'salbutamol',
  myteka: 'montelukast',
  singulair: 'montelukast',
  lexapro: 'escitalopram',
  cipralex: 'escitalopram',
  concor: 'bisoprolol',
  plavix: 'clopidogrel',
  lowplat: 'clopidogrel',
  disprin: 'aspirin',
  loprin: 'aspirin',
  coumadin: 'warfarin',
  indrop: 'cholecalciferol',
  sunny: 'cholecalciferol',
  eltroxin: 'levothyroxine',
  thyroxine: 'levothyroxine',
  rocephin: 'ceftriaxone',
  caricef: 'cefixime',
  suprax: 'cefixime',
  klaricid: 'clarithromycin',
  vibramycin: 'doxycycline',
  diflucan: 'fluconazole',
  renitec: 'enalapril',
  zestril: 'lisinopril',
  prinivil: 'lisinopril',
  lasix: 'furosemide',
  aldactone: 'spironolactone',
  lanoxin: 'digoxin',
  zyloric: 'allopurinol',
  goutnil: 'colchicine',
  deltacortril: 'prednisolone',
  zyrtec: 'cetirizine',
  rigix: 'cetirizine',
  softin: 'loratadine',
  claritin: 'loratadine',
  xanax: 'alprazolam',
  rivotril: 'clonazepam',
  valium: 'diazepam',
  lyrica: 'pregabalin',
  neurontin: 'gabapentin',
  tegretol: 'carbamazepine',
  epival: 'sodium valproate',
  xarelto: 'rivaroxaban',
  iberet: 'iron',
  maltofer: 'iron',
  flomax: 'tamsulosin',
  xatral: 'tamsulosin',
  amaryl: 'glimepiride',
  januvia: 'sitagliptin',
  jardiance: 'empagliflozin',
};

function getDbInstance(): SQLiteDatabase | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getDatabase } = require('../db/database') as typeof import('../db/database');
    return getDatabase();
  } catch {
    return null;
  }
}

/** Detect what the question is really asking, so the reranker can prefer
 * the matching clinical section over a section that merely shares words. */
export function detectQueryIntent(rawQuery: string): QueryIntent {
  if (!rawQuery) return null;
  const lower = rawQuery.toLowerCase();
  for (const { intent, words } of INTENT_KEYWORDS) {
    if (words.some((w) => containsTerm(lower, w))) return intent;
  }
  return null;
}

export interface ParsedFtsQuery {
  ftsQuery: string | null;
  fallbackTerms: string[];
  /** Canonical drug tokens the query is about (aliases resolved). */
  matchedDrugs: string[];
  intent: QueryIntent;
}

function firstSearchableToken(name: string): string | null {
  const parts = name.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/);
  for (const p of parts) {
    if (
      p.length >= 3 &&
      !/^\d/.test(p) &&
      !['mg', 'ml', 'mcg', 'tab', 'tabs', 'capsule', 'caps', 'tablet', 'tablets'].includes(p) &&
      !NON_ENTITY_TOKENS.has(p)
    ) {
      return p;
    }
  }
  return null;
}

/**
 * Construct a sanitized SQLite FTS5 query with entity/topic extraction.
 * Unicode-aware cleaning keeps Urdu script intact (it used to be stripped,
 * which silently disabled retrieval for every Urdu-script question).
 */
export function buildFtsMatchQuery(
  rawQuery: string,
  activeMedicineNames: string[] = []
): ParsedFtsQuery {
  const intent = detectQueryIntent(rawQuery);
  if (!rawQuery || typeof rawQuery !== 'string') {
    return { ftsQuery: null, fallbackTerms: [], matchedDrugs: [], intent };
  }

  const cleaned = rawQuery
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return { ftsQuery: null, fallbackTerms: [], matchedDrugs: [], intent };

  const words = cleaned.split(' ').filter(Boolean);
  const matchedDrugs = new Set<string>();
  const matchedTopics = new Set<string>();

  // Urdu-script drug spellings -> canonical English token
  for (const [urdu, generic] of Object.entries(URDU_DRUG_ALIASES)) {
    if (containsTerm(cleaned, urdu)) matchedDrugs.add(generic);
  }

  // Tokenize active prescription medicine names, remembering the first
  // searchable token per medicine so pronoun binding stays per-medicine.
  const activeMedTokens = new Map<string, string>();
  const activeMedFirstToken = new Map<string, string>();
  for (const med of activeMedicineNames) {
    if (!med) continue;
    const first = firstSearchableToken(med);
    if (first && !activeMedFirstToken.has(med)) activeMedFirstToken.set(med, first);
    const parts = med.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/);
    for (const p of parts) {
      if (
        p.length >= 3 &&
        !/^\d/.test(p) &&
        !['mg', 'ml', 'mcg', 'tab', 'tabs', 'capsule', 'caps'].includes(p) &&
        !NON_ENTITY_TOKENS.has(p)
      ) {
        activeMedTokens.set(p, med);
      }
    }
  }

  // 1. Check user words against recognized drugs
  for (const word of words) {
    if (STOPWORDS.has(word)) continue;

    if (activeMedTokens.has(word)) {
      matchedDrugs.add(word);
      if (BRAND_MAP[word]) matchedDrugs.add(BRAND_MAP[word]!);
    }

    if (BRAND_MAP[word]) {
      matchedDrugs.add(BRAND_MAP[word]!);
      matchedDrugs.add(word);
    }

    if (KNOWN_GENERIC_TOKENS.has(word)) {
      matchedDrugs.add(word);
    }
  }

  // 2. Contextual pronoun binding: "this", "my medicine", "ye dawai" with no
  // explicit drug binds to the active prescriptions (up to three distinct
  // medicines — a single arbitrary pick dropped the right one in multi-drug
  // regimens).
  const CONTEXT_PRONOUNS = ['this', 'my', 'medicine', 'medication', 'meds', 'pill', 'pills', 'tablet', 'tablets', 'dawa', 'dawai', 'goli', 'yeh', 'ye', 'یہ', 'دوا', 'گولی'];
  const hasContextReference = words.some((w) => CONTEXT_PRONOUNS.includes(w));
  if (matchedDrugs.size === 0 && hasContextReference && activeMedFirstToken.size > 0) {
    let bound = 0;
    for (const [, token] of activeMedFirstToken) {
      if (matchedDrugs.has(token)) continue;
      matchedDrugs.add(token);
      if (BRAND_MAP[token]) matchedDrugs.add(BRAND_MAP[token]!);
      bound++;
      if (bound >= 3) break;
    }
  }

  // 3. Check clinical topics (English, Urdu script, Roman Urdu). Non-English
  // synonyms contribute the topic's English anchors instead of the raw word,
  // which would otherwise AND against nothing in the English FTS index.
  for (const [topic, synonyms] of Object.entries(CLINICAL_TOPIC_SYNONYMS)) {
    let topicHit = false;
    for (const syn of synonyms) {
      if (containsTerm(cleaned, syn)) {
        topicHit = true;
        if (isEnglishTopicWord(syn)) matchedTopics.add(syn);
      }
    }
    if (topicHit) {
      for (const en of TOPIC_ENGLISH_TERMS[topic] ?? []) matchedTopics.add(en);
    }
  }

  const drugArray = Array.from(matchedDrugs);
  const topicArray = Array.from(matchedTopics);

  const quoteList = (values: string[]) =>
    values.length === 1
      ? `"${values[0]}"`
      : `(${values.map((v) => `"${v}"`).join(' OR ')})`;

  // Both drug and topic detected -> "drug" AND ("milk" OR "calcium" OR ...)
  if (drugArray.length > 0 && topicArray.length > 0) {
    return {
      ftsQuery: `${quoteList(drugArray)} AND ${quoteList(topicArray)}`,
      fallbackTerms: [...drugArray, ...topicArray],
      matchedDrugs: drugArray,
      intent,
    };
  }

  if (drugArray.length > 0) {
    return { ftsQuery: quoteList(drugArray), fallbackTerms: drugArray, matchedDrugs: drugArray, intent };
  }

  if (topicArray.length > 0) {
    return { ftsQuery: quoteList(topicArray), fallbackTerms: topicArray, matchedDrugs: [], intent };
  }

  // Fallback to significant user terms (length >= 4) not in stopwords
  const significant = words.filter((w) => w.length >= 4 && !STOPWORDS.has(w));
  if (significant.length > 0) {
    return {
      ftsQuery: quoteList(significant),
      fallbackTerms: significant,
      matchedDrugs: [],
      intent,
    };
  }

  return { ftsQuery: null, fallbackTerms: [], matchedDrugs: [], intent };
}

/** Bundled chunks — the in-memory fallback when the DB (or its FTS index)
 * is unavailable, e.g. in unit tests or a mid-upgrade database. */
const MEMORY_CHUNKS: MonographChunk[] = buildMonographChunks(DRUG_MONOGRAPHS);

interface ChunkRow {
  id: string;
  monograph_id: string;
  generic_name: string;
  brand_names: string;
  drug_class: string;
  section: string;
  content: string;
  rank?: number | null;
}

function isSection(value: string): value is MonographSection {
  return (MONOGRAPH_SECTIONS as readonly string[]).includes(value);
}

/**
 * Reranking stage: BM25 alone lets a distractor monograph win whenever it
 * repeats a topic word more often. The final score puts an explicit drug-name
 * match first, then the section that answers the question's intent:
 *
 *   name hit (3) + primary intent section (2) or secondary (1) + BM25 (<=1)
 */
/**
 * Does a chunk's own name fields identify this drug? Compared per generic/brand
 * segment, not as a raw substring: Sitagliptin's brand list contains
 * "Janumet (with Metformin)", which must not count as a Metformin name hit.
 */
function drugInNameFields(row: ChunkRow, drug: string): boolean {
  const d = drug.toLowerCase();
  const segments = [row.generic_name, row.brand_names]
    .join(',')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .split(/[\/,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return segments.some((s) => s === d || s.startsWith(`${d} `));
}

function rerankChunks(
  rows: ChunkRow[],
  matchedDrugs: string[],
  intent: QueryIntent,
  limit: number
): ClinicalMonographMatch[] {
  const wantedSections = intent ? INTENT_SECTIONS[intent] : [];

  const scored = rows.map((row, order) => {
    const nameHit = matchedDrugs.some((d) => drugInNameFields(row, d)) ? 3 : 0;
    let intentBoost = 0;
    if (intent) {
      const at = wantedSections.indexOf(row.section as MonographSection);
      if (at === 0) intentBoost = 2;
      else if (at > 0) intentBoost = 1;
    }
    const bm25 = 1 / (1 + order);
    return {
      row,
      order,
      score: nameHit + intentBoost + bm25,
    };
  });

  // Keep the best chunk per monograph so one verbose drug cannot crowd out
  // the second drug in a two-drug safety question.
  const bestByMonograph = new Map<string, { row: ChunkRow; order: number; score: number }>();
  for (const entry of scored) {
    const existing = bestByMonograph.get(entry.row.monograph_id);
    if (!existing || entry.score > existing.score) {
      bestByMonograph.set(entry.row.monograph_id, entry);
    }
  }

  const ranked = Array.from(bestByMonograph.values()).sort(
    (a, b) => (b.score - a.score) || (a.order - b.order)
  );

  // A single-drug question ("celebrex stomach") had only one monograph to
  // dedupe to, so the model got one chunk and filled the rest from general
  // knowledge. After all drugs get their best chunk, top up with the next
  // chunks of the same drugs, one per section — multi-drug questions still
  // keep every distinct drug first.
  if (ranked.length < limit) {
    const used = new Set(ranked.map((e) => e.row.id));
    const seenSection = new Set(ranked.map((e) => `${e.row.monograph_id}|${e.row.section}`));
    const extras = scored
      .filter((e) => !used.has(e.row.id) && !seenSection.has(`${e.row.monograph_id}|${e.row.section}`))
      .sort((a, b) => (b.score - a.score) || (a.order - b.order));
    for (const extra of extras) {
      if (ranked.length >= limit) break;
      ranked.push(extra);
      seenSection.add(`${extra.row.monograph_id}|${extra.row.section}`);
    }
  }

  return ranked.slice(0, limit).map(({ row, score }) => ({
      id: row.monograph_id,
      generic_name: row.generic_name,
      brand_names: row.brand_names,
      drug_class: row.drug_class,
      content: row.content,
      section: isSection(row.section) ? row.section : undefined,
      chunk_id: row.id,
      rank: typeof row.rank === 'number' ? row.rank : undefined,
      score,
    }));
}

const CHUNK_COLUMNS =
  'c.id, c.monograph_id, c.generic_name, c.brand_names, c.drug_class, c.section, c.content';

// Content columns dominate the ranking: a match on the drug's name means far
// more than a passing mention of the same word deep in another drug's text.
const BM25_EXPR = 'bm25(drug_monograph_chunks_fts, 10.0, 8.0, 4.0, 6.0, 1.0)';

/**
 * DB-backed retrieval: weighted FTS5 first, then an ordered LIKE fallback on
 * chunks (name columns before free text). Returns [] when both fail so the
 * caller can use the bundled in-memory chunks.
 */
export async function searchClinicalKnowledgeWithDb(
  db: ClinicalDbLike,
  rawQuery: string,
  options: { limit?: number; activeMedicines?: string[] } = {}
): Promise<ClinicalMonographMatch[]> {
  const limit = options.limit ?? 2;
  const parsed = buildFtsMatchQuery(rawQuery, options.activeMedicines ?? []);
  if (!parsed.ftsQuery) return [];

  // 1. Primary: weighted BM25 over chunks. Two passes:
  //    a) entity pass — every chunk of a recognized drug, regardless of topic
  //    b) combined pass — drug AND topic, surfacing section-specific matches
  //    The old single AND query dropped the drug entirely when its own text did
  //    not repeat the topic word ("warfarin and ibuprofen together" never
  //    returned Warfarin). Reranking then picks the best section per drug.
  const quoted = (values: string[]) =>
    values.map((v) => `"${v}"`).join(' OR ');
  const ftsQueries = new Set<string>();
  if (parsed.matchedDrugs.length > 0) ftsQueries.add(quoted(parsed.matchedDrugs));
  ftsQueries.add(parsed.ftsQuery);

  const ftsRows = new Map<string, ChunkRow>();
  for (const match of ftsQueries) {
    try {
      const rows = await db.getAllAsync<ChunkRow>(
        `SELECT ${CHUNK_COLUMNS}, ${BM25_EXPR} AS rank
         FROM drug_monograph_chunks_fts
         JOIN drug_monograph_chunks c ON c.rowid = drug_monograph_chunks_fts.rowid
         WHERE drug_monograph_chunks_fts MATCH ?
         ORDER BY ${BM25_EXPR} ASC
         LIMIT ?`,
        [match, limit * 4]
      );
      rows.forEach((r) => {
        if (!ftsRows.has(r.id)) ftsRows.set(r.id, r);
      });
    } catch {
      // FTS table unavailable — fall through to LIKE.
    }
  }
  if (ftsRows.size > 0) {
    return rerankChunks(Array.from(ftsRows.values()), parsed.matchedDrugs, parsed.intent, limit);
  }

  // 2. Ordered LIKE fallback: name matches first, then content matches.
  // (The old fallback returned table-insertion order, so "warfarin" fetched
  // every monograph that merely mentions warfarin.)
  const escapeLike = (term: string) => `%${term.replace(/[%_]/g, ' ')}%`;
  const nameTerms = parsed.matchedDrugs.length > 0 ? parsed.matchedDrugs : parsed.fallbackTerms.slice(0, 2);
  const seen = new Map<string, ChunkRow>();
  try {
    if (nameTerms.length > 0) {
      const where = nameTerms.map(() => 'c.generic_name LIKE ? OR c.brand_names LIKE ?').join(' OR ');
      const params = nameTerms.flatMap((t) => [escapeLike(t), escapeLike(t)]);
      const rows = await db.getAllAsync<ChunkRow>(
        `SELECT ${CHUNK_COLUMNS} FROM drug_monograph_chunks c WHERE ${where} LIMIT ?`,
        [...params, limit * 4]
      );
      rows.forEach((r) => seen.set(r.id, r));
    }
    if (seen.size < limit && parsed.fallbackTerms.length > 0) {
      const contentTerms = parsed.fallbackTerms.slice(0, 3);
      const where = contentTerms.map(() => 'c.content LIKE ?').join(' OR ');
      const rows = await db.getAllAsync<ChunkRow>(
        `SELECT ${CHUNK_COLUMNS} FROM drug_monograph_chunks c WHERE ${where} LIMIT ?`,
        [...contentTerms.map(escapeLike), limit * 4]
      );
      rows.forEach((r) => {
        if (!seen.has(r.id)) seen.set(r.id, r);
      });
    }
  } catch {
    return [];
  }

  return rerankChunks(Array.from(seen.values()), parsed.matchedDrugs, parsed.intent, limit);
}

/** In-memory chunk search (no DB): mirrors the DB path's scoring so tests
 * and failover devices see the same behaviour. */
function searchChunksInMemory(parsed: ParsedFtsQuery, limit: number): ClinicalMonographMatch[] {
  const terms = parsed.fallbackTerms;
  if (terms.length === 0) return [];

  const candidates: { row: ChunkRow; hits: number }[] = [];
  for (const chunk of MEMORY_CHUNKS) {
    const hay = `${chunk.generic_name} ${chunk.brand_names} ${chunk.drug_class} ${chunk.section} ${chunk.content}`.toLowerCase();
    let hits = 0;
    for (const term of terms) {
      if (hay.includes(term.toLowerCase())) hits++;
    }
    if (hits > 0) {
      candidates.push({
        row: {
          id: chunk.id,
          monograph_id: chunk.monograph_id,
          generic_name: chunk.generic_name,
          brand_names: chunk.brand_names,
          drug_class: chunk.drug_class,
          section: chunk.section,
          content: chunk.content,
        },
        hits,
      });
    }
  }

  candidates.sort((a, b) => b.hits - a.hits);
  return rerankChunks(candidates.map((c) => c.row), parsed.matchedDrugs, parsed.intent, limit);
}

/**
 * Execute on-device RAG retrieval over the SQLite chunk table.
 * Falls back: weighted FTS5 -> ordered LIKE -> bundled in-memory chunks.
 */
export async function searchClinicalKnowledge(
  rawQuery: string,
  options: { limit?: number; activeMedicines?: string[] } = {}
): Promise<ClinicalMonographMatch[]> {
  const limit = options.limit ?? 2;
  const db = getDbInstance();

  if (db) {
    try {
      const matches = await searchClinicalKnowledgeWithDb(
        db as unknown as ClinicalDbLike,
        rawQuery,
        options
      );
      if (matches.length > 0) return matches;
    } catch {
      // Fall through to the bundled chunks.
    }
  }

  return searchChunksInMemory(buildFtsMatchQuery(rawQuery, options.activeMedicines ?? []), limit);
}

/**
 * Format retrieved clinical chunks into authoritative prompt grounding text.
 */
export function formatRagContextForPrompt(matches: ClinicalMonographMatch[]): string {
  if (!matches || matches.length === 0) return '';

  const chunks = matches.map((m, idx) => {
    const sectionLabel = m.section ? SECTION_LABELS[m.section] : 'Overview';
    return `### Reference ${idx + 1}: ${m.generic_name} — ${sectionLabel} (${m.drug_class})
**Brand Names**: ${m.brand_names}
**Clinical Monograph**:
${m.content}`;
  });

  return `[VERIFIED CLINICAL REFERENCE (ON-DEVICE RAG - BM25)]
The following authoritative clinical monograph sections were retrieved from the local clinical database:
${chunks.join('\n\n')}

INSTRUCTIONS:
1. Ground your answer strictly in these verified clinical monographs and the patient's verified prescriptions.
2. If the user asks about food, drink, dairy, or co-administration, quote or follow the specific guidelines above.
3. Clearly state contraindications or interaction risks mentioned in the monographs.
4. Name the medicine (and section) each fact comes from, so the patient can see the source of the guidance.`;
}
