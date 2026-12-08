import {
  clearTelemetry,
  getChatTelemetrySummary,
  logChatEvent,
} from '../observability';

describe('telemetry session reset', () => {
  it('zeroes every counter, including RAG and prompt-injection, on clear', () => {
    logChatEvent({
      query: 'metformin with food',
      route: 'llm',
      source: 'llm',
      latencyMs: 100,
      tokensEstimated: 10,
      costEstimatedCents: 0.05,
      ragUsed: true,
      ragChunksCount: 2,
      ragDrugs: ['Metformin'],
      promptInjectionDetected: true,
    });

    const before = getChatTelemetrySummary();
    expect(before.ragRetrievals).toBe(1);
    expect(before.promptInjectionAttempts).toBe(1);

    clearTelemetry();

    const after = getChatTelemetrySummary();
    expect(after.totalQueries).toBe(0);
    expect(after.ragRetrievals).toBe(0);
    expect(after.promptInjectionAttempts).toBe(0);
  });
});
