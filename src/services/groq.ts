import { LOGAN_SYSTEM_PROMPT, LOGAN_FREE_CHAT_PROMPT } from '../prompts/logan';

/**
 * Logan's chat LLM chain (2026-07-22): Claude Sonnet 4.6 is PRIMARY - the
 * previous primary (Groq openai/gpt-oss-120b) produced poor Hebrew. Fallback
 * order: Claude -> Gemini -> Groq. Groq stays as the last resort so Logan is
 * never mute even if both paid APIs are down.
 *
 * The exported function keeps its historical name callGroq() - every call
 * site (mention-response) uses it and the name is not worth the churn.
 */

// Claude (Primary). Sonnet 5: on this model omitting `thinking` runs ADAPTIVE
// thinking by default - we disable it explicitly to keep chat replies fast and
// stop thinking tokens from eating the small max_tokens budget.
const CLAUDE_API_URL = 'https://api.anthropic.com/v1/messages';
const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5';

// Gemini (Fallback #1)
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

// Groq (Fallback #2 - last resort)
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL_PRIMARY = 'openai/gpt-oss-120b';
const GROQ_MODEL_FALLBACK = 'openai/gpt-oss-20b';

const MAX_RESPONSE_TOKENS = 1024;

interface GroqMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface GroqResponse {
  choices: Array<{
    message: {
      content: string;
    };
  }>;
}

interface ClaudeResponse {
  content: Array<{
    type: string;
    text: string;
  }>;
  stop_reason?: string;
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
}

/** Remove CJK characters that smaller models sometimes hallucinate. */
function sanitize(content: string): string {
  return content.replace(/[一-鿿㐀-䶿　-〿＀-￯]/g, '').trim();
}

/**
 * Call Claude API with system prompt
 */
async function callClaudeWithPrompt(
  apiKey: string,
  model: string,
  systemPrompt: string,
  userPrompt: string
): Promise<{ success: boolean; content: string | null; error?: string }> {
  try {
    const response = await fetch(CLAUDE_API_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
        max_tokens: MAX_RESPONSE_TOKENS,
        thinking: { type: 'disabled' }
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      return { success: false, content: null, error: `API error ${response.status}: ${errorText}` };
    }

    const data = await response.json() as ClaudeResponse;

    if (data.stop_reason === 'refusal') {
      return { success: false, content: null, error: 'Claude refused the request' };
    }

    const textContent = (data.content || []).find(c => c.type === 'text');
    if (!textContent?.text) {
      return { success: false, content: null, error: 'No text content in response' };
    }

    return { success: true, content: sanitize(textContent.text) };
  } catch (error) {
    return { success: false, content: null, error: String(error) };
  }
}

/**
 * Call Gemini API (REST, no SDK dependency) with system instruction
 */
async function callGeminiWithPrompt(
  apiKey: string,
  model: string,
  systemPrompt: string,
  userPrompt: string
): Promise<{ success: boolean; content: string | null; error?: string }> {
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { maxOutputTokens: MAX_RESPONSE_TOKENS }
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      return { success: false, content: null, error: `API error ${response.status}: ${errorText.substring(0, 300)}` };
    }

    const data = await response.json() as GeminiResponse;
    const text = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';

    if (!text.trim()) {
      return { success: false, content: null, error: 'No text content in response' };
    }

    return { success: true, content: sanitize(text) };
  } catch (error) {
    return { success: false, content: null, error: String(error) };
  }
}

async function callGroqWithModel(
  apiKey: string,
  messages: GroqMessage[],
  model: string
): Promise<{ success: boolean; content: string | null; error?: string }> {
  try {
    const response = await fetch(GROQ_API_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: MAX_RESPONSE_TOKENS
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      return { success: false, content: null, error: `API error ${response.status}: ${errorText}` };
    }

    const data = await response.json() as GroqResponse;

    if (!data.choices || data.choices.length === 0) {
      return { success: false, content: null, error: 'No choices in response' };
    }

    return { success: true, content: sanitize(data.choices[0].message.content) };
  } catch (error) {
    return { success: false, content: null, error: String(error) };
  }
}

export async function callGroq(userPrompt: string, useFreeChatPrompt: boolean = false): Promise<string | null> {
  const claudeApiKey = process.env.ANTHROPIC_API_KEY;
  const geminiApiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  const groqApiKey = process.env.GROQ_API_KEY;
  const claudeModel = process.env.LOGAN_CLAUDE_MODEL || DEFAULT_CLAUDE_MODEL;
  const geminiModel = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;

  // Check if global free chat mode is enabled
  // Make check robust: trim whitespace, case-insensitive
  const envValue = (process.env.LOGAN_FREE_CHAT_MODE || '').trim().toLowerCase();
  const globalFreeChatMode = envValue === 'true';

  // IMPORTANT: Global free chat mode OVERRIDES everything
  const shouldUseFreeChatPrompt = globalFreeChatMode || useFreeChatPrompt;

  const systemPrompt = shouldUseFreeChatPrompt ? LOGAN_FREE_CHAT_PROMPT : LOGAN_SYSTEM_PROMPT;

  if (shouldUseFreeChatPrompt) {
    const reason = globalFreeChatMode ? 'GLOBAL env override' : 'free chat group';
    console.log(`[LOGAN] Using FREE CHAT prompt (${reason})`);
  } else {
    console.log(`[LOGAN] Using RESTRICTED prompt`);
  }

  // 1. PRIMARY: Claude - best Hebrew quality
  if (claudeApiKey) {
    console.log(`[LOGAN] Trying primary: Claude (${claudeModel})`);
    const claudeResult = await callClaudeWithPrompt(claudeApiKey, claudeModel, systemPrompt, userPrompt);

    if (claudeResult.success && claudeResult.content) {
      console.log(`[LOGAN] Claude primary succeeded`);
      return claudeResult.content;
    }

    console.log(`[LOGAN] Claude primary failed: ${claudeResult.error}`);
  } else {
    console.log(`[LOGAN] ANTHROPIC_API_KEY not configured, skipping Claude`);
  }

  // 2. FALLBACK: Gemini
  if (geminiApiKey) {
    console.log(`[LOGAN] Trying fallback: Gemini (${geminiModel})`);
    const geminiResult = await callGeminiWithPrompt(geminiApiKey, geminiModel, systemPrompt, userPrompt);

    if (geminiResult.success && geminiResult.content) {
      console.log(`[LOGAN] Gemini fallback succeeded`);
      return geminiResult.content;
    }

    console.log(`[LOGAN] Gemini fallback failed: ${geminiResult.error}`);
  } else {
    console.log(`[LOGAN] GEMINI_API_KEY not configured, skipping Gemini`);
  }

  // 3. LAST RESORT: Groq (the old primary) - keeps Logan alive if both paid APIs are down
  if (!groqApiKey) {
    console.error('[LOGAN] All models failed and GROQ_API_KEY not configured');
    return null;
  }

  const messages: GroqMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt }
  ];

  console.log(`[LOGAN] Trying last resort: Groq (${GROQ_MODEL_PRIMARY})`);
  const primaryResult = await callGroqWithModel(groqApiKey, messages, GROQ_MODEL_PRIMARY);

  if (primaryResult.success && primaryResult.content) {
    console.log(`[LOGAN] Groq succeeded`);
    return primaryResult.content;
  }

  console.log(`[LOGAN] Groq failed: ${primaryResult.error}, trying ${GROQ_MODEL_FALLBACK}`);
  const secondaryResult = await callGroqWithModel(groqApiKey, messages, GROQ_MODEL_FALLBACK);

  if (secondaryResult.success && secondaryResult.content) {
    console.log(`[LOGAN] Groq secondary succeeded`);
    return secondaryResult.content;
  }

  console.error(`[LOGAN] All models failed. Last error: ${secondaryResult.error}`);
  return null;
}

export function buildMentionPrompt(
  groupMessages: Array<{ senderName: string; body: string }>,
  userMessages: Array<{ body: string }>,
  senderName: string,
  currentMessage: string,
  webSearchContext?: string
): string {
  const messageCount = groupMessages.length;
  const groupContext = groupMessages
    .map(m => `${m.senderName}: ${m.body}`)
    .join('\n');

  const userHistory = userMessages
    .map(m => m.body)
    .join('\n');

  // Get current date/time in Jerusalem timezone for accurate responses
  const jerusalemDate = new Date().toLocaleDateString('he-IL', {
    timeZone: 'Asia/Jerusalem',
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  });
  const jerusalemTime = new Date().toLocaleTimeString('he-IL', {
    timeZone: 'Asia/Jerusalem',
    hour: '2-digit',
    minute: '2-digit'
  });

  let prompt = `=== CURRENT DATE & TIME (Jerusalem, Israel) ===
${jerusalemDate}, ${jerusalemTime}

=== CONVERSATION CONTEXT (last ${messageCount} messages) ===
${groupContext}

=== ${senderName}'s recent messages ===
${userHistory}

=== CURRENT QUESTION from ${senderName} ===
${currentMessage}`;

  // Append web search results if available
  if (webSearchContext) {
    prompt += webSearchContext;
  }

  return prompt;
}
