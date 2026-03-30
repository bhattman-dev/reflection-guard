import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { createRequire } from 'module';
import { randomUUID } from 'crypto';

const require_ = createRequire(import.meta.url);

// Validation constants
const VALID_CATEGORIES = new Set([
  'PROCESS_VIOLATION', 'FACTUAL_ERROR', 'STYLE_VIOLATION',
  'ASSUMPTION_WRONG', 'RULE_REPEATED', 'SCOPE_DRIFT', 'OTHER',
  // Additional categories from eval dataset
  'external-write-violation', 'process-violation', 'factual-error',
  'style-violation', 'localhost-violation', 'debugging-too-long',
  'time-estimate', 'scope-creep',
]);

/** @param {import('openclaw/plugin-sdk').OpenClawPluginApi} api */
export default function reflectionGuard(api) {
  // Per-session state
  const priorAssistantMsg = new Map();   // sessionKey → string
  const pendingInjection = new Map();    // sessionKey → string
  const classifying = new Map();         // sessionKey → Promise (for await-on-next-turn)
  const pendingQueue = new Map();        // sessionKey → Array<{assistantText, userText}>
  const subagentSessions = new Set();
  const sessionLastSeen = new Map();     // sessionKey → timestamp (for stale sweep)

  // SQLite state
  let db = null;
  let dbInitAttempted = false;
  let usingSqlite = false;

  // Decay timer
  let decayInterval = null;
  // Stale session sweep timer
  let sweepInterval = null;

  // -------------------------------------------------------------------
  // Config helpers
  // -------------------------------------------------------------------

  function cfg(key, fallback) {
    return api.config?.[key] ?? fallback;
  }

  function getModel() { return cfg('model', 'google/gemini-2.5-flash'); }
  function getConfidenceThreshold() { return cfg('confidenceThreshold', 0.7); }
  function getHotListDecayDays() { return cfg('hotListDecayDays', 14); }
  function getHotListLimit() { return cfg('hotListLimit', 3); }
  function getAlertsChannel() { return cfg('alertsChannel', '1483698572326076498'); }
  function getClassificationTimeoutMs() { return cfg('classificationTimeoutMs', 15000); }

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
    const dir = dirname(filePath);
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  // -------------------------------------------------------------------
  // SQLite initialization with graceful JSONL fallback
  // -------------------------------------------------------------------

  function initDb() {
    if (dbInitAttempted) return usingSqlite;

    try {
      const { DatabaseSync } = require_('node:sqlite');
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
          pattern_hash TEXT,
          frequency INTEGER DEFAULT 1,
          last_seen TEXT NOT NULL,
          active INTEGER DEFAULT 1
        );

        CREATE INDEX IF NOT EXISTS idx_corrections_date ON corrections(date);
        CREATE INDEX IF NOT EXISTS idx_corrections_category ON corrections(category);
        CREATE INDEX IF NOT EXISTS idx_hot_list_active ON hot_list(active);
        CREATE INDEX IF NOT EXISTS idx_hot_list_pattern ON hot_list(pattern_hash);
      `);

      // Add pattern_hash column if upgrading from v1
      try {
        db.exec(`ALTER TABLE hot_list ADD COLUMN pattern_hash TEXT`);
      } catch (_) { /* column already exists */ }

      usingSqlite = true;
      dbInitAttempted = true;
      api.logger?.info?.('[reflection-guard] SQLite initialized at', dbPath);

      // Start hourly decay timer
      startDecayTimer();
    } catch (err) {
      dbInitAttempted = true;
      usingSqlite = false;
      api.logger?.warn?.('[reflection-guard] SQLite unavailable, falling back to JSONL:', err.message);
    }

    return usingSqlite;
  }

  // -------------------------------------------------------------------
  // Decay timer (hourly, not on every read) — Issue #10
  // -------------------------------------------------------------------

  function startDecayTimer() {
    if (decayInterval) return;
    decayInterval = setInterval(() => {
      runDecay();
    }, 60 * 60 * 1000); // hourly
    // Also run once immediately
    runDecay();
  }

  function runDecay() {
    if (!usingSqlite || !db) return;
    try {
      const decayDays = getHotListDecayDays();
      const cutoff = new Date(Date.now() - decayDays * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      db.prepare(`UPDATE hot_list SET active = 0 WHERE active = 1 AND last_seen < ?`).run(cutoff);
    } catch (e) {
      api.logger?.warn?.('[reflection-guard] Decay sweep failed:', e.message);
    }
  }

  // -------------------------------------------------------------------
  // Stale session sweep (hourly) — Issue #11
  // -------------------------------------------------------------------

  function startSweepTimer() {
    if (sweepInterval) return;
    const ONE_HOUR = 60 * 60 * 1000;
    sweepInterval = setInterval(() => {
      const cutoff = Date.now() - ONE_HOUR;
      for (const [key, ts] of sessionLastSeen) {
        if (ts < cutoff) {
          priorAssistantMsg.delete(key);
          pendingInjection.delete(key);
          classifying.delete(key);
          pendingQueue.delete(key);
          sessionLastSeen.delete(key);
        }
      }
    }, ONE_HOUR);
  }

  startSweepTimer();

  // -------------------------------------------------------------------
  // Storage: SQLite or JSONL fallback
  // -------------------------------------------------------------------

  function storeCorrection({ date, sessionKey, category, confidence, reasoning, correctionText, assistantContext }) {
    if (initDb() && usingSqlite && db) {
      const stmt = db.prepare(`
        INSERT INTO corrections (date, session_key, category, confidence, reasoning, correction_text, assistant_context)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const result = stmt.run(date, sessionKey || null, category, confidence, reasoning || null, correctionText || null, assistantContext || null);
      return Number(result.lastInsertRowid);
    }

    // JSONL fallback — consistent truncation with SQLite (no truncation)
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
      assistantContext, // Issue #15: no truncation, consistent with SQLite
    });
    try {
      appendFileSync(queuePath, entry + '\n', 'utf8');
    } catch (e) {
      api.logger?.warn?.('[reflection-guard] Failed to write JSONL fallback:', e.message);
    }
    return null;
  }

  function updateTriageResult(correctionId, triageResult, mechanicalFix) {
    if (!usingSqlite || !db || correctionId == null) return;
    try {
      const stmt = db.prepare(`UPDATE corrections SET triage_result = ?, mechanical_fix_proposed = ? WHERE id = ?`);
      stmt.run(triageResult, mechanicalFix ? JSON.stringify(mechanicalFix) : null, correctionId);
    } catch (e) {
      api.logger?.warn?.('[reflection-guard] Failed to update triage result:', e.message);
    }
  }

  // Issue #4: dedup on category + summary via pattern_hash
  function computePatternHash(category, summary) {
    // Simple deterministic hash — good enough for dedup
    const input = `${category}::${summary}`;
    let hash = 0;
    for (let i = 0; i < input.length; i++) {
      hash = ((hash << 5) - hash + input.charCodeAt(i)) | 0;
    }
    return 'ph_' + Math.abs(hash).toString(36);
  }

  function upsertHotList(correctionId, category, summary) {
    if (!usingSqlite || !db) return;
    try {
      const now = new Date().toISOString().split('T')[0];
      const hash = computePatternHash(category, summary);

      // Issue #4: match on pattern_hash (category + summary), not just category
      const existing = db.prepare(
        `SELECT id, frequency FROM hot_list WHERE pattern_hash = ? AND active = 1`
      ).get(hash);

      if (existing) {
        db.prepare(`UPDATE hot_list SET frequency = ?, last_seen = ?, correction_id = ? WHERE id = ?`)
          .run(existing.frequency + 1, now, correctionId, existing.id);
      } else {
        db.prepare(`INSERT INTO hot_list (correction_id, category, summary, pattern_hash, last_seen) VALUES (?, ?, ?, ?, ?)`)
          .run(correctionId, category, summary, hash, now);
      }
    } catch (e) {
      api.logger?.warn?.('[reflection-guard] Failed to upsert hot_list:', e.message);
    }
  }

  function getActiveHotList() {
    if (!usingSqlite || !db) return [];
    try {
      const limit = getHotListLimit();
      // Decay now runs on timer, not here (Issue #10)
      return db.prepare(
        `SELECT category, summary, frequency FROM hot_list WHERE active = 1 ORDER BY frequency DESC, last_seen DESC LIMIT ?`
      ).all(limit);
    } catch (e) {
      api.logger?.warn?.('[reflection-guard] Failed to query hot_list:', e.message);
      return [];
    }
  }

  // -------------------------------------------------------------------
  // JSON parsing — Issue #6: non-greedy regex
  // -------------------------------------------------------------------

  function parseJsonResult(text) {
    if (!text) return null;
    const cleaned = text.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    const match = cleaned.match(/\{[\s\S]*?\}/); // non-greedy
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch (_) {
      return null;
    }
  }

  // -------------------------------------------------------------------
  // Issue #7: Result validation
  // -------------------------------------------------------------------

  function validateClassification(result) {
    if (!result || typeof result !== 'object') return null;

    // The v3 classifier prompt outputs: classification, confidence, reasoning
    // The fallback prompt outputs: label, confidence, category, reasoning
    const label = result.classification || result.label;
    if (!label || !['CORRECTION', 'NOT_CORRECTION', 'OK'].includes(label)) return null;

    const confidence = Number(result.confidence);
    if (isNaN(confidence) || confidence < 0 || confidence > 1) return null;

    // Normalize to internal format
    return {
      isCorrection: label === 'CORRECTION',
      confidence,
      category: result.category || 'OTHER',
      reasoning: typeof result.reasoning === 'string' ? result.reasoning : 'Pattern detected',
      userCorrection: result.user_correction || null,
    };
  }

  function validateTriageResult(result) {
    if (!result || typeof result !== 'object') return null;
    if (typeof result.preventable !== 'boolean') return null;
    return {
      preventable: result.preventable,
      hook_type: result.hook_type || null,
      description: typeof result.description === 'string' ? result.description : '',
    };
  }

  // -------------------------------------------------------------------
  // Triage: can this correction be mechanically prevented?
  // -------------------------------------------------------------------

  async function triageCorrection(correctionId, category, reasoning, correctionText) {
    if (!api.runtime?.subagent?.run) return;

    let triagePrompt = FALLBACK_TRIAGE_PROMPT;
    try {
      const promptPath = getTriagePromptPath();
      if (existsSync(promptPath)) {
        triagePrompt = readFileSync(promptPath, 'utf8');
      }
    } catch (_) {}

    let existingPlugins = '';
    try {
      const extDir = (process.env.HOME || '') + '/.openclaw/extensions';
      if (existsSync(extDir)) {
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
        model: getModel(),
      });

      const runResult = await api.runtime.subagent.waitForRun({ runId, timeoutMs: getClassificationTimeoutMs() });
      const raw = parseJsonResult(runResult?.text ?? runResult?.output ?? '');
      const result = validateTriageResult(raw);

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
  // Mechanical fix proposals — Issue #5: UUID instead of TOCTOU readdir
  // Issue #13: documented as propose-only, no auto-builder
  // -------------------------------------------------------------------

  async function proposeMechanicalFix(correctionId, category, reasoning, correctionText, triageResult) {
    const fixId = randomUUID().slice(0, 8); // Short UUID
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
      'Awaiting manual approval. React in #alerts or apply via Dr. Claudius.',
      '**Note:** Auto-builder not yet wired. Approved fixes must be applied manually or via ACP session.',
    ].join('\n');

    ensureDir(planPath);
    writeFileSync(planPath, planContent, 'utf8');
    api.logger?.info?.(`[reflection-guard] Fix plan written: ${planPath}`);

    const alertMessage = [
      `**[Reflection Guard] Mechanical Fix Proposed — fix-${fixId}**`,
      '',
      `**Category:** ${category}`,
      `**Correction:** ${reasoning}`,
      `**Proposed hook:** \`${triageResult.hook_type}\` — ${triageResult.description}`,
      '',
      `Plan: \`${planPath}\``,
      '',
      'Apply manually or via Dr. Claudius ACP session.',
    ].join('\n');

    try {
      if (api.runtime?.messaging?.send) {
        await api.runtime.messaging.send({
          channel: getAlertsChannel(),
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
  // Classification — async, with queue for in-flight dedup (Issue #2)
  // -------------------------------------------------------------------

  async function classifyAsync(sessionKey, assistantText, userText) {
    // Issue #2: if already classifying, queue instead of dropping
    if (classifying.has(sessionKey)) {
      if (!pendingQueue.has(sessionKey)) pendingQueue.set(sessionKey, []);
      pendingQueue.get(sessionKey).push({ assistantText, userText });
      // Also write to JSONL as durable fallback
      writeToQueue(assistantText, userText, sessionKey);
      return;
    }

    const classifyPromise = doClassify(sessionKey, assistantText, userText);
    classifying.set(sessionKey, classifyPromise);

    try {
      await classifyPromise;
    } finally {
      classifying.delete(sessionKey);

      // Process queued items (one at a time)
      if (pendingQueue.has(sessionKey)) {
        const queued = pendingQueue.get(sessionKey);
        pendingQueue.delete(sessionKey);
        if (queued.length > 0) {
          const next = queued[queued.length - 1]; // classify most recent
          classifyAsync(sessionKey, next.assistantText, next.userText).catch(err => {
            api.logger?.error?.('[reflection-guard] Queued classification failed:', err.message);
          });
        }
      }
    }
  }

  async function doClassify(sessionKey, assistantText, userText) {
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

      // Match v3 classifier prompt input format
      const classificationRequest = [
        'Classify the following exchange.',
        '',
        `ASSISTANT: ${assistantText.slice(0, 3000)}`,
        '',
        `USER: ${userText.slice(0, 1000)}`,
        '',
        'Respond ONLY with a JSON object. No markdown, no explanation.',
      ].join('\n');

      let raw = null;

      if (api.runtime?.subagent?.run) {
        const classifyKey = `agent:reflection-guard:classify:${Date.now()}`;
        try {
          const { runId } = await api.runtime.subagent.run({
            sessionKey: classifyKey,
            message: classificationRequest,
            systemPrompt,
            deliver: false,
            model: getModel(),
          });

          const runResult = await api.runtime.subagent.waitForRun({
            runId,
            timeoutMs: getClassificationTimeoutMs(),
          });
          raw = parseJsonResult(runResult?.text ?? runResult?.output ?? '');

          try {
            await api.runtime.subagent.deleteSession({ sessionKey: classifyKey });
          } catch (_) {}
        } catch (err) {
          api.logger?.warn?.('[reflection-guard] Subagent classify failed, queuing:', err.message);
        }
      }

      // Issue #7: validate result
      const result = validateClassification(raw);
      if (!result) {
        writeToQueue(assistantText, userText, sessionKey);
        return;
      }

      const threshold = getConfidenceThreshold();
      if (result.isCorrection && result.confidence >= threshold) {
        const date = new Date().toISOString().split('T')[0];
        const category = result.category || 'OTHER';
        const reasoning = result.reasoning;
        const correctionText = result.userCorrection || userText.slice(0, 200);

        const correctionId = storeCorrection({
          date,
          sessionKey,
          category,
          confidence: result.confidence,
          reasoning,
          correctionText,
          assistantContext: assistantText, // Issue #15: no truncation
        });

        const summary = `${category}: ${reasoning}`;
        pendingInjection.set(sessionKey, summary);
        api.logger?.info?.('[reflection-guard] Correction logged:', summary);

        triageCorrection(correctionId, category, reasoning, correctionText).catch(err => {
          api.logger?.warn?.('[reflection-guard] Triage async error:', err.message);
        });
      }
    } catch (err) {
      api.logger?.error?.('[reflection-guard] Classification error:', err.message);
    }
  }

  function writeToQueue(assistantText, userText, sessionKey) {
    const queuePath = getQueuePath();
    ensureDir(queuePath);
    const entry = JSON.stringify({
      ts: new Date().toISOString(),
      sessionKey,
      assistantText: assistantText.slice(0, 3000),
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
  api.on('before_agent_start', async (event, ctx) => {
    if (shouldSkip(ctx.sessionKey)) return;
    sessionLastSeen.set(ctx.sessionKey, Date.now());

    // Issue #3: if classification in-flight, wait briefly so injection lands this turn
    if (classifying.has(ctx.sessionKey)) {
      try {
        await Promise.race([
          classifying.get(ctx.sessionKey),
          new Promise(resolve => setTimeout(resolve, 2000)), // 2s max wait
        ]);
      } catch (_) {}
    }

    const parts = [];

    // Hot list injection
    const hotItems = getActiveHotList();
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
    sessionLastSeen.set(ctx.sessionKey, Date.now());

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
    pendingQueue.delete(ctx.sessionKey);
    subagentSessions.delete(ctx.sessionKey);
    sessionLastSeen.delete(ctx.sessionKey);
  });
}

// -------------------------------------------------------------------
// Fallback classifier prompt (used when file-based prompt is missing)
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

Respond ONLY with a JSON object:
{"classification":"CORRECTION"|"NOT_CORRECTION","confidence":0.0-1.0,"reasoning":"One sentence explanation"}`;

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
