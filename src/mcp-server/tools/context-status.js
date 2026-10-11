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
import * as os from 'os';
import * as path from 'path';
import {
  findConversationFile,
  readJsonl,
  readJsonlLine,
  walkChain,
  estimateTokens,
  getMessageContent
} from '../lib/jsonl.js';

/**
 * Resolve the session's model from conversation entries.
 *
 * Exported because this is where three live mis-sizings originated and nothing
 * covered it. Pure by design: it takes entries, not a path, so it can be tested
 * without writing conversation files into the real ~/.claude/projects tree.
 *
 * Handles BOTH entry shapes. `readJsonl` switches to lightweight parsing above
 * 50MB and those entries carry only uuid/parentUuid/type plus the raw line —
 * never `data.message`. So on exactly the large, long-running sessions this tool
 * exists to serve, the parsed path sees no model at all and the window silently
 * fell back to an assumption (one session's file was 52MB).
 *
 * Scans every entry, orphans included: a session's model does not change
 * because its chain was trimmed, so an orphaned turn naming it is recovering a
 * known fact rather than guessing. Last match wins — the most recent turn.
 *
 * @param {{data?: any, rawLine?: string}[]} entries
 * @returns {string|null} Model id, or null when genuinely undeterminable
 */
export function resolveModelFromEntries(entries) {
  const MODEL_RE = /"model"\s*:\s*"([^"]+)"/;
  let found = null;
  for (const entry of entries || []) {
    // Assistant turns only. Other line types can carry a `model` field from
    // unrelated contexts, and resolving a session to a model that never
    // produced its turns mis-sizes the window in the other direction.
    if (entry.data && entry.data.type && entry.data.type !== 'assistant') continue;
    const parsed = entry.data && entry.data.message && entry.data.message.model;
    if (parsed) { found = parsed; continue; }
    const raw = entry.rawLine;
    if (raw && raw.includes('"model"')) {
      const m = MODEL_RE.exec(raw);
      if (m && m[1] && m[1] !== '<synthetic>') found = m[1];
    }
  }
  return found;
}

/**
 * Other copies of the same conversation id in OTHER project dirs.
 *
 * The same id legitimately appears in several places — a worktree lane and its
 * parent project, plus `.pruned-archive/` snapshots. `findConversationFile`
 * picks the most-recently-modified, which is a reasonable default and is not
 * always the session's own file. Nothing said which copy won, so a reading
 * taken against the wrong one looked exactly like a correct reading; that is
 * what made a reported discrepancy (2026-08-22) undiagnosable after the
 * fact. Naming the alternatives costs one line and makes the next one checkable.
 *
 * @returns {{path: string, size: number, mtime: number}[]} Sorted newest first
 */
function findDuplicateConversationFiles(conversationId, chosenPath) {
  const projectsDir = path.join(os.homedir(), '.claude', 'projects');
  const out = [];
  let dirs;
  try { dirs = fs.readdirSync(projectsDir); } catch { return out; }
  for (const d of dirs) {
    for (const rel of [`${conversationId}.jsonl`, path.join('.pruned-archive', `${conversationId}.jsonl`)]) {
      const candidate = path.join(projectsDir, d, rel);
      if (candidate === chosenPath) continue;
      try {
        const st = fs.statSync(candidate);
        out.push({ path: candidate, size: st.size, mtime: st.mtimeMs });
      } catch { /* not present */ }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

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
  const duplicateFiles = findDuplicateConversationFiles(args.conversation_id, filePath);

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
  // Resolve the model from the RAW LINES when the parsed path yielded nothing.
  //
  // This is the actual mechanism behind the reported defect, and it is not the
  // one it looks like. `readJsonl` switches to lightweight parsing for files
  // over 50MB, and lightweight entries carry only uuid/parentUuid/type — never
  // `data.message`. So on exactly the large, long-running sessions this tool
  // exists to help, the chain loop above CANNOT see a model at all, and the
  // window silently fell back to an assumption. one session's file was 52MB.
  //
  // Scanning every entry (orphans included) is also correct rather than merely
  // convenient: a session's model does not change because its chain was
  // trimmed, so an orphaned turn naming it is recovering a known fact. Cheap —
  // a regex over lines already in memory.
  if (!lastModel) lastModel = resolveModelFromEntries(entries);

  const modelFamily = (() => {
    const t = String(lastModel || '').toLowerCase();
    for (const f of ['opus', 'sonnet', 'fable', 'haiku']) if (t.includes(f)) return f;
    return null;
  })();
  // When the model is UNKNOWN, do not assume a window and do not derive a
  // percentage from the assumption.
  //
  // This previously assumed 200k, reasoning that over-reporting usage prompts a
  // "harmless extra prune". Three live instances showed it is not harmless, and
  // that the reasoning had the wrong failure model:
  //   - session A (2026-08-30): printed "~97% of 200k · headroom ~5,400" while the
  //     pane read 20% of a 1M window. "Headroom ~5,400" invites an emergency
  //     mid-task truncate — the opposite of harmless.
  //   - session B (2026-08-08): "126% of 200k" at a real ~25%.
  //   - session C  (2026-08-22): read LOW against real usage — the reassuring
  //     direction, which is worse: it invites complacency and nothing prompts a
  //     second look.
  // The dashboard, whose pane % is the instrument of record, defaults the other
  // way (1M). Two components disagreeing on the denominator is precisely why
  // neither assumption should be printed as a number.
  //
  // The parenthetical "(model unknown, assuming 200k)" was already present and
  // did not help: a number printed is a number acted on. So when the model
  // cannot be resolved, report the ABSOLUTE token count — which is real — and
  // say plainly that the percentage cannot be computed.
  const contextWindow = modelFamily ? MODEL_CONTEXT_WINDOW[modelFamily] : null;
  const windowKnown = contextWindow !== null;
  // NOT clamped to 100. An over-budget session is a real and actionable state,
  // and Math.min(100, ...) made it indistinguishable from exactly-full.
  const usagePercent = windowKnown ? Math.round((effectiveTokens / contextWindow) * 100) : null;
  const windowLabel = !windowKnown ? 'unknown window'
    : contextWindow >= 1000000 ? `${contextWindow / 1000000}M`
    : `${Math.round(contextWindow / 1000)}k`;
  const modelLabel = windowKnown
    ? `${lastModel} → ${windowLabel}`
    : 'model unresolved';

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
    `**File size**: ${(fileSize / 1024 / 1024).toFixed(1)} MiB`,  // label matches the /1024² math: mislabeling MiB as "MB" makes a reader comparing a decimal-MB figure think the file SHRANK (impossible — transcripts only grow) (2026-08-05)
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
    // Both of these are DERIVED from the window. With no window they are not
    // "approximate" — they are arbitrary, and printing them anyway is what put
    // "headroom ~5,400" in front of a session that had ~800k free.
    windowKnown
      ? `- **Context usage**: ~${usagePercent}% of ${windowLabel} window (${modelLabel})`
      : `- **Context usage**: cannot be computed — ${modelLabel}. The absolute token count above is real; the percentage is not available. Read your pane's \`[ctx:N%]\` for the true figure.`,
    windowKnown
      ? `- **Headroom**: ~${Math.max(0, contextWindow - effectiveTokens).toLocaleString()} tokens left`
      : '',
    ``,
    `### File Health`,
    `- **Read from**: ${filePath}`,
    // Only when there IS ambiguity — a single-copy session should not be made
    // to read a warning about a situation it is not in.
    duplicateFiles.length > 0
      ? `- ⚠️ **${duplicateFiles.length} other cop${duplicateFiles.length === 1 ? 'y' : 'ies'} of this conversation id exist**; the most-recently-modified was read. If this figure disagrees with your pane, check whether your session is the copy above:\n${duplicateFiles.map(d => `    - ${d.path} (${(d.size / 1048576).toFixed(1)}MB, modified ${new Date(d.mtime).toISOString().slice(0, 16).replace('T', ' ')})`).join('\n')}`
      : '',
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
