import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'fs';
import { join } from 'path';

/** @param {import('openclaw/plugin-sdk').OpenClawPluginApi} api */
export default function reflectionGuard(api) {
  // Per-session state
  const priorAssistantMsg = new Map();
  const pendingInjection = new Map();
  const classifying = new Set();
  const subagentSessions = new Set();

  // SQLite state — initialized lazily
  let db = null;
  let usingSqlite = false;

  // -------------------------------------------------------------------
  // Session filter helpers
  // -------------------------------------------------------------------

  function isAcpSession(sessionKey) {
    if (!sessionKey) return false;
    if (/^agent:(claude|codex|gemini)(:|$)/i.test(sessionKey)) return true;
    if (/\bacp\b/i.test(sessionKey)) return true;
    return false;
  }

  function isVoiceOrGlassesSession(sessionKey) {
    if (!sessionKey) return false;
    return (
      /\bvoice\b/i.test(sessionKey) ||
      /\bocuclaw\b/i.test(sessionKey) ||
      /\beven[- ]?ai\b/i.test(sessionKey)
    );
  }

  function shouldSkip(sessionKey) {
    if (!sessionKey) return true;
    if (subagentSessions.has(sessionKey)) return true;
    if (isAcpSession(sessionKey)) return true;
    if (isVoiceOrGlassesSession(sessionKey)) return true;
    if (/subagent/.test(sessionKey)) return true;
    return false;
  }

  // -------------------------------------------------------------------
  // Path helpers
  // -------------------------------------------------------------------

  function getWorkspaceDir() {
    return api.config?.agents?.defaults?.workspace || process.env.HOME + '/.openclaw/workspace';
  }

  function getDbPath() {
    return join(getWorkspaceDir(), 'data', 'reflection-guard.db');
  }

  function getQueuePath() {
    return join(getWorkspaceDir(), 'data', 'reflection-plugin', 'classification-queue.jsonl');
  }

  function getClassifierPromptPath() {
    const workspace = getWorkspaceDir();
    const optimised = join(workspace, 'data', 'reflection-plugin', 'autoresearch-classifier', 'classifier-optimized.md');
    const v1 = join(workspace, 'data', 'reflection-plugin', 'classifier-prompt-v1.md');
    if (existsSync(optimised)) return optimised;
    if (existsSync(v1)) return v1;
    return null;
  }

  function getTriagePromptPath() {
    return join(getWorkspaceDir(), 'data', 'reflection-guard-v2', 'triage-prompt.md');
  }

  function getFixesDir() {
    return join(getWorkspaceDir(), 'data', 'reflection-guard-v2', 'fixes');
  }

  function ensureDir(filePath) {
    const dir = filePath.split('/').slice(0, -1).join('/');
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  // -------------------------------------------------------------------
  // SQLite initialization with graceful JSONL fallback
  // -------------------------------------------------------------------

  function initDb() {
    if (db !== null) return usingSqlite;

    try {
      // Dynamic import workaround — use createRequire since node:sqlite is built-in
      const { DatabaseSync } = require('node:sqlite');
      const dbPath = getDbPath();
      ensureDir(dbPath);
      db = new DatabaseSync(dbPath);

      db.exec(`
        CREATE TABLE IF NOT EXISTS corrections (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          date TEXT NOT NULL,
          session_key TEXT,
          category TEXT NOT NULL,
          confidence REAL NOT NULL,
          reasoning TEXT,
          correction_text TEXT,
          assistant_context TEXT,
          triage_result TEXT DEFAULT 'pending',
          mechanical_fix_proposed TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          resolved_at TEXT
        );

        CREATE TABLE IF NOT EXISTS hot_list (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          correction_id INTEGER REFERENCES corrections(id),
          category TEXT NOT NULL,
          summary TEXT NOT NULL,
          frequency INTEGER DEFAULT 1,
          last_seen TEXT NOT NULL,
          active INTEGER DEFAULT 1
        );

        CREATE INDEX IF NOT EXISTS idx_corrections_date ON corrections(date);
        CREATE INDEX IF NOT EXISTS idx_corrections_category ON corrections(category);
        CREATE INDEX IF NOT EXISTS idx_hot_list_active ON hot_list(active);
      `);

      usingSqlite = true;
      api.logger?.info?.('[reflection-guard] SQLite initialized at', dbPath);
    } catch (err) {
      db = 'failed'; // Mark as attempted so we don't retry
      usingSqlite = false;
      api.logger?.warn?.('[reflection-guard] SQLite unavailable, falling back to JSONL:', err.message);
    }

    return usingSqlite;
  }

  // -------------------------------------------------------------------
  // Storage: SQLite or JSONL fallback
  // -------------------------------------------------------------------

  function storeCorrection({ date, sessionKey, category, confidence, reasoning, correctionText, assistantContext }) {
    if (initDb() && db && db !== 'failed') {
      const stmt = db.prepare(`
        INSERT INTO corrections (date, session_key, category, confidence, reasoning, correction_text, assistant_context)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const result = stmt.run(date, sessionKey || null, category, confidence, reasoning || null, correctionText || null, assistantContext || null);
      return Number(result.lastInsertRowid);
    }

    // JSONL fallback
    const queuePath = getQueuePath();
    ensureDir(queuePath);
    const entry = JSON.stringify({
      ts: new Date().toISOString(),
      date,
      sessionKey,
      category,
      confidence,
      reasoning,
      correctionText,
      assistantContext: assistantContext?.slice(0, 2000),
    });
    try {
      appendFileSync(queuePath, entry + '\n', 'utf8');
    } catch (e) {
      api.logger?.warn?.('[reflection-guard] Failed to write JSONL fallback:', e.message);
    }
    return null;
  }

  function updateTriageResult(correctionId, triageResult, mechanicalFix) {
    if (!usingSqlite || !db || db === 'failed' || correctionId == null) return;
    try {
      const stmt = db.prepare(`UPDATE corrections SET triage_result = ?, mechanical_fix_proposed = ? WHERE id = ?`);
      stmt.run(triageResult, mechanicalFix ? JSON.stringify(mechanicalFix) : null, correctionId);
    } catch (e) {
      api.logger?.warn?.('[reflection-guard] Failed to update triage result:', e.message);
    }
  }

  function upsertHotList(correctionId, category, summary) {
    if (!usingSqlite || !db || db === 'failed') return;
    try {
      const now = new Date().toISOString().split('T')[0];
      const existing = db.prepare(`SELECT id, frequency FROM hot_list WHERE category = ? AND active = 1`).get(category);
      if (existing) {
        db.prepare(`UPDATE hot_list SET frequency = ?, last_seen = ?, summary = ?, correction_id = ? WHERE id = ?`)
          .run(existing.frequency + 1, now, summary, correctionId, existing.id);
      } else {
        db.prepare(`INSERT INTO hot_list (correction_id, category, summary, last_seen) VALUES (?, ?, ?, ?)`)
          .run(correctionId, category, summary, now);
      }
    } catch (e) {
      api.logger?.warn?.('[reflection-guard] Failed to upsert hot_list:', e.message);
    }
  }

  function getActiveHotList(limit = 3) {
    if (!usingSqlite || !db || db === 'failed') return [];
    try {
      // Decay: deactivate entries not seen in 14 days
      const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      db.prepare(`UPDATE hot_list SET active = 0 WHERE active = 1 AND last_seen < ?`).run(cutoff);

      return db.prepare(`SELECT category, summary, frequency FROM hot_list WHERE active = 1 ORDER BY frequency DESC, last_seen DESC LIMIT ?`).all(limit);
    } catch (e) {
      api.logger?.warn?.('[reflection-guard] Failed to query hot_list:', e.message);
      return [];
    }
  }

  // -------------------------------------------------------------------
  // Triage: can this correction be mechanically prevented?
  // -------------------------------------------------------------------

  function parseJsonResult(text) {
    if (!text) return null;
    const cleaned = text.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch (_) {
      return null;
    }
  }

  async function triageCorrection(correctionId, category, reasoning, correctionText) {
    if (!api.runtime?.subagent?.run) return;

    let triagePrompt = FALLBACK_TRIAGE_PROMPT;
    try {
      const promptPath = getTriagePromptPath();
      if (existsSync(promptPath)) {
        triagePrompt = readFileSync(promptPath, 'utf8');
      }
    } catch (_) {}

    // Gather existing plugin names for context
    let existingPlugins = '';
    try {
      const extDir = (process.env.HOME || '') + '/.openclaw/extensions';
      if (existsSync(extDir)) {
        const { readdirSync } = require('fs');
        existingPlugins = readdirSync(extDir).join(', ');
      }
    } catch (_) {}

    const triageRequest = [
      'Triage this correction and determine if it can be mechanically prevented by an OpenClaw plugin hook.',
      '',
      `Category: ${category}`,
      `Reasoning: ${reasoning}`,
      `Correction: ${correctionText}`,
      '',
      `Existing plugins: ${existingPlugins}`,
      '',
      'Respond ONLY in JSON:',
      '{"preventable": true|false, "hook_type": "hook_name_or_null", "description": "what the gate would do"}',
    ].join('\n');

    try {
      const triageKey = `agent:reflection-guard:triage:${Date.now()}`;
      const { runId } = await api.runtime.subagent.run({
        sessionKey: triageKey,
        message: triageRequest,
        systemPrompt: triagePrompt,
        deliver: false,
        model: 'gemini-2.5-flash',
      });

      const runResult = await api.runtime.subagent.waitForRun({ runId, timeoutMs: 15000 });
      const result = parseJsonResult(runResult?.text ?? runResult?.output ?? '');

      try {
        await api.runtime.subagent.deleteSession({ sessionKey: triageKey });
      } catch (_) {}

      if (!result) {
        updateTriageResult(correctionId, 'skipped', null);
        return;
      }

      if (result.preventable) {
        updateTriageResult(correctionId, 'mechanical', {
          hook_type: result.hook_type,
          description: result.description,
          status: 'proposed',
        });
        await proposeMechanicalFix(correctionId, category, reasoning, correctionText, result);
      } else {
        updateTriageResult(correctionId, 'behavioral', null);
        upsertHotList(correctionId, category, `${reasoning}. Fix: ${correctionText?.slice(0, 100) || 'see correction'}`);
      }
    } catch (err) {
      api.logger?.warn?.('[reflection-guard] Triage failed:', err.message);
      updateTriageResult(correctionId, 'skipped', null);
    }
  }

  // -------------------------------------------------------------------
  // ACP Spawn: Dr. Claudius pattern for mechanical fixes
  // -------------------------------------------------------------------

  function getNextFixNumber() {
    const fixesDir = getFixesDir();
    ensureDir(fixesDir + '/dummy');
    try {
      const { readdirSync } = require('fs');
      const files = readdirSync(fixesDir).filter(f => /^fix-\d+-plan\.md$/.test(f));
      if (files.length === 0) return 1;
      const nums = files.map(f => parseInt(f.match(/fix-(\d+)/)[1], 10));
      return Math.max(...nums) + 1;
    } catch (_) {
      return 1;
    }
  }

  async function proposeMechanicalFix(correctionId, category, reasoning, correctionText, triageResult) {
    const fixNum = getNextFixNumber();
    const fixId = String(fixNum).padStart(3, '0');
    const planPath = join(getFixesDir(), `fix-${fixId}-plan.md`);

    const planContent = [
      '---',
      `fix_id: ${fixId}`,
      `correction_id: ${correctionId}`,
      `category: ${category}`,
      `status: proposed`,
      `created: ${new Date().toISOString()}`,
      '---',
      '',
      `# Mechanical Fix ${fixId}: ${category}`,
      '',
      '## Correction',
      reasoning,
      correctionText || '',
      '',
      '## Proposed Gate',
      `- Hook type: ${triageResult.hook_type}`,
      `- Description: ${triageResult.description}`,
      '',
      '## Implementation',
      `Create or modify an OpenClaw plugin hook at ~/.openclaw/extensions/ that intercepts via \`${triageResult.hook_type}\` to prevent this pattern.`,
      '',
      '## Status',
      'Awaiting approval in #alerts.',
    ].join('\n');

    ensureDir(planPath);
    writeFileSync(planPath, planContent, 'utf8');
    api.logger?.info?.(`[reflection-guard] Fix plan written: ${planPath}`);

    // Post to Discord #alerts
    const alertMessage = [
      `**[Reflection Guard] Mechanical Fix Proposed — fix-${fixId}**`,
      '',
      `**Category:** ${category}`,
      `**Correction:** ${reasoning}`,
      `**Proposed hook:** \`${triageResult.hook_type}\` — ${triageResult.description}`,
      '',
      `Plan: \`${planPath}\``,
      '',
      'React ✅ to approve, ❌ to reject.',
    ].join('\n');

    try {
      if (api.runtime?.messaging?.send) {
        await api.runtime.messaging.send({
          channel: '1483698572326076498',
          content: alertMessage,
        });
        api.logger?.info?.(`[reflection-guard] Fix proposal posted to #alerts`);
      } else {
        api.logger?.info?.(`[reflection-guard] Messaging API unavailable. Fix plan at: ${planPath}`);
      }
    } catch (err) {
      api.logger?.warn?.('[reflection-guard] Failed to post to #alerts:', err.message);
    }
  }

  // -------------------------------------------------------------------
  // Classification — async, non-blocking
  // -------------------------------------------------------------------

  async function classifyAsync(sessionKey, assistantText, userText) {
    if (classifying.has(sessionKey)) return;
    classifying.add(sessionKey);

    try {
      const classifierPath = getClassifierPromptPath();
      let systemPrompt = FALLBACK_CLASSIFIER_PROMPT;
      if (classifierPath) {
        try {
          systemPrompt = readFileSync(classifierPath, 'utf8');
        } catch (e) {
          api.logger?.warn?.('[reflection-guard] Could not read classifier prompt:', e.message);
        }
      }

      const classificationRequest = [
        'Classify the following exchange.',
        '',
        '<assistant_message>',
        assistantText.slice(0, 2000),
        '</assistant_message>',
        '',
        '<user_message>',
        userText.slice(0, 1000),
        '</user_message>',
        '',
        'Respond ONLY in this JSON format (no markdown, no explanation):',
        '{"label":"CORRECTION"|"OK","confidence":0.0-1.0,"category":"CATEGORY","reasoning":"brief","user_correction":"what user said should be done differently"}',
      ].join('\n');

      let result = null;

      if (api.runtime?.subagent?.run) {
        const classifyKey = `agent:reflection-guard:classify:${Date.now()}`;
        try {
          const { runId } = await api.runtime.subagent.run({
            sessionKey: classifyKey,
            message: classificationRequest,
            systemPrompt,
            deliver: false,
            model: 'gemini-2.5-flash',
          });

          const runResult = await api.runtime.subagent.waitForRun({ runId, timeoutMs: 15000 });
          result = parseJsonResult(runResult?.text ?? runResult?.output ?? '');

          try {
            await api.runtime.subagent.deleteSession({ sessionKey: classifyKey });
          } catch (_) {}
        } catch (err) {
          api.logger?.warn?.('[reflection-guard] Subagent classify failed, queuing:', err.message);
        }
      }

      if (!result) {
        writeToQueue(assistantText, userText, sessionKey);
        return;
      }

      if (result.label === 'CORRECTION' && result.confidence > 0.7) {
        const date = new Date().toISOString().split('T')[0];
        const category = result.category || 'Uncategorised';
        const reasoning = result.reasoning || 'Pattern detected';
        const correctionText = result.user_correction || userText.slice(0, 200);

        // Store to SQLite (or JSONL fallback)
        const correctionId = storeCorrection({
          date,
          sessionKey,
          category,
          confidence: result.confidence,
          reasoning,
          correctionText,
          assistantContext: assistantText.slice(0, 2000),
        });

        // Inject pending summary for next turn
        const summary = `${category}: ${reasoning}`;
        pendingInjection.set(sessionKey, summary);
        api.logger?.info?.('[reflection-guard] Correction logged:', summary);

        // Triage asynchronously (don't block the main flow)
        triageCorrection(correctionId, category, reasoning, correctionText).catch(err => {
          api.logger?.warn?.('[reflection-guard] Triage async error:', err.message);
        });
      }
    } catch (err) {
      api.logger?.error?.('[reflection-guard] Classification error:', err.message);
    } finally {
      classifying.delete(sessionKey);
    }
  }

  function writeToQueue(assistantText, userText, sessionKey) {
    const queuePath = getQueuePath();
    ensureDir(queuePath);
    const entry = JSON.stringify({
      ts: new Date().toISOString(),
      sessionKey,
      assistantText: assistantText.slice(0, 2000),
      userText: userText.slice(0, 1000),
    });
    try {
      appendFileSync(queuePath, entry + '\n', 'utf8');
    } catch (e) {
      api.logger?.warn?.('[reflection-guard] Failed to write to queue:', e.message);
    }
  }

  // -------------------------------------------------------------------
  // Hooks
  // -------------------------------------------------------------------

  // 1. Inject hot list + pending correction at session/turn start
  api.on('before_agent_start', (event, ctx) => {
    if (shouldSkip(ctx.sessionKey)) return;

    const parts = [];

    // Hot list injection (session start)
    const hotItems = getActiveHotList(3);
    if (hotItems.length > 0) {
      const lines = hotItems.map((item, i) =>
        `${i + 1}. ${item.category} (${item.frequency}x): ${item.summary}`
      );
      parts.push(`[REFLECTION — Active patterns to avoid]\n${lines.join('\n')}`);
    }

    // Pending single-correction injection
    if (pendingInjection.has(ctx.sessionKey)) {
      const summary = pendingInjection.get(ctx.sessionKey);
      pendingInjection.delete(ctx.sessionKey);
      parts.push(`[REFLECTION] Recent correction detected: ${summary}. Avoid repeating this pattern.`);
    }

    if (parts.length === 0) return;

    return {
      prependContext: parts.join('\n\n'),
    };
  });

  // 2. After each LLM turn: classify user msg vs prior assistant msg
  api.on('llm_output', (event, ctx) => {
    if (!ctx.sessionKey || shouldSkip(ctx.sessionKey)) return;

    const userText = event.userTexts?.join('\n') ?? '';
    const currentAssistantText = event.assistantTexts?.join('\n') ?? event.text ?? event.output ?? '';

    // Classify: current user message vs PRIOR assistant message
    const prior = priorAssistantMsg.get(ctx.sessionKey);
    if (prior && userText && userText.length > 10) {
      classifyAsync(ctx.sessionKey, prior, userText).catch(err => {
        api.logger?.error?.('[reflection-guard] Async classification failed:', err.message);
      });
    }

    // Update prior for next turn
    if (currentAssistantText) {
      priorAssistantMsg.set(ctx.sessionKey, currentAssistantText);
    }
  });

  // 3. Register child sessions so they get skipped
  api.on('subagent_spawning', (event, ctx) => {
    if (event.childSessionKey) subagentSessions.add(event.childSessionKey);
  });

  // 4. Clean up per-session state
  api.on('session_end', (event, ctx) => {
    if (!ctx.sessionKey) return;
    priorAssistantMsg.delete(ctx.sessionKey);
    pendingInjection.delete(ctx.sessionKey);
    classifying.delete(ctx.sessionKey);
    subagentSessions.delete(ctx.sessionKey);
  });
}

// -------------------------------------------------------------------
// Fallback classifier prompt
// -------------------------------------------------------------------

const FALLBACK_CLASSIFIER_PROMPT = `You are a correction classifier for an AI assistant conversation.

Your job: determine whether the user's message is correcting, contradicting, or redirecting the assistant.

A CORRECTION is when the user:
- Points out a factual mistake the assistant made
- Tells the assistant it did the wrong thing or missed a step
- Overrides a wrong assumption the assistant made
- Redirects the assistant because it violated a rule or process
- Expresses frustration about the assistant repeating a pattern or ignoring a constraint
- Corrects a style/tone/format violation

NOT a correction:
- The user providing new information for a new task
- Normal follow-up questions building on the assistant's output
- The user agreeing with the assistant and moving on
- The user asking for a minor tweak without implying the assistant was wrong

Categories: PROCESS_VIOLATION | FACTUAL_ERROR | STYLE_VIOLATION | ASSUMPTION_WRONG | RULE_REPEATED | SCOPE_DRIFT | OTHER

Respond ONLY in this JSON format. No markdown, no preamble:
{"label":"CORRECTION"|"OK","confidence":0.0-1.0,"category":"CATEGORY","reasoning":"One sentence explanation","user_correction":"What the user said the assistant should have done differently"}`;

// -------------------------------------------------------------------
// Fallback triage prompt
// -------------------------------------------------------------------

const FALLBACK_TRIAGE_PROMPT = `You are a triage classifier for an AI assistant's self-correction system.

Given a correction that the user made to the assistant, determine whether it can be MECHANICALLY PREVENTED by an OpenClaw plugin hook.

OpenClaw plugin hooks available:
- before_tool_call: fires before any tool is executed. Can block or modify tool calls.
- llm_output: fires after the LLM produces output. Can inspect text for patterns.
- subagent_spawning: fires before a sub-agent is created. Can block spawns.
- before_agent_start: fires at the start of each turn. Can inject context.
- session_end: fires when a session ends. For cleanup.

A correction is MECHANICALLY PREVENTABLE if:
- It involves a pattern that can be detected in text output (e.g., forbidden characters, missing tags)
- It involves a tool call that should be blocked under certain conditions
- It involves a sub-agent spawn that should require certain preconditions
- It involves missing context that could be injected automatically

A correction is NOT mechanically preventable if:
- It requires understanding nuanced context or intent
- It's about judgment, tone, or creative decisions
- It's about the quality or accuracy of research/analysis
- It's about understanding when rules apply vs don't apply

Respond ONLY in JSON:
{"preventable": true|false, "hook_type": "hook_name_or_null", "description": "what the gate would do to prevent this pattern"}`;
