import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  Alert,
  Keyboard,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter, useLocalSearchParams } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useTheme } from '../src/theme/provider';
import { useI18n } from '../src/i18n';
import { useReducedMotion } from '../src/hooks/useReducedMotion';
import { ChatMessage } from '../src/ai/types';
import { resolveTextProviderKeys } from '../src/utils/secureStorage';
import { isAiProxyConfigured } from '../src/constants/config';
import { CHAT_SYSTEM_PROMPT, PROMPT_INJECTION_GUARD, buildChatContext } from '../src/ai/prompts';
import { MarkdownText } from '../src/components/ui/MarkdownText';
import { showToast } from '../src/components/ui/GlobalToast';
import { loadChatHistory, saveChatHistory, clearChatHistory } from '../src/utils/chatHistory';
import { getActiveMedicines } from '../src/db/repositories/medicine';
import { routeChatQuery, saveToCache } from '../src/ai/cache-router';
import { validateAssistantResponse } from '../src/ai/guardrails';
import { logChatEvent, estimateTokens } from '../src/ai/observability';
import { EcgTypingIndicator } from '../src/components/chat/EcgTypingIndicator';
import { searchClinicalKnowledge, formatRagContextForPrompt } from '../src/ai/rag';

export default function ChatScreen() {
  const { colors, typography, spacing, borderRadius } = useTheme();
  const { t, language } = useI18n();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  // Deep-link context from the medicine detail screen ("Ask AI about this
  // medicine") — previously passed but silently ignored (audit B2).
  const { medicineName } = useLocalSearchParams<{ medicineName?: string }>();
  const reducedMotion = useReducedMotion();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  // Last failed user question, so the error state can offer a real retry
  const [failedText, setFailedText] = useState<string | null>(null);
  // Whether the on-screen keyboard is up — drives the input bar padding so
  // the text being typed is never hidden behind the keyboard (edge-to-edge
  // Android ignores adjustResize, so we handle it ourselves on both OSes).
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  // Word-by-word reveal of the latest assistant answer
  const [reveal, setReveal] = useState<{ id: string; count: number } | null>(null);
  const scrollViewRef = useRef<ScrollView>(null);
  const hydratedRef = useRef(false);

  // Restore persisted history + load the user's real medicine list so the
  // assistant actually knows what the user is taking.
  useEffect(() => {
    (async () => {
      const history = await loadChatHistory();
      setMessages(history);
      hydratedRef.current = true;
    })();
  }, []);

  const [medicines, setMedicines] = useState<
    { name: string | null; dosage: string | null; frequency: string | null; meal_instruction: string | null; purpose: string | null }[]
  >([]);
  useEffect(() => {
    getActiveMedicines()
      .then(setMedicines)
      .catch(() => {});
  }, []);

  // Persist every change (except the initial empty state before hydration).
  useEffect(() => {
    if (hydratedRef.current) {
      saveChatHistory(messages);
    }
  }, [messages]);

  useEffect(() => {
    const showSub = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow',
      () => setKeyboardVisible(true),
    );
    const hideSub = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide',
      () => setKeyboardVisible(false),
    );
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  // Keep the latest message (and what's being typed) in view above the keyboard
  useEffect(() => {
    if (!keyboardVisible) return;
    const timer = setTimeout(() => scrollViewRef.current?.scrollToEnd({ animated: true }), 80);
    return () => clearTimeout(timer);
  }, [keyboardVisible]);

  const systemPrompt = useMemo(() => {
    const context = `${CHAT_SYSTEM_PROMPT}\n\n${buildChatContext(medicines)}`;
    // When opened from a medicine detail screen, tell the assistant what the
    // user is looking at so answers are immediately relevant.
    if (medicineName) {
      return `${context}\n\nThe user is currently viewing the medicine "${medicineName}" and their questions are most likely about it. Prioritize information about this medicine when relevant.`;
    }
    return context;
  }, [medicines, medicineName]);

  // Count visible words. Splitting on /(\s+)/ keeps each whitespace run
  // (including newlines) as its own token, so truncateContent below can
  // rebuild the prefix without collapsing line breaks into spaces —
  // MarkdownText needs those newlines to recognize "- " bullet lines.
  const wordCount = (text: string): number => text.split(/(\s+)/).filter((t) => /\S/.test(t)).length;

  // First `count` words of `text` with the original separators (spaces AND
  // newlines) preserved, so bullets/lists reveal correctly mid-animation.
  const truncateContent = (text: string, count: number): string =>
    text.split(/(\s+)/).slice(0, count * 2 - 1).join('');

  // Reveal the newest assistant answer a few words at a time
  useEffect(() => {
    if (!reveal || reducedMotion) return;
    const target = messages.find((m) => m.id === reveal.id);
    if (!target || reveal.count >= wordCount(target.content)) {
      setReveal(null);
      return;
    }
    const timer = setTimeout(() => {
      setReveal((r) => (r && r.id === target.id ? { ...r, count: r.count + 3 } : r));
    }, 70);
    return () => clearTimeout(timer);
  }, [reveal, messages, reducedMotion]);

  const displayedContent = (msg: ChatMessage): string => {
    if (reveal && reveal.id === msg.id && !reducedMotion) {
      return truncateContent(msg.content, reveal.count);
    }
    return msg.content;
  };

  const suggestions = useMemo(
    () => [t.chat.chipPurpose, t.chat.chipSideEffects, t.chat.chipHowToTake, t.chat.chipInteractions],
    [t]
  );

  const handleClear = () => {
    Alert.alert(
      t.chat.clearTitle,
      t.chat.clearMsg,
      [
        { text: t.common.cancel, style: 'cancel' },
        {
          text: t.common.delete,
          style: 'destructive',
          onPress: async () => {
            setMessages([]);
            await clearChatHistory();
          },
        },
      ]
    );
  };

  const handleCopyMessage = async (content: string) => {
    try {
      await Clipboard.setStringAsync(content);
      showToast(t.chat.copiedToast, 'success');
    } catch {
      // clipboard failures are non-critical
    }
  };

  const sendText = async (raw: string) => {
    const text = raw.trim();
    if (!text || loading) return;
    setFailedText(null);
    const startTime = Date.now();
    const userMsg: ChatMessage = {
      id: Date.now().toString(),
      role: 'user',
      content: text,
      timestamp: new Date().toISOString(),
    };

    setMessages((prev) => [...prev, userMsg]);
    setInput('');
    setLoading(true);

    try {
      // 1. Intelligent Query Routing & Semantic Cache check (Priority: Emergency > Cache > Local Tool > LLM)
      const resolution = await routeChatQuery(text, language);

      if (resolution.immediateResponse) {
        const latencyMs = Date.now() - startTime;
        logChatEvent({
          query: text,
          route: resolution.route,
          source: resolution.source,
          latencyMs,
          tokensEstimated: 0,
          costEstimatedCents: 0,
          guardrailTriggered: resolution.route === 'emergency',
          toolName: resolution.toolName,
        });

        const assistantMsg: ChatMessage = {
          id: (Date.now() + 1).toString(),
          role: 'assistant',
          content: resolution.immediateResponse,
          timestamp: new Date().toISOString(),
          meta: {
            source: resolution.source === 'cache' ? 'cached' : resolution.source === 'local_database' ? 'tool' : 'guardrail',
            latencyMs,
            cost: '$0.00',
          },
        };
        setMessages((prev) => [...prev, assistantMsg]);
        if (!reducedMotion) setReveal({ id: assistantMsg.id, count: 3 });
        return;
      }

      // 2. LLM Network Route: check API credentials
      const keys = await resolveTextProviderKeys();
      if (!isAiProxyConfigured() && !keys.openRouterKey && !keys.groqKey) {
        const errorMsg: ChatMessage = {
          id: (Date.now() + 1).toString(),
          role: 'assistant',
          content: t.chat.errorNoKey,
          timestamp: new Date().toISOString(),
          isError: true,
        };
        setMessages((prev) => [...prev, errorMsg]);
        return;
      }

      // Filter out error messages and take a sliding window of recent conversation turns (max 10)
      // to prevent token budget blowups, slowdowns, and prompt context pollution.
      const validHistory = messages.filter((m) => !m.isError && (m.role === 'user' || m.role === 'assistant'));
      const slidingWindow = validHistory.slice(-10);

      // 3. On-Device Clinical Knowledge Retrieval (RAG via SQLite FTS5 + BM25)
      const activeMedNames = medicines.map((m) => m.name).filter(Boolean) as string[];
      if (medicineName && !activeMedNames.some((n) => n.toLowerCase() === medicineName.toLowerCase())) {
        activeMedNames.unshift(medicineName);
      }
      const ragMatches = await searchClinicalKnowledge(text, {
        // Up to five section-level chunks: enough to cover a two-drug safety
        // question, small enough (~2k chars) to keep the prompt lean.
        limit: 5,
        activeMedicines: activeMedNames,
      });

      // A flagged input keeps its clinical boundaries: the guard is appended
      // to the system prompt, never trusted from the user message.
      const guardedSystemPrompt = resolution.promptInjectionDetected
        ? `${systemPrompt}\n\n${PROMPT_INJECTION_GUARD}`
        : systemPrompt;

      let enrichedSystemPrompt = guardedSystemPrompt;
      if (ragMatches.length > 0) {
        enrichedSystemPrompt = `${guardedSystemPrompt}\n\n${formatRagContextForPrompt(ragMatches)}`;
      }

      const chatMessages = [
        { role: 'system' as const, content: enrichedSystemPrompt },
        ...slidingWindow.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
        { role: 'user' as const, content: text },
      ];

      // Lazy-load the AI client so opening the chat never pays for the
      // network stack up front.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { multiTurnChat } = require('../src/ai/client') as typeof import('../src/ai/client');
      const response = await multiTurnChat(chatMessages, keys);

      // 4. Clinical Safety Output Guardrails (block unsanctioned clinical claims)
      const guardrailResult = validateAssistantResponse(response, language);
      const finalContent = guardrailResult.sanitizedContent;

      // 5. Cache dynamic response for session repeat queries
      saveToCache(text, finalContent);

      const latencyMs = Date.now() - startTime;
      const tokensEst = estimateTokens(enrichedSystemPrompt + text + finalContent);

      // 6. Runtime Telemetry Logging (including RAG provenance)
      logChatEvent({
        query: text,
        route: 'llm',
        source: 'llm',
        latencyMs,
        tokensEstimated: tokensEst,
        costEstimatedCents: 0.05,
        guardrailTriggered: !guardrailResult.passed,
        ragUsed: ragMatches.length > 0,
        ragChunksCount: ragMatches.length,
        ragDrugs: ragMatches.map((m) => m.generic_name),
        promptInjectionDetected: resolution.promptInjectionDetected,
      });

      const assistantMsg: ChatMessage = {
        id: (Date.now() + 1).toString(),
        role: 'assistant',
        content: finalContent,
        timestamp: new Date().toISOString(),
        meta: {
          source: ragMatches.length > 0 ? 'rag' : 'llm',
          latencyMs,
          tokens: tokensEst,
          cost: '~$0.0005',
          ragMatches: ragMatches.map((m) => m.generic_name),
        },
      };
      setMessages((prev) => [...prev, assistantMsg]);
      if (!reducedMotion) setReveal({ id: assistantMsg.id, count: 3 });
    } catch {
      const errorMsg: ChatMessage = {
        id: (Date.now() + 1).toString(),
        role: 'assistant',
        content: t.chat.errorRetryMsg,
        timestamp: new Date().toISOString(),
        isError: true,
      };
      setMessages((prev) => [...prev, errorMsg]);
      // Never a dead-end: offer a one-tap retry for the failed question
      setFailedText(text);
    } finally {
      setLoading(false);
    }
  };

  const handleSend = () => sendText(input);

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: colors.background.primary }]}
      edges={['top', 'left', 'right']}
    >
      <KeyboardAvoidingView
        behavior="padding"
        style={styles.inner}
        keyboardVerticalOffset={0}
      >
        {/* Header */}
        <View style={[styles.header, { borderBottomColor: colors.border.default, paddingHorizontal: spacing.base }]}>
          <TouchableOpacity
            onPress={() => router.back()}
            accessibilityLabel={t.common.goBack}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
          >
            <MaterialCommunityIcons name="arrow-left" size={24} color={colors.text.primary} />
          </TouchableOpacity>
          <View style={{ marginLeft: 12, flex: 1 }}>
            <Text style={[typography.heading.h4, { color: colors.text.primary }]}>
              {t.chat.companionTitle}
            </Text>
            <Text style={[typography.body.xs, { color: colors.text.secondary }]}>
              {t.chat.companionSubtitle}
            </Text>
          </View>
          {messages.length > 0 && (
            <TouchableOpacity
              onPress={handleClear}
              accessibilityLabel={t.chat.clearHistory}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            >
              <MaterialCommunityIcons name="delete-outline" size={22} color={colors.text.secondary} />
            </TouchableOpacity>
          )}
        </View>

        {/* Context banner when opened from a medicine detail screen */}
        {medicineName ? (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: spacing.xs,
              marginHorizontal: spacing.base,
              marginTop: spacing.sm,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
              borderRadius: borderRadius.md,
              backgroundColor: colors.accent.subtle,
            }}
          >
            <MaterialCommunityIcons name="pill" size={16} color={colors.accent.primary} />
            <Text style={[typography.label.sm, { color: colors.accent.primary, flex: 1 }]} numberOfLines={1}>
              {t.chat.contextBanner.replace('{name}', medicineName)}
            </Text>
          </View>
        ) : null}

        {/* Messages */}
        <ScrollView
          ref={scrollViewRef}
          style={styles.messagesContainer}
          contentContainerStyle={{ padding: spacing.base, gap: spacing.md }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          onContentSizeChange={() => scrollViewRef.current?.scrollToEnd({ animated: true })}
        >
          {messages.length === 0 && (
            <View style={styles.welcomeMessage}>
              <Text style={[typography.body.base, { color: colors.text.secondary, textAlign: 'center' }]}>
                {t.chat.welcome}
              </Text>
              <Text style={[typography.body.sm, { color: colors.text.disabled, textAlign: 'center', marginTop: 8 }]}>
                {t.chat.disclaimer}
              </Text>
              {/* Suggested questions */}
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, justifyContent: 'center', marginTop: spacing.md }}>
                {suggestions.map((s) => (
                  <TouchableOpacity
                    key={s}
                    onPress={() => sendText(s)}
                    disabled={loading}
                    style={{
                      backgroundColor: colors.background.surface,
                      borderColor: colors.border.default,
                      borderWidth: 1,
                      borderRadius: borderRadius.md,
                      paddingHorizontal: spacing.md,
                      minHeight: 44,
                      justifyContent: 'center',
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={s}
                  >
                    <Text style={[typography.body.sm, { color: colors.accent.primary }]}>{s}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          )}

          {messages.map((msg) => (
            <View
              key={msg.id}
              style={[
                styles.messageBubble,
                msg.role === 'user'
                  ? { backgroundColor: colors.accent.primary, alignSelf: 'flex-end' }
                  : msg.isError
                  ? { backgroundColor: colors.background.subtle, borderColor: colors.error, borderWidth: 1, alignSelf: 'flex-start' }
                  : { backgroundColor: colors.background.surface, borderColor: colors.border.default, borderWidth: 1, alignSelf: 'flex-start' },
                { borderRadius: borderRadius.lg, maxWidth: '85%', paddingHorizontal: 14, paddingVertical: 10 },
              ]}
            >
              <View>
                <MarkdownText
                  content={displayedContent(msg)}
                  textColor={msg.role === 'user' ? colors.onAccent : colors.text.primary}
                />
              </View>
              {/* Copy button and runtime telemetry provenance */}
              {msg.role === 'assistant' && (!reveal || reveal.id !== msg.id) && (
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginTop: 6,
                    paddingTop: 4,
                    borderTopWidth: 0.5,
                    borderTopColor: colors.border.default,
                    gap: 8,
                  }}
                >
                  {msg.meta ? (
                    <Text style={[typography.label.sm, { color: colors.text.disabled, fontSize: 10 }]}>
                      {msg.meta.source === 'cached' && '⚡ Cached • 0ms • $0'}
                      {msg.meta.source === 'tool' && `📋 Grounded SQLite • ${msg.meta.latencyMs ?? 10}ms`}
                      {msg.meta.source === 'guardrail' && '🛡️ Emergency Triage • Intercepted'}
                      {msg.meta.source === 'rag' &&
                        `📚 Clinical RAG (BM25) • ${msg.meta.latencyMs}ms • ${msg.meta.cost || '$0.00'}`}
                      {msg.meta.source === 'rag' && msg.meta.ragMatches && msg.meta.ragMatches.length > 0
                        ? `\n${t.chat.sources}: ${msg.meta.ragMatches.join(', ')}`
                        : ''}
                      {msg.meta.source === 'llm' && `⚡ AI • ${msg.meta.latencyMs}ms • ${msg.meta.cost || '$0.00'}`}
                    </Text>
                  ) : (
                    <View />
                  )}
                  {(!reveal || reveal.id !== msg.id) && (
                    <TouchableOpacity
                      onPress={() => handleCopyMessage(msg.content)}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      style={{ padding: 2 }}
                      accessibilityLabel={t.chat.copyMessage}
                    >
                      <MaterialCommunityIcons name="content-copy" size={13} color={colors.text.disabled} />
                    </TouchableOpacity>
                  )}
                </View>
              )}
            </View>
          ))}

          {/* One-tap retry after a failed AI call — never a dead end */}
          {failedText && !loading && (
            <TouchableOpacity
              onPress={() => sendText(failedText)}
              style={{
                alignSelf: 'center',
                flexDirection: 'row',
                alignItems: 'center',
                gap: spacing.xs,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.sm,
                borderRadius: borderRadius.md,
                backgroundColor: colors.accent.subtle,
              }}
              accessibilityLabel={t.common.retry}
            >
              <MaterialCommunityIcons name="refresh" size={16} color={colors.accent.primary} />
              <Text style={[typography.label.sm, { color: colors.accent.primary }]}>{t.common.retry}</Text>
            </TouchableOpacity>
          )}

          {loading && (
            <View style={{ alignSelf: 'flex-start', marginVertical: spacing.xs }}>
              <EcgTypingIndicator />
            </View>
          )}
        </ScrollView>

        {/* Input */}
        <View style={[styles.inputContainer, { borderTopColor: colors.border.default, backgroundColor: colors.background.surface, paddingHorizontal: spacing.base, paddingVertical: spacing.sm, paddingBottom: keyboardVisible ? spacing.sm : Math.max(spacing.sm, insets.bottom) }]}>
          <TextInput
            style={[
              styles.textInput,
              typography.body.base,
              {
                backgroundColor: colors.background.subtle,
                color: colors.text.primary,
                borderRadius: borderRadius.md,
                paddingHorizontal: spacing.md,
                borderColor: colors.border.default,
              },
            ]}
            value={input}
            onChangeText={setInput}
            placeholder={t.chat.placeholder}
            placeholderTextColor={colors.text.disabled}
            multiline
            maxLength={500}
            onSubmitEditing={handleSend}
            blurOnSubmit={false}
            accessibilityLabel={t.chat.typeQuestion}
          />
          <TouchableOpacity
            style={[
              styles.sendButton,
              { backgroundColor: input.trim() ? colors.accent.primary : colors.border.default },
            ]}
            onPress={handleSend}
            disabled={!input.trim() || loading}
            accessibilityLabel={t.chat.sendMessage}
          >
            <MaterialCommunityIcons name="send" size={20} color={input.trim() ? colors.onAccent : colors.text.disabled} />
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  inner: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  messagesContainer: { flex: 1 },
  welcomeMessage: {
    paddingVertical: 32,
  },
  messageBubble: {},
  inputContainer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    borderTopWidth: 1,
    gap: 8,
  },
  textInput: {
    flex: 1,
    minHeight: 44,
    maxHeight: 100,
    borderWidth: 1,
    paddingVertical: 10,
  },
  sendButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
});