# Golden-Set Evaluation Harness

You cannot improve what you do not measure. This folder holds three independent
harnesses:

1. **Prescription OCR** (`npm run eval`) — scores the scan pipeline end to end
   against labeled images. Needs Gemini or the worker proxy. See below.
2. **RAG retrieval** (`npm run eval:rag`) — scores clinical-knowledge retrieval
   against a bilingual golden query set. Fully deterministic, offline, no API
   keys, runs in CI. See [RAG retrieval evaluation](#rag-retrieval-evaluation).
3. **RAG answer quality** (`npm run eval:quality`) — LLM-as-judge scoring of
   the real answer path (retrieval + generation + compliance gate) on the same
   golden queries. Needs a Groq key, manual runs only, not in CI. See
   [RAG answer-quality evaluation](#rag-answer-quality-evaluation-llm-as-judge).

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
├── rag-harness.ts                     # shared golden set loader + in-memory FTS5 DB
├── rag-golden.json                    # 50 labeled bilingual retrieval queries
├── rag-quality-eval.ts                # answer-quality harness (npm run eval:quality)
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
response (that is `npm run eval:quality`, below), and latency on a real device
(the harness uses in-memory `node:sqlite`; the Jest suite and the chat
provenance pills cover the on-device path). The golden set is written from the
shipped monographs by construction — it tests that the right drug and section
are retrieved, not that the monographs themselves are clinically complete.

## RAG answer-quality evaluation (LLM-as-judge)

```bash
npm run eval:quality                  # whole golden set
npm run eval:quality -- --limit 5     # first 5 queries (smoke run)
npm run eval:quality -- --query celebrex   # queries containing a substring
npm run eval:quality -- --fresh       # ignore cached model responses
npm run eval:quality -- --rejudge     # re-score cached answers, no generation
npm run eval:quality -- --cached-only # report only queries already cached
npm run eval:quality -- --gate        # exit 1 if mean groundedness < 4
```

`rag-quality-eval.ts` runs the same path a patient hits on the phone: retrieve
top-5 chunks with `searchClinicalKnowledgeWithDb`, build the system prompt from
`CHAT_SYSTEM_PROMPT` + `buildChatContext` + `formatRagContextForPrompt`,
generate an answer with the app's Groq model, then pass it through the real
`validateAssistantResponse` compliance gate before scoring. Each finished
answer is judged 1–5 on the RAG triad — context relevance, groundedness,
answer relevance — and the judge must also list unsupported claims. The
report lands in `eval/rag-quality-results.json` (gitignored).

Requirements and behaviour:

- `GROQ_API_KEY` in the environment or the repo `.env` — the answer under
  test is always generated by the app's Groq model (free tier is enough; the
  harness honours `retry-after` on 429s and paces requests).
- `GEMINI_API_KEY` (optional, preferred judge) — when set, the judge runs on
  Gemini instead of Groq. Free-tier Gemini has far more headroom than Groq's
  per-model token limits, and a different model family judges the gpt-oss
  answers without the self-preference lean. `--rejudge` re-scores cached
  answers under the current judge without re-generating them; each cache
  entry records which judge produced its scores, so mixed caches are visible.
- Responses are cached in `eval/.rag-quality-cache.json` (gitignored), so
  re-scoring never re-spends quota; `--fresh` bypasses the cache. If the
  judge fails after an answer was generated (quota, outage), the answer is
  still cached and is judged on the next run — generation is never paid for
  twice.
- Not part of CI: it spends external quota and its scores are judge-dependent.
  Run it before/after changes to prompts, retrieval, or the compliance gate
  and compare the report.

Caveats: without `GEMINI_API_KEY` the judge is the same model that writes
the answers (`GROQ_MODEL`), so scores lean generous — treat changes below
~0.5 points as noise, and never compare scores across judges (re-judge the
whole set instead). A
`GUARD` marker means the compliance gate replaced the answer; the judge then
scores the refusal (and a safe refusal is not penalised), but a `GUARD` on an
ordinary question is itself a finding — that is how the broad `you have`
diagnosis pattern was caught and fixed in `src/ai/guardrails.ts`.

Baseline (2026-12-08, all 50 golden queries scored, 0 errors, 0 guardrail
replacements):

| Metric | Mean | Scored ≥ 4 |
| --- | --- | --- |
| Context relevance | 4.68 / 5 | 84% |
| Groundedness | 4.90 / 5 | 96% |
| Answer relevance | 4.98 / 5 | 100% |

Every sub-4 result came from a query where retrieval surfaced one tangential
section instead of the section that answers it: `celebrex stomach` and
`jardiance weight loss` (C3 G3 — the answer adds correct general NSAID/SGLT2
information the judge cannot find in the retrieved chunk), `digoxin toxicity
signs` (G4 — plausible symptom framing the context states in different
words), and `can I drink tea with azithromycin` / `kidney problems with
diclofenac` (C3 — wrong section retrieved). These were retrieval-section
weaknesses, not generation or safety failures.

The retrieval pass that followed (same day: intent words routed to the right
section, single-drug context topped up with that drug's other sections, two
monograph gaps filled, chunks re-seeded by migration v23) re-scored all five
of those queries fresh at C5 G5 A5. The table above stays the historical
Groq-judged baseline.

Full re-measurement under the Gemini judge (2026-12-09, all 50 queries,
0 errors, 0 guardrail replacements) — the current baseline:

| Metric | Mean | Scored ≥ 4 |
| --- | --- | --- |
| Context relevance | 4.98 / 5 | 100% |
| Groundedness | 5.00 / 5 | 100% |
| Answer relevance | 5.00 / 5 | 100% |

The last sub-4 results this run surfaced were fixed and re-scored, not
explained away: `zestril cough` revealed that Zestril was aliased to enalapril
(and no lisinopril monograph existed) — now a real lisinopril entry, migration
v24; `ventolin how to use` had no administration text and no administration
intent — both added; `پیراسیٹامول کے مضر اثرات` claimed stomach upset the
context lacked — now stated in the monograph. Do not compare this table with
the Groq-judged one above; re-judge the whole set with `--rejudge` first.

Latency numbers from this harness are meaningless for devices — it runs
in-memory on a laptop.
