import { DAILY_SUMMARY_PROMPT } from '../prompts/daily-summary';
import { DAILY_SUMMARY_VOICE_PROMPT } from '../prompts/daily-summary-voice';
import { MASTER_SUMMARY_PROMPT, MASTER_SUMMARY_VOICE_PROMPT } from '../prompts/daily-summary-master';
import { WEEKLY_HIGHLIGHTS_PROMPT, WEEKLY_HIGHLIGHTS_MASTER_PROMPT } from '../prompts/weekly-highlights';

const CLAUDE_API_URL = 'https://api.anthropic.com/v1/messages';
// Sonnet 5: newest Sonnet, best Hebrew, same price as 4.6. Thinking must be
// explicitly disabled on every request - on Sonnet 5 omitting the field runs
// ADAPTIVE thinking by default, which eats the max_tokens budget of summaries.
const CLAUDE_MODEL = process.env.LOGAN_CLAUDE_MODEL || 'claude-sonnet-5';

interface ClaudeMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface ClaudeResponse {
  content: Array<{
    type: string;
    text: string;
  }>;
}

export async function callClaude(userMessage: string): Promise<string | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;

  if (!apiKey) {
    console.error('[CLAUDE] ANTHROPIC_API_KEY not configured');
    return null;
  }

  const messages: ClaudeMessage[] = [
    { role: 'user', content: userMessage }
  ];

  try {
    const response = await fetch(CLAUDE_API_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        thinking: { type: 'disabled' },
        system: DAILY_SUMMARY_PROMPT,
        messages,
        max_tokens: 1200 // Hebrew needs ~3 tokens per char, 1200 allows ~400 chars
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[CLAUDE] API error ${response.status}: ${errorText}`);
      return null;
    }

    const data = await response.json() as ClaudeResponse;

    if (!data.content || data.content.length === 0) {
      console.error('[CLAUDE] No content in response');
      return null;
    }

    const textContent = data.content.find(c => c.type === 'text');
    return textContent?.text || null;
  } catch (error) {
    console.error('[CLAUDE] Request failed:', error);
    return null;
  }
}

/**
 * Call Claude API for voice-friendly summary (no mentions, emojis, or special characters)
 */
export async function callClaudeForVoice(userMessage: string): Promise<string | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;

  if (!apiKey) {
    console.error('[CLAUDE] ANTHROPIC_API_KEY not configured');
    return null;
  }

  const messages: ClaudeMessage[] = [
    { role: 'user', content: userMessage }
  ];

  try {
    const response = await fetch(CLAUDE_API_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        thinking: { type: 'disabled' },
        system: DAILY_SUMMARY_VOICE_PROMPT,
        messages,
        max_tokens: 2500 // Hebrew needs ~3 tokens per char, 2500 allows ~800 chars (as promised in prompt)
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[CLAUDE] Voice API error ${response.status}: ${errorText}`);
      return null;
    }

    const data = await response.json() as ClaudeResponse;

    if (!data.content || data.content.length === 0) {
      console.error('[CLAUDE] No content in voice response');
      return null;
    }

    const textContent = data.content.find(c => c.type === 'text');
    return textContent?.text || null;
  } catch (error) {
    console.error('[CLAUDE] Voice request failed:', error);
    return null;
  }
}

/**
 * Check if a number looks like a valid Israeli phone number
 * Valid: 972XXXXXXXXX (12 digits starting with 972)
 * Invalid: LIDs (random internal WhatsApp IDs)
 */
function isValidIsraeliPhone(number: string | null): boolean {
  if (!number) return false;
  // Israeli phone numbers: 972 followed by 9 digits = 12 digits total
  return /^972\d{9}$/.test(number);
}

export function buildDailySummaryPrompt(
  messages: Array<{ senderName: string | null; senderNumber: string | null; body: string | null }>
): string {
  const formattedMessages = messages
    .filter(m => m.body)
    .map(m => {
      const sender = m.senderName || 'Unknown';
      // Only include phone number if it's a valid Israeli number
      // This filters out LIDs (internal WhatsApp IDs) that look like random numbers
      const number = isValidIsraeliPhone(m.senderNumber) ? ` (@${m.senderNumber})` : '';
      return `${sender}${number}: ${m.body}`;
    })
    .join('\n');

  return `הנה ההודעות:\n<discussions>\n${formattedMessages}\n</discussions>`;
}

/**
 * Call Claude API for master channel summary (combined from all groups)
 */
export async function callClaudeForMasterSummary(userMessage: string): Promise<string | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;

  if (!apiKey) {
    console.error('[CLAUDE] ANTHROPIC_API_KEY not configured');
    return null;
  }

  const messages: ClaudeMessage[] = [
    { role: 'user', content: userMessage }
  ];

  try {
    const response = await fetch(CLAUDE_API_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        thinking: { type: 'disabled' },
        system: MASTER_SUMMARY_PROMPT,
        messages,
        max_tokens: 1200 // Hebrew needs ~3 tokens per char, 1200 allows ~400 chars
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[CLAUDE] Master API error ${response.status}: ${errorText}`);
      return null;
    }

    const data = await response.json() as ClaudeResponse;

    if (!data.content || data.content.length === 0) {
      console.error('[CLAUDE] No content in master response');
      return null;
    }

    const textContent = data.content.find(c => c.type === 'text');
    return textContent?.text || null;
  } catch (error) {
    console.error('[CLAUDE] Master request failed:', error);
    return null;
  }
}

/**
 * Call Claude API for master channel voice summary
 */
export async function callClaudeForMasterVoice(userMessage: string): Promise<string | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;

  if (!apiKey) {
    console.error('[CLAUDE] ANTHROPIC_API_KEY not configured');
    return null;
  }

  const messages: ClaudeMessage[] = [
    { role: 'user', content: userMessage }
  ];

  try {
    const response = await fetch(CLAUDE_API_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        thinking: { type: 'disabled' },
        system: MASTER_SUMMARY_VOICE_PROMPT,
        messages,
        max_tokens: 2500 // Hebrew needs ~3 tokens per char, 2500 allows ~800 chars
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[CLAUDE] Master voice API error ${response.status}: ${errorText}`);
      return null;
    }

    const data = await response.json() as ClaudeResponse;

    if (!data.content || data.content.length === 0) {
      console.error('[CLAUDE] No content in master voice response');
      return null;
    }

    const textContent = data.content.find(c => c.type === 'text');
    return textContent?.text || null;
  } catch (error) {
    console.error('[CLAUDE] Master voice request failed:', error);
    return null;
  }
}

/**
 * Build prompt for master summary with messages from all groups
 */
export function buildMasterSummaryPrompt(
  messagesByGroup: Map<string, Array<{ senderName: string | null; body: string | null }>>,
  totalCount: number
): string {
  let formattedContent = '';

  for (const [groupName, messages] of messagesByGroup) {
    const groupMessages = messages
      .filter(m => m.body)
      .map(m => {
        const sender = m.senderName || 'Unknown';
        return `${sender}: ${m.body}`;
      })
      .join('\n');

    if (groupMessages) {
      formattedContent += `\n[${groupName}]\n${groupMessages}\n`;
    }
  }

  return `הנה ההודעות מכל הקבוצות (${totalCount} הודעות סה"כ):\n<discussions>${formattedContent}</discussions>`;
}

/**
 * Call Claude API for weekly highlights summary (per group)
 */
export async function callClaudeForWeeklyHighlights(userMessage: string): Promise<string | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;

  if (!apiKey) {
    console.error('[CLAUDE] ANTHROPIC_API_KEY not configured');
    return null;
  }

  const messages: ClaudeMessage[] = [
    { role: 'user', content: userMessage }
  ];

  try {
    const response = await fetch(CLAUDE_API_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        thinking: { type: 'disabled' },
        system: WEEKLY_HIGHLIGHTS_PROMPT,
        messages,
        max_tokens: 4000 // Weekly summary is longer - 1200 Hebrew chars needs ~3600 tokens
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[CLAUDE] Weekly highlights API error ${response.status}: ${errorText}`);
      return null;
    }

    const data = await response.json() as ClaudeResponse;

    if (!data.content || data.content.length === 0) {
      console.error('[CLAUDE] No content in weekly highlights response');
      return null;
    }

    const textContent = data.content.find(c => c.type === 'text');
    return textContent?.text || null;
  } catch (error) {
    console.error('[CLAUDE] Weekly highlights request failed:', error);
    return null;
  }
}

/**
 * Call Claude API for weekly highlights master channel summary
 */
export async function callClaudeForWeeklyMaster(userMessage: string): Promise<string | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;

  if (!apiKey) {
    console.error('[CLAUDE] ANTHROPIC_API_KEY not configured');
    return null;
  }

  const messages: ClaudeMessage[] = [
    { role: 'user', content: userMessage }
  ];

  try {
    const response = await fetch(CLAUDE_API_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        thinking: { type: 'disabled' },
        system: WEEKLY_HIGHLIGHTS_MASTER_PROMPT,
        messages,
        max_tokens: 4000
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[CLAUDE] Weekly master API error ${response.status}: ${errorText}`);
      return null;
    }

    const data = await response.json() as ClaudeResponse;

    if (!data.content || data.content.length === 0) {
      console.error('[CLAUDE] No content in weekly master response');
      return null;
    }

    const textContent = data.content.find(c => c.type === 'text');
    return textContent?.text || null;
  } catch (error) {
    console.error('[CLAUDE] Weekly master request failed:', error);
    return null;
  }
}

/**
 * Build prompt for weekly highlights with messages from last 7 days
 */
export function buildWeeklyHighlightsPrompt(
  messages: Array<{ senderName: string | null; senderNumber: string | null; body: string | null }>,
  groupName: string
): string {
  const formattedMessages = messages
    .filter(m => m.body)
    .map(m => {
      const sender = m.senderName || 'Unknown';
      const number = isValidIsraeliPhone(m.senderNumber) ? ` (@${m.senderNumber})` : '';
      return `${sender}${number}: ${m.body}`;
    })
    .join('\n');

  return `הנה ההודעות מהשבוע האחרון בקבוצת "${groupName}":\n<discussions>\n${formattedMessages}\n</discussions>`;
}

/**
 * Build prompt for weekly highlights master summary (all groups combined)
 */
export function buildWeeklyMasterPrompt(
  messagesByGroup: Map<string, Array<{ senderName: string | null; body: string | null }>>,
  totalCount: number
): string {
  let formattedContent = '';

  for (const [groupName, messages] of messagesByGroup) {
    const groupMessages = messages
      .filter(m => m.body)
      .map(m => {
        const sender = m.senderName || 'Unknown';
        return `${sender}: ${m.body}`;
      })
      .join('\n');

    if (groupMessages) {
      formattedContent += `\n[${groupName}]\n${groupMessages}\n`;
    }
  }

  return `הנה ההודעות מכל הקבוצות מהשבוע האחרון (${totalCount} הודעות סה"כ):\n<discussions>${formattedContent}</discussions>`;
}
