# Golden-Set Evaluation Harness

You cannot improve what you do not measure. This folder holds two independent
harnesses:

1. **Prescription OCR** (`npm run eval`) — scores the scan pipeline end to end
   against labeled images. Needs Gemini or the worker proxy. See below.
2. **RAG retrieval** (`npm run eval:rag`) — scores clinical-knowledge retrieval
   against a bilingual golden query set. Fully deterministic, offline, no API
   keys, runs in CI. See [RAG retrieval evaluation](#rag-retrieval-evaluation).

The OCR harness measures the prescription OCR pipeline end to end, so every
pipeline change can be scored before and after.

> **`results.csv` is a historical log, not a current benchmark.** The
> committed rows end at the last recorded run; the golden set is currently
> synthetic/typed pages, not real handwriting. Re-run `npm run eval` before
> quoting any accuracy number.

## Layout

```
eval/
├── run-eval.ts                        # OCR harness (npm run eval)
├── results.csv                        # one row per sample per run (append-only history)
├── rag-eval.ts                        # RAG retrieval harness (npm run eval:rag)
├── rag-golden.json                    # 50 labeled bilingual retrieval queries
└── golden/                            # the labeled dataset
    ├── blank_paper.jpg                # negative: a photographed blank sheet
    ├── blank_paper.expected.json
    ├── synthetic_typed_rx.jpg         # synthetic typed page, 2100x2997
    ├── synthetic_typed_rx.expected.json
    ├── synthetic_typed_rx_1568.jpg    # same page at the app's upload size
    └── synthetic_typed_rx_1568.expected.json
```

## Adding a sample

1. Drop an anonymized prescription photo into `eval/golden/`
   (`.jpg`, `.jpeg`, `.png` or `.webp`).
2. Create `<same-name>.expected.json` next to it, hand-labeled from the
   paper, in the shape of `PrescriptionJSON` (only the fields below are
   scored; omit any you cannot read yourself):

```json
{
  "medicines": [
    {
      "name": "Amoxicillin",
      "dosage": "1 capsule",
      "frequency": "Three times daily",
      "duration": "7 days"
    }
  ]
}
```

3. **Negative samples** (blank paper, a newspaper page, a photo with no
   prescription) get `"negative": true` and `"medicines": []`. A vision
   model inventing a medicine is the worst failure mode, so these are
   tracked as first-class hallucination tests.

## The synthetic fixtures already in the set

`blank_paper` and the `synthetic_typed_rx*` pair are fabricated, not
photographed: a rendered clinic letterhead with invented doctor and clinic
names and no patient data anywhere. They exist so the harness is runnable and
so two specific things stay guarded:

- `blank_paper` is the hallucination test — any medicine returned here is a
  bug, no exceptions.
- `synthetic_typed_rx` and `synthetic_typed_rx_1568` hold identical content at
  two resolutions: the full-size page, and the copy the app would upload after
  `downscaleForOcr()` (long edge `OCR_MAX_IMAGE_EDGE`, aspect preserved,
  re-encoded). Their two rows in `results.csv` are the before/after comparison
  for any change to upload sizing, so keep the `medicines` arrays of the two
  `.expected.json` files identical.

They say nothing about real-world accuracy. Clean rendered type is far easier
to read than a photographed, handwritten or glare-affected prescription, so
100% on these fixtures is a plumbing check, not a quality figure. That figure
comes only from real anonymized samples (below).

## Running

```bash
npm run eval
```

Credentials come from environment variables or the repo `.env` file:

- `GEMINI_API_KEY` — direct Gemini calls with the same prompt + response
  schema the app uses (preferred), or
- `EXPO_PUBLIC_AI_PROXY_URL` + `EXPO_PUBLIC_AI_PROXY_APP_KEY` — route
  through the worker proxy exactly like the app does.

## Metrics

| Metric | Definition |
| --- | --- |
| Name accuracy | extracted medicine fuzzy-matches an expected name (similarity >= 0.9) |
| Dosage / frequency / duration accuracy | exact or normalized match on matched pairs |
| False-medicine rate | extracted medicines with no expected match |
| Missing-medicine rate | expected medicines that were not extracted |
| Hallucination | a negative sample returning any medicine at all |

Run the harness before and after every pipeline change; `results.csv` keeps
the history so regressions are visible at a glance. Aim for 20-40 real
(anonymized) samples over time, covering typed and handwritten, English and
Urdu, single- and multi-medicine prescriptions.

## RAG retrieval evaluation

```bash
npm run eval:rag
```

`rag-eval.ts` exercises the **real retrieval path** (`searchClinicalKnowledgeWithDb`)
against a real FTS5 index built in memory from the shipped monographs — the same
SQL the app runs on device. `rag-golden.json` holds 50 queries across English,
Roman Urdu and Urdu script, each with the drug (and, where unambiguous, the
monograph section) that should answer it.

| Metric | Definition | Gate |
| --- | --- | --- |
| hit@1 / hit@3 / hit@5 | an expected drug appears in the top k chunks | hit@1 ≥ 80%, hit@5 ≥ 92% |
| MRR | mean reciprocal rank of the first expected drug | ≥ 0.85 |
| Urdu hit@1 | subgroup: Urdu-script queries, rank 1 | ≥ 60% |
| Section@3 | expected section present within the top 3 chunks | ≥ 85% |

The script exits non-zero when any metric falls below its threshold, and CI
runs it after the Jest suite. Gates sit below the measured baseline (Dec 2026:
hit@1 100%, MRR 1.00, Section@3 100%) so the suite is a regression alarm, not a
flaky restatement of last week's exact score.

What it does **not** measure: answer wording or groundedness of the LLM
response (that needs an LLM-as-judge step with API spend), and latency on a
real device (the harness uses in-memory `node:sqlite`; the Jest suite and the
chat provenance pills cover the on-device path). The golden set is written
from the shipped monographs by construction — it tests that the right drug and
section are retrieved, not that the monographs themselves are clinically
complete.
