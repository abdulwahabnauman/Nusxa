import {
  buildFtsMatchQuery,
  detectQueryIntent,
  formatRagContextForPrompt,
  searchClinicalKnowledge,
  ClinicalMonographMatch,
} from '../rag';
import { getDatabase } from '../../db/database';

jest.mock('../../db/database', () => ({
  getDatabase: jest.fn(),
}));

const chunkRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'mono_metformin:food_interactions',
  monograph_id: 'mono_metformin',
  generic_name: 'Metformin',
  brand_names: 'Glucophage',
  drug_class: 'Biguanide',
  section: 'food_interactions',
  content: 'Take with food to minimize GI upset.',
  rank: -2.5,
  ...overrides,
});

describe('Clinical Knowledge Retrieval (chunked FTS5 + rerank)', () => {
  describe('buildFtsMatchQuery', () => {
    it('constructs an exact drug AND topic FTS5 query for ciprofloxacin and milk', () => {
      const result = buildFtsMatchQuery('Can I take ciprofloxacin with milk?');
      expect(result.ftsQuery).not.toBeNull();
      expect(result.ftsQuery).toContain('"ciprofloxacin"');
      expect(result.ftsQuery).toContain('AND');
      expect(result.ftsQuery).toContain('"milk"');
      expect(result.ftsQuery).toContain('"calcium"');
      expect(result.fallbackTerms).toContain('ciprofloxacin');
      expect(result.fallbackTerms).toContain('milk');
      expect(result.intent).toBe('food');
    });

    it('resolves Pakistani brand names (Novidat) and Roman Urdu terms (doodh)', () => {
      const result = buildFtsMatchQuery('kya me novidat doodh k sath le skta hu?');
      expect(result.ftsQuery).not.toBeNull();
      expect(result.ftsQuery).toContain('"ciprofloxacin"');
      expect(result.ftsQuery).toContain('"novidat"');
      expect(result.ftsQuery).toContain('AND');
      // Roman-Urdu topic words are translated to English anchors: the FTS
      // index holds English monograph text, so "doodh" itself matches nothing.
      expect(result.ftsQuery).toContain('"milk"');
      expect(result.ftsQuery).not.toContain('"doodh"');
    });

    it('maps Urdu-script topics to English anchors instead of raw script', () => {
      const result = buildFtsMatchQuery('دودھ کے ساتھ سیپروفلوکساسین لے سکتا ہوں؟');
      expect(result.ftsQuery).not.toBeNull();
      expect(result.ftsQuery).toContain('"ciprofloxacin"');
      expect(result.ftsQuery).toContain('"milk"');
      expect(result.ftsQuery).not.toContain('"دودھ"');
    });

    it('maps a pure Urdu-script generic name without any topic', () => {
      const result = buildFtsMatchQuery('پیراسیٹامول کے مضر اثرات');
      expect(result.ftsQuery).not.toBeNull();
      expect(result.ftsQuery).toContain('"paracetamol"');
      expect(result.intent).toBe('side_effects');
    });

    it('sanitizes special characters to prevent SQLite FTS5 syntax errors', () => {
      const result = buildFtsMatchQuery('Can I take ciprofloxacin with milk??? (urgent!! * / test)');
      expect(result.ftsQuery).not.toBeNull();
      expect(result.ftsQuery).not.toContain('?');
      expect(result.ftsQuery).not.toContain('!');
      expect(result.ftsQuery).not.toContain('*');
    });

    it('identifies multiple drugs in a combination safety question', () => {
      const result = buildFtsMatchQuery('Is Panadol safe to take with Brufen?');
      expect(result.ftsQuery).toContain('"paracetamol"');
      expect(result.ftsQuery).toContain('"panadol"');
      expect(result.ftsQuery).toContain('"ibuprofen"');
      expect(result.ftsQuery).toContain('"brufen"');
      expect(result.matchedDrugs).toEqual(expect.arrayContaining(['paracetamol', 'ibuprofen']));
    });

    it('does not treat generic-name salts as drug entities (calcium)', () => {
      const result = buildFtsMatchQuery('levothyroxine with calcium');
      expect(result.matchedDrugs).toContain('levothyroxine');
      expect(result.matchedDrugs).not.toContain('calcium');
    });

    it('matches user active prescription medicines passed in options', () => {
      const result = buildFtsMatchQuery('how should i take this medicine with food?', ['Metformin 500mg']);
      expect(result.ftsQuery).not.toBeNull();
      expect(result.ftsQuery).toContain('metformin');
      expect(result.ftsQuery).toContain('food');
    });

    it('binds contextual pronouns (this medicine, ye goli) to active prescriptions', () => {
      const result = buildFtsMatchQuery('Can I take this with milk?', ['Ciprofloxacin 500mg']);
      expect(result.ftsQuery).not.toBeNull();
      expect(result.ftsQuery).toContain('ciprofloxacin');
      expect(result.ftsQuery).toContain('milk');
    });

    it('binds up to three distinct active medicines instead of an arbitrary first', () => {
      const result = buildFtsMatchQuery('Can I take this with milk?', [
        'Metformin 500 mg',
        'Ciprofloxacin 500 mg',
        'Warfarin 5 mg',
        'Atorvastatin 10 mg',
      ]);
      expect(result.matchedDrugs).toEqual(
        expect.arrayContaining(['metformin', 'ciprofloxacin', 'warfarin'])
      );
      expect(result.matchedDrugs).not.toContain('atorvastatin');
    });

    it('ignores common English stopwords like "for", "can", and "fine"', () => {
      const result = buildFtsMatchQuery('What is this for?', ['Metformin 500mg']);
      expect(result.fallbackTerms).not.toContain('for');
    });

    it('returns null query for empty or whitespace strings', () => {
      expect(buildFtsMatchQuery('').ftsQuery).toBeNull();
      expect(buildFtsMatchQuery('   ').ftsQuery).toBeNull();
    });
  });

  describe('detectQueryIntent', () => {
    it('detects food, timing, interaction, side-effect and safety intents', () => {
      expect(detectQueryIntent('can I take it with milk?')).toBe('food');
      expect(detectQueryIntent('what time should I take it?')).toBe('timing');
      expect(detectQueryIntent('is it safe together with ibuprofen?')).toBe('interactions');
      expect(detectQueryIntent('what are the side effects?')).toBe('side_effects');
      expect(detectQueryIntent('is it safe in pregnancy?')).toBe('safety');
      expect(detectQueryIntent('hello there')).toBeNull();
    });

    it('matches Urdu keywords on word boundaries ("رات" inside "اثرات" is not timing)', () => {
      expect(detectQueryIntent('پیراسیٹامول کے مضر اثرات')).toBe('side_effects');
      expect(detectQueryIntent('رات کو دوا لینی ہے')).toBe('timing');
    });

    it('routes symptom words to side effects and drinks to food', () => {
      expect(detectQueryIntent('celebrex stomach')).toBe('side_effects');
      expect(detectQueryIntent('jardiance weight loss')).toBe('side_effects');
      expect(detectQueryIntent('can I drink tea with azithromycin')).toBe('food');
    });

    it('routes how-to-use questions to administration', () => {
      expect(detectQueryIntent('ventolin how to use')).toBe('administration');
      expect(detectQueryIntent('how should I take metformin with meals?')).toBe('food');
    });
  });

  describe('formatRagContextForPrompt', () => {
    it('returns empty string when no matches exist', () => {
      expect(formatRagContextForPrompt([])).toBe('');
    });

    it('formats a chunk with its section label and grounding instructions', () => {
      const matches: ClinicalMonographMatch[] = [
        {
          generic_name: 'Ciprofloxacin',
          brand_names: 'Cipro, Novidat',
          drug_class: 'Fluoroquinolone Antibacterial',
          content: 'Do NOT take ciprofloxacin with milk or calcium supplements.',
          section: 'food_interactions',
          rank: -1.25,
        },
      ];

      const formatted = formatRagContextForPrompt(matches);
      expect(formatted).toContain('[VERIFIED CLINICAL REFERENCE (ON-DEVICE RAG - BM25)]');
      expect(formatted).toContain('Ciprofloxacin — Food & Dietary Guidelines');
      expect(formatted).toContain('Do NOT take ciprofloxacin with milk or calcium supplements.');
      expect(formatted).toContain('INSTRUCTIONS:');
    });
  });

  describe('searchClinicalKnowledge (DB path)', () => {
    it('queries the chunk FTS table with weighted BM25 and reranks the drug above a distractor', async () => {
      const getAllAsync = jest.fn().mockResolvedValue([
        chunkRow({
          id: 'mono_glimepiride:food_interactions',
          monograph_id: 'mono_glimepiride',
          generic_name: 'Glimepiride',
          content: 'Take with meals.',
          rank: -9,
        }),
        chunkRow({ rank: -2 }),
      ]);
      (getDatabase as jest.Mock).mockReturnValue({ getAllAsync });

      const matches = await searchClinicalKnowledge('How should I take metformin with meals?', {
        limit: 2,
      });

      expect(matches).toHaveLength(2);
      // Explicit drug-name match outranks a distractor with a better BM25 score
      expect(matches[0]?.generic_name).toBe('Metformin');
      const [sql] = getAllAsync.mock.calls[0]!;
      expect(sql).toContain('bm25(drug_monograph_chunks_fts, 10.0, 8.0, 4.0, 6.0, 1.0)');
      expect(sql).toContain('JOIN drug_monograph_chunks');
    });

    it('keeps both drugs in a two-drug interaction question', async () => {
      const getAllAsync = jest.fn().mockResolvedValue([
        chunkRow({
          id: 'mono_omeprazole:severe_interactions',
          monograph_id: 'mono_omeprazole',
          generic_name: 'Omeprazole',
          content: 'Clopidogrel: reduced activation.',
          rank: -4,
        }),
        chunkRow({
          id: 'mono_clopidogrel:severe_interactions',
          monograph_id: 'mono_clopidogrel',
          generic_name: 'Clopidogrel',
          content: 'Omeprazole reduces activation.',
          rank: -3,
        }),
      ]);
      (getDatabase as jest.Mock).mockReturnValue({ getAllAsync });

      const matches = await searchClinicalKnowledge('clopidogrel with omeprazole interaction', {
        limit: 5,
      });

      expect(matches.map((m) => m.generic_name)).toEqual(
        expect.arrayContaining(['Omeprazole', 'Clopidogrel'])
      );
    });

    it('does not count a brand parenthetical ("Janumet (with Metformin)") as a name hit', async () => {
      const getAllAsync = jest.fn().mockResolvedValue([
        chunkRow({
          id: 'mono_sitagliptin:food_interactions',
          monograph_id: 'mono_sitagliptin',
          generic_name: 'Sitagliptin Phosphate',
          brand_names: 'Januvia, Janumet (with Metformin)',
          content: 'Take with meals.',
          rank: -9,
        }),
        chunkRow({ rank: -3 }),
      ]);
      (getDatabase as jest.Mock).mockReturnValue({ getAllAsync });

      const matches = await searchClinicalKnowledge('metformin with meals', { limit: 2 });

      expect(matches[0]?.generic_name).toBe('Metformin');
    });

    it('fills the context with other sections when only one drug matches', async () => {
      const celecoxibChunks = [
        chunkRow({
          id: 'mono_celecoxib:food_interactions',
          monograph_id: 'mono_celecoxib',
          generic_name: 'Celecoxib',
          brand_names: 'Celebrex',
          section: 'food_interactions',
          content: 'May be taken with or without food.',
          rank: -5,
        }),
        chunkRow({
          id: 'mono_celecoxib:side_effects',
          monograph_id: 'mono_celecoxib',
          generic_name: 'Celecoxib',
          brand_names: 'Celebrex',
          section: 'side_effects',
          content: 'Dyspepsia, diarrhea, abdominal pain.',
          rank: -4,
        }),
        chunkRow({
          id: 'mono_celecoxib:precautions',
          monograph_id: 'mono_celecoxib',
          generic_name: 'Celecoxib',
          brand_names: 'Celebrex',
          section: 'precautions',
          content: 'Use the lowest dose for the shortest duration.',
          rank: -3,
        }),
      ];
      const getAllAsync = jest.fn().mockResolvedValue(celecoxibChunks);
      (getDatabase as jest.Mock).mockReturnValue({ getAllAsync });

      const matches = await searchClinicalKnowledge('celebrex stomach', { limit: 5 });

      // Symptom intent puts side_effects first, and the other sections backfill
      // instead of being deduped away to a single chunk.
      expect(matches[0]?.section).toBe('side_effects');
      expect(matches).toHaveLength(3);
      expect(new Set(matches.map((m) => m.section))).toEqual(
        new Set(['side_effects', 'food_interactions', 'precautions'])
      );
    });

    it('falls back to an ordered LIKE on chunks when FTS5 throws', async () => {
      const getAllAsync = jest.fn().mockImplementation((sql: string) =>
        sql.includes('MATCH')
          ? Promise.reject(new Error('no such module: fts5'))
          : Promise.resolve([chunkRow()])
      );
      (getDatabase as jest.Mock).mockReturnValue({ getAllAsync });

      const matches = await searchClinicalKnowledge('How to take metformin with meals?', { limit: 1 });

      expect(matches).toHaveLength(1);
      expect(matches[0]?.generic_name).toBe('Metformin');
      // Two FTS passes (entity + combined) both fail, then the name LIKE runs.
      expect(getAllAsync).toHaveBeenCalledTimes(3);
      const [likeSql] = getAllAsync.mock.calls[2]!;
      expect(likeSql).toContain('generic_name LIKE');
      expect(likeSql).toContain('FROM drug_monograph_chunks');
    });
  });

  describe('searchClinicalKnowledge (in-memory fallback)', () => {
    beforeEach(() => {
      (getDatabase as jest.Mock).mockImplementation(() => {
        throw new Error('Database not initialized');
      });
    });

    it('answers a Roman-Urdu dairy question with the right monograph', async () => {
      const matches = await searchClinicalKnowledge('kya me novidat doodh k sath le skta hu?');
      expect(matches[0]?.generic_name).toBe('Ciprofloxacin');
      expect(matches[0]?.section).toBe('food_interactions');
    });

    it('answers an Urdu-script question instead of returning nothing', async () => {
      const matches = await searchClinicalKnowledge('دودھ کے ساتھ سیپروفلوکساسین لے سکتا ہوں؟');
      expect(matches.length).toBeGreaterThan(0);
      expect(matches[0]?.generic_name).toBe('Ciprofloxacin');
    });

    it('returns both drugs for a warfarin + ibuprofen interaction question', async () => {
      const matches = await searchClinicalKnowledge('warfarin and ibuprofen together', { limit: 5 });
      expect(matches.map((m) => m.generic_name)).toEqual(
        expect.arrayContaining(['Warfarin Sodium', 'Ibuprofen'])
      );
    });
  });
});
