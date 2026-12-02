#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { loadConfig, resolveFromRoot } from './config.js';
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
  start     Generate images in Gemini and upload them to MinIO (resumable)
  upload    Upload images that are generated but not uploaded yet
  status    Show progress, and with --show N the next N prompts

Options:
  --limit N        Only process N cars (e.g. a test run)
  --make NAME      Only this make, e.g. --make Mercedes
  --ids 1,2,3      Only these generation ids
  --no-upload      (start) Generate images but do not upload
  --retry-failed   (start) Give cars that used up all their attempts a fresh start
  --redo           (names) Regenerate all names
  --show N         (status) Print the next N prompts
`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      limit: { type: 'string' },
      make: { type: 'string' },
      ids: { type: 'string' },
      'no-upload': { type: 'boolean', default: false },
      'retry-failed': { type: 'boolean', default: false },
      redo: { type: 'boolean', default: false },
      show: { type: 'string' },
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
    case 'upload': {
      const { uploadPending } = await import('./run.js');
      const { createMinioClient, ensureBucket } = await import('./upload.js');
      const client = createMinioClient();
      await ensureBucket(client, config.minio.bucket);
      return uploadPending(config, client, new State(), filterCars(loadCars(), filters));
    }
    case 'status': return status(config, filters, Number(values.show ?? 0));
    default:
      console.log(HELP);
      process.exitCode = command ? 1 : 0;
  }
}

async function login(config) {
  const { openBrowser } = await import('./gemini.js');
  const context = await openBrowser(config.gemini);
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto(config.gemini.url);
  console.log(`\nA browser window opened (profile: ${resolveFromRoot(config.gemini.profileDir)}).`);
  console.log('Sign in to Google there, check that Gemini works, then CLOSE THE BROWSER WINDOW to finish.\n');
  await new Promise((resolve) => context.on('close', resolve));
  console.log('Saved. You can now run `npm start`.');
}

async function status(config, filters, show) {
  const cars = filterCars(loadCars(), filters);
  const names = loadNames();
  const state = new State();
  const counts = { pending: 0, failed: 0, gaveUp: 0, generated: 0, uploaded: 0 };
  for (const car of cars) {
    const s = state.get(car.id);
    if (s.status === 'failed' && s.attempts >= config.gemini.maxAttemptsPerCar) counts.gaveUp++;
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
