/**
 * context_status tool
 *
 * Reports context usage for the current conversation:
 * - Message count (in active chain)
 * - Total messages in file (including orphaned)
 * - Estimated token usage
 * - Chain depth breakdown (user/assistant/tool messages)
 * - Bloat indicators
 */

import fs from 'fs';
import {
  findConversationFile,
  readJsonl,
  readJsonlLine,
  walkChain,
  estimateTokens,
  getMessageContent
} from '../lib/jsonl.js';

export async function handleContextStatus(args) {
  const filePath = findConversationFile(args.conversation_id);
  if (!filePath) {
    return {
      content: [{ type: 'text', text: 'No conversation file found for this project.' }],
      isError: true
    };
  }

  const fileSize = fs.statSync(filePath).size;
  const isLarge = fileSize > 50 * 1024 * 1024;

  // Use lightweight mode for chain walking on large files
  const entries = readJsonl(filePath, { lightweight: isLarge });
  const chain = walkChain(entries);

  // Count message types in the active chain
  let userMessages = 0;
  let assistantMessages = 0;
  let toolMessages = 0;
  let otherMessages = 0;
  let totalTokens = 0;
  let thinkingTokens = 0;
  // The model drives the context window, and getting it wrong is not cosmetic:
  // reporting "100% of 200k" to a session that actually has 1M tells it to prune
  // when it has two thirds of its window free. Observed 2026-07-26 on a live
  // Opus session reading 313K tokens: this tool said 100%, the truth was ~31%.
  let lastModel = null;

  for (const entry of chain) {
    const type = entry.data.type;
    if (type === 'user') userMessages++;
    else if (type === 'assistant') {
      assistantMessages++;
      // Assistant entries carry the model that produced them; the most recent
      // one is the session's current model.
      const m = entry.data.message && entry.data.message.model;
      if (m) lastModel = m;
    }
    else if (type === 'tool_result' || type === 'tool_use') toolMessages++;
    else otherMessages++;

    // For token estimation on large files, selectively parse chain messages
    if (isLarge) {
      // Use raw line length as rough token proxy (avoids full JSON parse)
      const lineLen = entry.rawLine ? entry.rawLine.length : 0;
      totalTokens += Math.ceil(lineLen / 4);
    } else {
      const content = getMessageContent(entry);
      totalTokens += estimateTokens(content);

      // Count thinking tokens separately
      if (entry.data.message && Array.isArray(entry.data.message.content)) {
        for (const block of entry.data.message.content) {
          if (block.type === 'thinking') {
            thinkingTokens += estimateTokens(block.thinking || '');
          }
        }
      }
    }
  }

  const orphanedMessages = entries.length - chain.length;
  const conversationId = filePath.match(/([a-f0-9-]+)\.jsonl$/)?.[1] || 'unknown';

  // Context window is MODEL-DEPENDENT. Hardcoding 200k under-reported the
  // window by 5x for every current model except Haiku, which inverts the advice
  // this tool exists to give: a session at 313K tokens on a 1M model was told
  // "100%", i.e. prune now, when ~69% of its window was free.
  //
  // A percentage is only meaningful against the right denominator — so report
  // BOTH, and name the model. Sessions genuinely misremember their own window,
  // and a bare percentage lets that error stand uncorrected.
  const MODEL_CONTEXT_WINDOW = { opus: 1000000, sonnet: 1000000, fable: 1000000, haiku: 200000 };
  const modelFamily = (() => {
    const t = String(lastModel || '').toLowerCase();
    for (const f of ['opus', 'sonnet', 'fable', 'haiku']) if (t.includes(f)) return f;
    return null;
  })();
  // Unknown model: assume the smaller window. Over-reporting usage prompts a
  // harmless extra prune; under-reporting lets a session run into a wall.
  const contextWindow = MODEL_CONTEXT_WINDOW[modelFamily] || 200000;
  // NOT clamped to 100. An over-budget session is a real and actionable state,
  // and Math.min(100, ...) made it indistinguishable from exactly-full.
  const usagePercent = Math.round((totalTokens / contextWindow) * 100);
  const windowLabel = contextWindow >= 1000000
    ? `${contextWindow / 1000000}M`
    : `${Math.round(contextWindow / 1000)}k`;
  const modelLabel = lastModel
    ? `${lastModel} → ${windowLabel}`
    : `model unknown, assuming ${windowLabel}`;

  // Bloat detection
  const bloatIndicators = [];
  if (orphanedMessages > 10) {
    bloatIndicators.push(`${orphanedMessages} orphaned messages (can be pruned from file)`);
  }
  if (!isLarge && thinkingTokens > totalTokens * 0.3) {
    bloatIndicators.push(`Thinking blocks are ${Math.round((thinkingTokens / totalTokens) * 100)}% of context`);
  }
  if (userMessages > 0 && toolMessages / userMessages > 10) {
    bloatIndicators.push(`High tool message ratio (${toolMessages} tool vs ${userMessages} user)`);
  }

  const report = [
    `## Context Status`,
    ``,
    `**Conversation**: \`${conversationId}\``,
    `**File size**: ${(fileSize / 1024 / 1024).toFixed(1)} MB`,
    isLarge ? `*(large file — using lightweight parsing)*` : '',
    ``,
    `### Active Chain`,
    `- **Total messages**: ${chain.length}`,
    `- **User messages**: ${userMessages}`,
    `- **Assistant messages**: ${assistantMessages}`,
    `- **Tool messages**: ${toolMessages}`,
    otherMessages > 0 ? `- **Other**: ${otherMessages}` : '',
    ``,
    `### Token Estimate`,
    `- **Estimated tokens**: ~${totalTokens.toLocaleString()}${isLarge ? ' (rough — from line length)' : ''}`,
    !isLarge ? `- **Thinking tokens**: ~${thinkingTokens.toLocaleString()} (${totalTokens > 0 ? Math.round((thinkingTokens / totalTokens) * 100) : 0}%)` : '',
    `- **Context usage**: ~${usagePercent}% of ${windowLabel} window (${modelLabel})`,
    `- **Headroom**: ~${Math.max(0, contextWindow - totalTokens).toLocaleString()} tokens left`,
    ``,
    `### File Health`,
    `- **Total lines in file**: ${entries.length}`,
    `- **Orphaned messages**: ${orphanedMessages}`,
    bloatIndicators.length > 0
      ? `\n### Bloat Indicators\n${bloatIndicators.map(b => `- ⚠️ ${b}`).join('\n')}`
      : '- No bloat detected',
  ].filter(Boolean).join('\n');

  return {
    content: [{ type: 'text', text: report }]
  };
}
