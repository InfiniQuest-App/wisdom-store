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

  // ── THE REAL CONTEXT SIZE IS RECORDED, NOT ESTIMATED ──────────────────────
  // Every assistant turn carries message.usage from the API. The prompt the model
  // actually saw = input_tokens + cache_read_input_tokens + cache_creation_input_tokens
  // — the cache split is just an optimization; the SUM is the true context size,
  // and it already includes everything the char-length estimate structurally
  // cannot see: the system prompt, every CLAUDE.md, the MCP tool schemas,
  // tool_use/tool_result payloads (which live as CONTENT BLOCKS, never top-level
  // types — so the old estimate's tool counter on line ~61 was always 0), and
  // thinking. The estimate therefore ran ~3x low and told wedged sessions they
  // were fine. Read the recorded number instead of guessing at it.
  // Verified 2026-08-05: on a freshly-pruned chain the recorded sum was 88,786
  // (~8-9% of a 1M window), matching the pane's own %, while the estimate read
  // roughly a third of that.
  let recordedTokens = null;
  let msgsSinceRecorded = 0;
  for (let i = chain.length - 1; i >= 0; i--) {
    if (chain[i].data.type !== 'assistant') continue;
    // Non-lightweight entries carry the parsed message; lightweight ones (>50MB
    // files) don't, so re-read just this one line rather than parsing the file.
    const full = chain[i].data.message
      ? chain[i].data
      : (readJsonlLine(filePath, chain[i].line) || null);
    const usage = full && full.message && full.message.usage;
    if (usage) {
      recordedTokens = (usage.input_tokens || 0)
        + (usage.cache_read_input_tokens || 0)
        + (usage.cache_creation_input_tokens || 0);
      // Entries after this turn (a fresh user/tool message not yet answered) are
      // not in that count, so the real current size is somewhat HIGHER. Right
      // after a restart the reverse can hold — the last recorded turn predates
      // the prune — which is why the number is labeled "as of last turn, stale
      // if just restarted".
      msgsSinceRecorded = (chain.length - 1) - i;
      break;
    }
  }
  // Authoritative when present; fall back to the char estimate only when no turn
  // has been recorded yet (a brand-new session, or the instant after a restart
  // before the first turn writes a usage record).
  const effectiveTokens = recordedTokens != null ? recordedTokens : totalTokens;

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
  const usagePercent = Math.round((effectiveTokens / contextWindow) * 100);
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
    `**File size**: ${(fileSize / 1024 / 1024).toFixed(1)} MiB`,  // label matches the /1024² math: mislabeling MiB as "MB" makes a reader comparing a decimal-MB figure think the file SHRANK (impossible — transcripts only grow)
    isLarge ? `*(large file — using lightweight parsing)*` : '',
    ``,
    `### Active Chain`,
    `- **Total messages**: ${chain.length}`,
    `- **User messages**: ${userMessages}`,
    `- **Assistant messages**: ${assistantMessages}`,
    `- **Tool messages**: ${toolMessages}`,
    otherMessages > 0 ? `- **Other**: ${otherMessages}` : '',
    ``,
    `### Context Size`,
    recordedTokens != null
      ? `- **Recorded**: ~${recordedTokens.toLocaleString()} tokens — API-reported as of the last turn (input + cache). Includes system prompt, CLAUDE.md, tool schemas, tool payloads & thinking.`
      : `- **Recorded**: none yet — no assistant turn on this chain carries a usage record (fresh session, or just restarted). Using the estimate below until the first turn.`,
    (recordedTokens != null && msgsSinceRecorded > 0)
      ? `  - ⚠️ ${msgsSinceRecorded} message(s) added since that turn — actual is somewhat higher.`
      : '',
    (recordedTokens != null)
      ? `  - _As of the last turn; stale right after a restart until the first new turn refreshes it._`
      : '',
    `- **Char estimate**: ~${totalTokens.toLocaleString()} tokens${isLarge ? ' (rough — from line length)' : ''} — structurally low (counts text only; misses schemas, tool payloads, system). Shown for comparison.`,
    !isLarge ? `- **Thinking tokens**: ~${thinkingTokens.toLocaleString()} (${totalTokens > 0 ? Math.round((thinkingTokens / totalTokens) * 100) : 0}% of estimate)` : '',
    `- **Context usage**: ~${usagePercent}% of ${windowLabel} window (${modelLabel})`,
    `- **Headroom**: ~${Math.max(0, contextWindow - effectiveTokens).toLocaleString()} tokens left`,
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
