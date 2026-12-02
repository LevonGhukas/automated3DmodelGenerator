import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PATHS } from './config.js';
import { loadCars, loadNames, fallbackName, yearRange, filterCars } from './cars.js';
import { log } from './log.js';

/**
 * Turns database rows into clean, recognisable car names with DeepSeek, through
 * the DeepSeek Harness CLI (`dsh`) and your signed-in DeepSeek account, the same
 * way agentic-web does. Results are saved after every batch, so it is resumable.
 */
export async function generateNames(config, { redo = false, make, ids } = {}) {
  if (!config.deepseek.enabled) {
    log.info('DeepSeek is disabled in config.json; the run step will use names built from the database fields.');
    return;
  }
  const names = redo ? {} : loadNames();
  const todo = filterCars(loadCars(), { make, ids }).filter((car) => !names[car.id]);
  log.info(`${todo.length} cars need a name.`);

  // dsh is an agent that works inside a folder. Give it an empty folder so it has
  // nothing to read or change.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'car-names-'));
  const { batchSize } = config.deepseek;

  for (let start = 0; start < todo.length; start += batchSize) {
    const batch = todo.slice(start, start + batchSize);
    log.info(`DeepSeek batch ${start / batchSize + 1}/${Math.ceil(todo.length / batchSize)} (${batch.length} cars)`);
    try {
      const answer = await askDeepSeek(config.deepseek, buildTask(batch), workDir);
      const parsed = parseAnswer(answer);
      let accepted = 0;
      for (const car of batch) {
        const name = parsed.get(car.id);
        if (typeof name === 'string' && name.trim()) { names[car.id] = name.trim(); accepted++; }
      }
      if (accepted < batch.length) log.warn(`DeepSeek returned ${accepted}/${batch.length} names; the rest will be retried next time.`);
      saveNames(names);
    } catch (error) {
      log.error(`DeepSeek batch failed: ${error.message}. Rerun \`npm run names\` to retry the missing ones.`);
      // Account problems (no balance, not signed in) fail every batch the same way,
      // so stop instead of sending the remaining batches just to fail again.
      if (/ACCOUNT_QUOTA|Insufficient Balance|unauthori[sz]ed|not signed in|login required/i.test(error.message)) {
        log.error('DeepSeek account problem: stopping. Fix the account, or set "deepseek.enabled": false in config.json to use names from the database.');
        break;
      }
    }
  }
  log.info(`Done. ${Object.keys(names).length} names in data/names.json`);
}

function buildTask(batch) {
  const rows = batch.map((car) => ({
    id: car.id, make: car.make, model: car.model, generation: car.generation, years: yearRange(car),
  }));
  return [
    'You convert car catalogue rows into short, precise English car names that will be used in an image-generation prompt.',
    'For each row, return the most recognisable full name: the official brand name, the model, the generation or chassis code when known, and the production years.',
    'If the generation text says restyling/facelift, keep that information (write "facelift").',
    'Do not invent trims, engines or body styles that are not implied by the row.',
    'Example: {"make":"Mercedes","model":"C-class","generation":"C-class (W205)","years":"2014-2021"} -> "Mercedes-Benz C-Class W205 (2014-2021)".',
    'Do not use any tools, do not read or write files, do not use the network.',
    'Reply with ONLY a JSON array of objects {"id": number, "name": string}, one per input row, and nothing else.',
    '',
    'Rows:',
    JSON.stringify(rows),
  ].join('\n');
}

function askDeepSeek(deepseek, task, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(deepseek.dshPath, ['--profile', deepseek.profile, '--json', task], {
      cwd, env: { ...process.env, CI: '1', NO_COLOR: '1' },
    });
    const timer = setTimeout(() => { child.kill(); reject(new Error('DeepSeek timed out')); }, deepseek.timeoutSec * 1000);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`Cannot start DeepSeek Harness at "${deepseek.dshPath}": ${error.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`dsh exited with ${code}: ${stderr.trim().slice(0, 500)}`));
      // dsh --json prints one JSON event per line; the answer is in the "final" event.
      let finalText = '';
      for (const line of stdout.split('\n')) {
        try {
          const event = JSON.parse(line);
          if (event.type === 'final' && event.text) finalText = event.text;
        } catch { /* not a JSON line (progress output); ignore */ }
      }
      if (!finalText) return reject(new Error('dsh returned no final answer'));
      resolve(finalText);
    });
  });
}

function parseAnswer(text) {
  // The model sometimes wraps JSON in ``` fences; take the outermost [...] block.
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) throw new Error(`Answer is not a JSON array: ${text.slice(0, 200)}`);
  const items = JSON.parse(text.slice(start, end + 1));
  return new Map(items.map((item) => [Number(item.id), item.name]));
}

function saveNames(names) {
  const sorted = Object.fromEntries(Object.entries(names).sort(([a], [b]) => Number(a) - Number(b)));
  fs.writeFileSync(PATHS.names, JSON.stringify(sorted, null, 2) + '\n');
}

export function nameFor(car, names) {
  return names[car.id] ?? fallbackName(car);
}

/** The final text sent to Gemini: optional style instruction + your template. */
export function buildPrompt(config, carName) {
  const prompt = config.promptTemplate.replaceAll('[CAR NAME]', carName);
  return config.referenceImage.enabled ? `${config.referenceImage.instruction}\n\n${prompt}` : prompt;
}
