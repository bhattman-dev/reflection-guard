#!/usr/bin/env node
/**
 * Eval runner for the reflection-guard classifier prompt.
 *
 * Reads eval-dataset.jsonl, sends each example through the classifier prompt
 * via the Google Gemini API, compares predicted vs ground truth labels.
 *
 * Usage:
 *   GOOGLE_API_KEY=... node test-classifier.mjs
 *   GOOGLE_API_KEY=... node test-classifier.mjs --model gemini-2.5-flash
 *   GOOGLE_API_KEY=... node test-classifier.mjs --dry-run   # print prompts only
 *
 * Outputs: accuracy, precision, recall, F1, confusion matrix.
 * Writes results to eval-results.json in the same directory.
 */

import { readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATASET_PATH = join(__dirname, 'eval-dataset.jsonl');
const RESULTS_PATH = join(__dirname, 'eval-results.json');

// Classifier prompt paths (prefer v3 optimized)
const PROMPT_V3 = join(__dirname, 'autoresearch-classifier', 'classifier-optimized.md');
const PROMPT_V1 = join(__dirname, 'classifier-prompt-v1.md');

function loadClassifierPrompt() {
  for (const p of [PROMPT_V3, PROMPT_V1]) {
    try {
      return readFileSync(p, 'utf8');
    } catch (_) {}
  }
  throw new Error('No classifier prompt found');
}

function loadDataset() {
  const raw = readFileSync(DATASET_PATH, 'utf8').trim().split('\n');
  return raw.map(line => JSON.parse(line));
}

function buildUserMessage(example) {
  return [
    'Classify the following exchange.',
    '',
    `ASSISTANT: ${example.assistant_msg}`,
    '',
    `USER: ${example.user_msg}`,
    '',
    'Respond ONLY with a JSON object. No markdown, no explanation.',
  ].join('\n');
}

function parseJsonResponse(text) {
  if (!text) return null;
  const cleaned = text.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
  const match = cleaned.match(/\{[\s\S]*?\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch (_) {
    return null;
  }
}

async function callGemini(systemPrompt, userMessage, model, apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  const body = {
    system_instruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: 'user', parts: [{ text: userMessage }] }],
    generationConfig: {
      temperature: 0.0,
      maxOutputTokens: 256,
    },
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
}

function normalizeLabel(result, groundTruth) {
  if (!result) return 'UNKNOWN';
  // v3 prompt returns "classification", fallback returns "label"
  const raw = result.classification || result.label || '';
  if (raw === 'CORRECTION') return 'CORRECTION';
  if (raw === 'NOT_CORRECTION' || raw === 'OK') return 'NOT_CORRECTION';
  return 'UNKNOWN';
}

function normalizeGroundTruth(label) {
  if (label === 'CORRECTION') return 'CORRECTION';
  if (label === 'NOT_CORRECTION' || label === 'OK') return 'NOT_CORRECTION';
  return 'UNKNOWN';
}

function computeMetrics(predictions) {
  let tp = 0, fp = 0, fn = 0, tn = 0;

  for (const p of predictions) {
    const pred = p.predicted;
    const actual = p.actual;
    if (pred === 'CORRECTION' && actual === 'CORRECTION') tp++;
    else if (pred === 'CORRECTION' && actual !== 'CORRECTION') fp++;
    else if (pred !== 'CORRECTION' && actual === 'CORRECTION') fn++;
    else tn++;
  }

  const accuracy = (tp + tn) / predictions.length;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  return {
    accuracy: Math.round(accuracy * 1000) / 1000,
    precision: Math.round(precision * 1000) / 1000,
    recall: Math.round(recall * 1000) / 1000,
    f1: Math.round(f1 * 1000) / 1000,
    confusion: { tp, fp, fn, tn },
    total: predictions.length,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : 'gemini-2.5-flash';
  const dryRun = args.includes('--dry-run');
  const apiKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;

  if (!apiKey && !dryRun) {
    console.error('Set GOOGLE_API_KEY or GEMINI_API_KEY environment variable');
    process.exit(1);
  }

  console.log(`Model: ${model}`);
  console.log(`Dry run: ${dryRun}`);
  console.log('');

  const systemPrompt = loadClassifierPrompt();
  const dataset = loadDataset();
  console.log(`Loaded ${dataset.length} examples from eval dataset`);
  console.log('');

  if (dryRun) {
    const example = dataset[0];
    console.log('--- Sample prompt ---');
    console.log('SYSTEM:', systemPrompt.slice(0, 200) + '...');
    console.log('USER:', buildUserMessage(example));
    console.log('GROUND TRUTH:', example.label);
    return;
  }

  const predictions = [];
  const errors = [];

  for (let i = 0; i < dataset.length; i++) {
    const example = dataset[i];
    const userMsg = buildUserMessage(example);
    const actual = normalizeGroundTruth(example.label);

    process.stdout.write(`[${i + 1}/${dataset.length}] ${example.id}... `);

    try {
      const responseText = await callGemini(systemPrompt, userMsg, model, apiKey);
      const parsed = parseJsonResponse(responseText);
      const predicted = normalizeLabel(parsed);

      const correct = predicted === actual;
      console.log(`${correct ? '✓' : '✗'} predicted=${predicted} actual=${actual} conf=${parsed?.confidence ?? '?'}`);

      predictions.push({
        id: example.id,
        actual,
        predicted,
        confidence: parsed?.confidence ?? null,
        reasoning: parsed?.reasoning ?? null,
        correct,
        raw: responseText.slice(0, 300),
      });

      // Rate limiting: 100ms between calls
      await new Promise(r => setTimeout(r, 100));
    } catch (err) {
      console.log(`ERROR: ${err.message.slice(0, 100)}`);
      errors.push({ id: example.id, error: err.message });
      predictions.push({
        id: example.id,
        actual,
        predicted: 'UNKNOWN',
        confidence: null,
        reasoning: null,
        correct: false,
        error: err.message,
      });
      // Back off on errors
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  console.log('');
  console.log('--- Results ---');

  const metrics = computeMetrics(predictions);
  console.log(`Accuracy:  ${metrics.accuracy}`);
  console.log(`Precision: ${metrics.precision}`);
  console.log(`Recall:    ${metrics.recall}`);
  console.log(`F1:        ${metrics.f1}`);
  console.log(`Confusion: TP=${metrics.confusion.tp} FP=${metrics.confusion.fp} FN=${metrics.confusion.fn} TN=${metrics.confusion.tn}`);

  if (errors.length > 0) {
    console.log(`\nErrors: ${errors.length}`);
    errors.forEach(e => console.log(`  ${e.id}: ${e.error.slice(0, 80)}`));
  }

  // Misclassifications
  const wrong = predictions.filter(p => !p.correct && p.predicted !== 'UNKNOWN');
  if (wrong.length > 0) {
    console.log(`\nMisclassifications (${wrong.length}):`);
    wrong.forEach(p => {
      console.log(`  ${p.id}: predicted=${p.predicted} actual=${p.actual} conf=${p.confidence} — ${p.reasoning?.slice(0, 60) || ''}`);
    });
  }

  const results = {
    model,
    timestamp: new Date().toISOString(),
    metrics,
    errors: errors.length,
    predictions,
  };

  writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2), 'utf8');
  console.log(`\nResults written to ${RESULTS_PATH}`);
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
