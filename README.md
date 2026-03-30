# reflection-guard

An OpenClaw plugin that detects user corrections, triages them into mechanical fixes or behavioral lessons, and progressively hardens the agent's behavior.

## How it works

When a user corrects the assistant, the plugin:

1. **Classifies** the exchange (CORRECTION vs NOT_CORRECTION) using an async LLM call
2. **Stores** the correction in SQLite (with JSONL fallback) - category, confidence, reasoning, context
3. **Triages** - asks "can this be mechanically prevented by a plugin hook?"
4. If **yes**: writes a fix plan, posts a proposal to a Discord alerts channel for manual approval
5. If **no**: adds the pattern to a hot list, injects the top N most frequent corrections as reminders at session start

The end state: every correction either becomes a wall (plugin gate) or a prioritized reminder. The system hardens itself over time.

## Architecture

```
User corrects assistant
  -> Classify (Flash, async)
  -> Store to SQLite
  -> Triage: mechanically preventable?
    -> YES: write plan -> post to #alerts -> manual approval
    -> NO: upsert hot list -> inject [REFLECTION] at session start
```

### Correction categories
- `PROCESS_VIOLATION` - skipped a required step or gate
- `FACTUAL_ERROR` - stated something incorrect
- `STYLE_VIOLATION` - formatting, tone, or writing rule broken
- `ASSUMPTION_WRONG` - acted on a wrong assumption
- `RULE_REPEATED` - violated a rule that was already established
- `SCOPE_DRIFT` - did more or different work than asked

### Hot list injection
Top corrections by frequency are injected at the start of each turn:
```
[REFLECTION - Active patterns to avoid]
1. STYLE_VIOLATION (5x): No em dashes in any output
2. PROCESS_VIOLATION (3x): Always emit [DISCUSS COMPLETE] before spawning
3. FACTUAL_ERROR (2x): Verify infrastructure claims before asserting
```
Entries decay after a configurable period (default 14 days).

## Install

Copy `index.js` and `openclaw.plugin.json` to `~/.openclaw/extensions/reflection-guard/`:

```bash
mkdir -p ~/.openclaw/extensions/reflection-guard
cp index.js openclaw.plugin.json ~/.openclaw/extensions/reflection-guard/
```

Restart the gateway. The plugin auto-loads.

### Optional files
- Custom classifier prompt at `data/reflection-plugin/autoresearch-classifier/classifier-optimized.md`
- Custom triage prompt at `data/reflection-guard-v2/triage-prompt.md`

If these files aren't present, the plugin uses built-in fallback prompts.

## Configuration

All values are configurable via `openclaw.plugin.json` configSchema:

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `model` | string | `google/gemini-2.5-flash` | Model for classification and triage |
| `confidenceThreshold` | number | `0.7` | Minimum confidence to store a correction |
| `hotListDecayDays` | number | `14` | Days before inactive hot list entries expire |
| `hotListLimit` | number | `3` | Max hot list items injected per turn |
| `alertsChannel` | string | `1483698572326076498` | Discord channel for fix proposals |
| `classificationTimeoutMs` | number | `15000` | Timeout for subagent LLM calls |

### Session filtering
Automatically skips: ACP sessions, sub-agents, voice sessions, and smart glasses sessions. Only watches main interactive sessions.

## Storage

SQLite database at `data/reflection-guard.db` in your workspace. Two tables:

- **corrections** - every detected correction with category, confidence, triage result
- **hot_list** - active behavioral patterns with frequency tracking, pattern hash dedup, and configurable decay

Falls back to JSONL append at `data/reflection-plugin/classification-queue.jsonl` if SQLite isn't available.

## Eval runner

`test-classifier.mjs` runs the classifier prompt against the eval dataset and reports accuracy metrics.

```bash
GOOGLE_API_KEY=... node test-classifier.mjs
GOOGLE_API_KEY=... node test-classifier.mjs --model gemini-2.5-flash
node test-classifier.mjs --dry-run  # print sample prompt only
```

Outputs accuracy, precision, recall, F1, and confusion matrix. Writes detailed results to `eval-results.json`.

## v2 Changes

v2 is a full rebuild addressing 15 issues from code review.

### Critical fixes
1. **ESM/CJS mismatch** - Replaced `require()` with `createRequire(import.meta.url)` for consistent ESM module loading. No more crashes in strict ESM.
2. **Silent correction loss** - When a second message arrives during in-flight classification, it's now queued (in-memory + JSONL fallback) instead of silently dropped.
3. **Pending injection timing gap** - `before_agent_start` now waits up to 2s for in-flight classification to complete, so the injection lands on the correct turn.

### Design fixes
4. **Hot list dedup** - Now matches on `pattern_hash` (derived from category + summary) instead of category alone. Two different STYLE_VIOLATIONs no longer merge.
5. **Fix plan numbering** - Uses `crypto.randomUUID()` instead of TOCTOU-prone `readdirSync` counter.
6. **Greedy JSON regex** - Changed from `\{[\s\S]*\}` (greedy) to `\{[\s\S]*?\}` (non-greedy). No longer breaks on trailing braces.
7. **Result validation** - Classification and triage results are now validated: label must be known enum, confidence must be number in [0,1]. Invalid results fall through to JSONL queue.
8. **configSchema** - All 6 previously-hardcoded values (model, confidence threshold, decay days, hot list limit, alerts channel, timeout) are now wired through configSchema.
9. **db='failed' sentinel** - Replaced fragile string sentinel with `dbInitAttempted` boolean flag.

### Robustness fixes
10. **Sync SQLite decay** - Hot list decay now runs on an hourly timer, not on every `getActiveHotList()` call. No more blocking the event loop on every `before_agent_start`.
11. **Unbounded memory on crash** - Added hourly sweep that evicts session state entries older than 1 hour. Maps no longer leak if `session_end` never fires.
12. **ensureDir** - Uses `path.dirname()` instead of brittle string splitting on `/`.

### Completeness fixes
13. **Mechanical fix builder** - Documented as manual/Dr. Claudius flow. Fix plans are written and posted to #alerts; application is manual or via ACP session. No phantom auto-builder.
14. **Eval runner** - New `test-classifier.mjs` script. Reads eval dataset, calls Gemini API, outputs accuracy/precision/recall/F1/confusion matrix.
15. **JSONL vs SQLite consistency** - JSONL fallback no longer truncates `assistantContext` to 2000 chars. Both storage paths now store the full context.

## Eval dataset

`eval-dataset.jsonl` contains 60 labeled examples for benchmarking the classifier:
- Corrections across process violations, factual errors, style violations, and more
- Non-corrections: acknowledgments, new tasks, preferences, redirects, edge cases

All examples are synthetic. No real conversation data.

## Requirements

- OpenClaw with plugin support
- Node.js 22+ (uses `node:sqlite` for `DatabaseSync`)
- A configured LLM provider for classification (defaults to Gemini Flash)

## License

MIT
