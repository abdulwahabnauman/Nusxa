/**
 * Section-level chunks of the clinical monographs.
 *
 * Retrieval works on chunks rather than whole documents: a question about
 * food only needs the food-interaction section, not the indication,
 * contraindication and side-effect text as well. Smaller chunks keep the
 * prompt token budget low and let the reranker prefer the section that
 * matches the question's intent.
 */
import type { DrugMonograph } from './drugMonographs';

export const MONOGRAPH_SECTIONS = [
  'indications',
  'food_interactions',
  'contraindications',
  'severe_interactions',
  'side_effects',
  'precautions',
] as const;

export type MonographSection = (typeof MONOGRAPH_SECTIONS)[number];

export const SECTION_LABELS: Record<MonographSection, string> = {
  indications: 'Indications',
  food_interactions: 'Food & Dietary Guidelines',
  contraindications: 'Contraindications',
  severe_interactions: 'Severe Drug Interactions',
  side_effects: 'Side Effects',
  precautions: 'Precautions & Administration',
};

export interface MonographChunk {
  id: string;
  monograph_id: string;
  generic_name: string;
  brand_names: string;
  drug_class: string;
  section: MonographSection;
  content: string;
}

export function buildMonographChunks(monographs: DrugMonograph[]): MonographChunk[] {
  const chunks: MonographChunk[] = [];
  for (const m of monographs) {
    for (const section of MONOGRAPH_SECTIONS) {
      const content = m[section];
      if (!content || !content.trim()) continue;
      chunks.push({
        id: `${m.id}:${section}`,
        monograph_id: m.id,
        generic_name: m.generic_name,
        brand_names: m.brand_names,
        drug_class: m.drug_class,
        section,
        content,
      });
    }
  }
  return chunks;
}
