import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from './config.js';

/**
 * Reads logs/run.log and measures what actually happens with Gemini, so pacing
 * decisions are based on data instead of guesses:
 *   - success rate and the most common errors
 *   - does retrying the same car help? (success rate per attempt number)
 *   - does a longer gap between requests help? (success rate per gap)
 *   - successes per hour and per day (is there a limit pattern?)
 */
export function printStats() {
  const logFile = path.join(PATHS.logs, 'run.log');
  if (!fs.existsSync(logFile)) throw new Error('logs/run.log not found.');

  const attempts = parseAttempts(fs.readFileSync(logFile, 'utf8'));
  if (attempts.length === 0) return console.log('No Gemini requests in the log yet.');

  const ok = attempts.filter((a) => a.outcome === 'success').length;
  console.log(`Gemini requests: ${attempts.length}   successful: ${ok} (${percent(ok, attempts.length)})`);
  console.log(`First: ${attempts[0].time.toISOString()}   last: ${attempts.at(-1).time.toISOString()}`);

  printTable('Outcomes', countBy(attempts, (a) => a.outcome === 'success' ? 'success' : a.error));
  printRates('Success rate by attempt number (does retrying help?)', attempts, (a) => `attempt ${a.attemptNumber}`);
  printRates('Success rate by gap since previous request (does waiting longer help?)', attempts.filter((a) => a.gapSec !== null), (a) => gapBucket(a.gapSec));
  printRates('Success rate per hour (UTC)', attempts, (a) => a.time.toISOString().slice(0, 13) + 'h');
  printRates('Success rate per day', attempts, (a) => a.time.toISOString().slice(0, 10));
}

function parseAttempts(text) {
  const attempts = [];
  const failuresSoFar = new Map(); // car id -> failed attempts seen in the log
  let current = null;
  let previousStart = null;

  for (const line of text.split('\n')) {
    const time = new Date(line.slice(0, 24));
    if (Number.isNaN(time.getTime())) continue;

    const start = line.match(/\[\d+\/\d+\] #(\d+) /);
    if (start) {
      const carId = start[1];
      current = {
        carId, time, outcome: null, error: null,
        attemptNumber: (failuresSoFar.get(carId) ?? 0) + 1,
        // Gaps over 30 min are restarts/pauses, not pacing; leave them out.
        gapSec: previousStart && time - previousStart < 30 * 60_000 ? Math.round((time - previousStart) / 1000) : null,
      };
      previousStart = time;
      attempts.push(current);
      continue;
    }
    if (!current || current.outcome) continue;

    if (/\[INFO\]\s+saved images\//.test(line)) {
      current.outcome = 'success';
      failuresSoFar.delete(current.carId);
    } else if (line.includes('Gemini usage limit reached')) {
      current.outcome = 'limit';
      current.error = 'daily limit message';
    } else if (line.includes('the browser closed while working')) {
      current.outcome = 'browser';
      current.error = 'browser closed';
    } else {
      const failed = line.match(/failed \(attempt \d+\/\d+\): (.*?)(?: \(screenshot: .*\))?$/);
      if (failed) {
        current.outcome = 'failed';
        current.error = failed[1].replace(/^Gemini answered without an image: /, '').slice(0, 90);
        failuresSoFar.set(current.carId, (failuresSoFar.get(current.carId) ?? 0) + 1);
      }
    }
  }
  return attempts.filter((a) => a.outcome);
}

function gapBucket(seconds) {
  if (seconds < 60) return '< 1 min';
  if (seconds < 120) return '1-2 min';
  if (seconds < 180) return '2-3 min';
  if (seconds < 300) return '3-5 min';
  return '5-30 min';
}

function countBy(items, keyOf) {
  const counts = new Map();
  for (const item of items) counts.set(keyOf(item), (counts.get(keyOf(item)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}

function printTable(title, rows) {
  console.log(`\n${title}`);
  for (const [key, count] of rows) console.log(`  ${String(count).padStart(5)}  ${key}`);
}

function printRates(title, items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key) ?? { total: 0, ok: 0 };
    group.total++;
    if (item.outcome === 'success') group.ok++;
    groups.set(key, group);
  }
  console.log(`\n${title}`);
  for (const [key, { total, ok }] of [...groups].sort()) {
    console.log(`  ${key.padEnd(16)} ${String(ok).padStart(4)} / ${String(total).padEnd(4)} ${percent(ok, total).padStart(5)}`);
  }
}

function percent(part, total) {
  return total ? `${Math.round((part / total) * 100)}%` : '-';
}
