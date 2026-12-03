#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { loadConfig, resolveFromRoot, providerConfig } from './config.js';
import { loadCars, loadNames, filterCars } from './cars.js';
import { nameFor, generateNames, buildPrompt } from './names.js';
import { exportCars } from './export.js';
import { State } from './state.js';
import { log } from './log.js';

const HELP = `Usage: npm run <command> [-- options]

Commands:
  login     Open the automation browser so you can sign in to Google once
  export    Export cars from the server database to data/cars.csv (read-only, via SSH)
  names     Create clean car names with DeepSeek into data/names.json
  start     Generate images in Gemini (web, Playwright) and upload them to MinIO (resumable)
  apps      Generate images with the ChatGPT + Gemini desktop apps (macOS, Windows) at the
            same time (ChatGPT from the top of the list, Gemini from the bottom), then upload
  inspect   List the buttons and texts the script sees in a desktop app: inspect -- chatgpt
            (with no app name: list all open windows and their process names; Windows)
  upload    Upload images that are generated but not uploaded yet
  status    Show progress, and with --show N the next N prompts
  stats     Measure Gemini success rates from logs/run.log (retries, gaps, per hour/day)

Options:
  --limit N        Only process N cars (e.g. a test run)
  --make NAME      Only this make, e.g. --make Mercedes
  --ids 1,2,3      Only these generation ids
  --no-upload      (start, apps) Generate images but do not upload
  --retry-failed   (start, apps) Give cars that used up all their attempts a fresh start
  --only APP       (apps) Use only one app: chatgpt or gemini
  --redo           (names) Regenerate all names
  --show N         (status) Print the next N prompts
`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    allowPositionals: true, // e.g. `inspect chatgpt`
    options: {
      limit: { type: 'string' },
      make: { type: 'string' },
      ids: { type: 'string' },
      'no-upload': { type: 'boolean', default: false },
      'retry-failed': { type: 'boolean', default: false },
      redo: { type: 'boolean', default: false },
      show: { type: 'string' },
      only: { type: 'string' },
    },
  });
  const filters = {
    make: values.make,
    ids: values.ids?.split(',').map((id) => Number(id.trim())).filter(Number.isFinite),
  };
  const config = loadConfig();

  switch (command) {
    case 'login': return login(config);
    case 'export': return exportCars(config);
    case 'names': return generateNames(config, { ...filters, redo: values.redo });
    case 'run': {
      const { run } = await import('./run.js');
      return run(config, { ...filters, limit: values.limit ? Number(values.limit) : undefined, upload: !values['no-upload'], retryFailed: values['retry-failed'] });
    }
    case 'apps': {
      const { runApps } = await import('./run-apps.js');
      return runApps(config, { ...filters, limit: values.limit ? Number(values.limit) : undefined, upload: !values['no-upload'], retryFailed: values['retry-failed'], only: values.only });
    }
    case 'inspect': {
      const { inspect } = await import('./inspect.js');
      return inspect(config, rest.find((arg) => !arg.startsWith('--')));
    }
    case 'upload': {
      const { uploadPending } = await import('./run.js');
      const { createMinioClient, ensureBucket } = await import('./upload.js');
      const client = createMinioClient();
      await ensureBucket(client, config.minio.bucket);
      return uploadPending(config, client, new State(), filterCars(loadCars(), filters));
    }
    case 'status': return status(config, filters, Number(values.show ?? 0));
    case 'stats': {
      const { printStats } = await import('./stats.js');
      return printStats();
    }
    default:
      console.log(HELP);
      process.exitCode = command ? 1 : 0;
  }
}

// Default location of Google Chrome per operating system (override with
// "chromePath" in config.json).
const DEFAULT_CHROME_PATHS = {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  linux: 'google-chrome',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
};

/**
 * Opens a NORMAL Google Chrome (not controlled by Playwright, no automation
 * flags) with the project's browser profile, so you can sign in to Google the
 * usual way. The automated runs then reuse the saved session from that profile.
 */
async function login(config) {
  const { spawn, spawnSync } = await import('node:child_process');
  const chat = providerConfig(config);
  const chromePath = chat.chromePath || DEFAULT_CHROME_PATHS[process.platform];
  const profileDir = resolveFromRoot(chat.profileDir);

  // If a Chrome with this profile is already running (e.g. the automated one from
  // `npm start`), a new Chrome would just open a window INSIDE that automated
  // browser, and Google blocks sign-in there. So refuse instead.
  if (process.platform !== 'win32') {
    const running = spawnSync('pgrep', ['-f', `--user-data-dir=${profileDir}`], { encoding: 'utf8' });
    if (running.stdout.trim()) {
      throw new Error(
        `A Chrome using ${profileDir} is still running (process ids: ${running.stdout.trim().split('\n').join(', ')}).\n` +
        'Stop `npm start` first (Ctrl+C) and close that Chrome window, then run `npm run login` again.',
      );
    }
  }
  // Chrome encrypts saved logins (cookies) with a key from the system keychain.
  // Playwright always starts Chrome with a substitute key (these two flags), so
  // the login Chrome must use the same ones, or the automated Chrome cannot
  // decrypt the login and the site looks logged out.
  const keyFlags = ['--use-mock-keychain', '--password-store=basic'];
  const chrome = spawn(chromePath, [`--user-data-dir=${profileDir}`, '--no-first-run', ...keyFlags, chat.url], { stdio: 'ignore' });

  console.log(`\nGoogle Chrome opened with the project profile (${profileDir}).`);
  console.log(`Sign in to ${chat.name} there, check that it works, then CLOSE THE CHROME WINDOW to finish.\n`);
  await new Promise((resolve, reject) => {
    chrome.on('error', (error) => reject(new Error(
      `Cannot start Google Chrome at "${chromePath}": ${error.message}. Set "chromePath" in config.json.`)));
    chrome.on('exit', resolve);
  });
  console.log('Saved. You can now run `npm start`.');
}

async function status(config, filters, show) {
  const cars = filterCars(loadCars(), filters);
  const names = loadNames();
  const state = new State();
  const counts = { pending: 0, failed: 0, gaveUp: 0, generated: 0, uploaded: 0 };
  for (const car of cars) {
    const s = state.get(car.id);
    if (s.status === 'failed' && s.attempts >= providerConfig(config).maxAttemptsPerCar) counts.gaveUp++;
    else counts[s.status]++;
  }
  console.log(`Cars: ${cars.length}  |  with DeepSeek name: ${cars.filter((c) => names[c.id]).length}`);
  console.log(`Uploaded: ${counts.uploaded}  Generated (not uploaded): ${counts.generated}  Pending: ${counts.pending}  Failed (will retry): ${counts.failed}  Gave up: ${counts.gaveUp}`);
  console.log(`Images generated today: ${state.imagesToday()}`);

  if (show > 0) {
    const next = cars.filter((car) => ['pending', 'failed'].includes(state.get(car.id).status)).slice(0, show);
    for (const car of next) console.log(`\n--- #${car.id} ---\n${buildPrompt(config, nameFor(car, names))}`);
  }
}

main().catch((error) => {
  log.error(error.message);
  process.exitCode = 1;
});
