import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { PATHS, resolveFromRoot } from './config.js';
import { loadCars, loadNames, filterCars } from './cars.js';
import { nameFor, buildPrompt } from './names.js';
import { State } from './state.js';
import { DailyLimitError } from './chat-session.js';
import { createMinioClient, ensureBucket } from './upload.js';
import { finalizeImage } from './finalize.js';
import { uploadOne, uploadPending, sleep, isStopRequested } from './run.js';
import { platformKey, shutdownDesktop } from './desktop/index.js';
import { ChatGPTAppWorker } from './apps/chatgpt-app.js';
import { GeminiAppWorker } from './apps/gemini-app.js';
import { log } from './log.js';

const WORKER_CLASSES = { chatgpt: ChatGPTAppWorker, gemini: GeminiAppWorker };

/**
 * Generates images with the ChatGPT and Gemini DESKTOP apps (macOS or Windows), both at
 * the same time: ChatGPT works through the car list from the top, Gemini from
 * the bottom, until they meet in the middle. Safe to stop and restart.
 */
export async function runApps(config, { limit, make, ids, upload = true, retryFailed = false, only } = {}) {
  const { apps, minio } = config;
  const enabled = Object.keys(WORKER_CLASSES)
    .filter((key) => apps[key]?.enabled && (!only || only === key));
  if (!enabled.length) throw new Error(`No app enabled${only ? ` matching --only ${only}` : ''} (see "apps" in config.json).`);

  const cars = filterCars(loadCars(), { make, ids });
  const names = loadNames();
  const state = new State();
  fs.mkdirSync(PATHS.images, { recursive: true });
  fs.mkdirSync(PATHS.logs, { recursive: true });

  if (retryFailed) {
    const failed = cars.filter((car) => state.get(car.id).status === 'failed');
    for (const car of failed) state.update(car.id, { attempts: 0 });
    log.info(`--retry-failed: reset the attempt counter of ${failed.length} failed cars.`);
  }

  const doUpload = upload && minio.uploadAfterEachImage;
  let client = null;
  if (doUpload) {
    client = createMinioClient();
    await ensureBucket(client, minio.bucket);
    await uploadPending(config, client, state, cars);
  }

  const referencePng = await prepareReference(config);

  // One shared list: ChatGPT takes cars from the front, Gemini from the back.
  // Each car is taken by exactly one app, so they never do the same car.
  let queue = cars.filter((car) => {
    const s = state.get(car.id);
    return (s.status === 'pending' || s.status === 'failed') && s.attempts < apps.maxAttemptsPerCar;
  });
  if (limit) queue = queue.slice(0, limit);
  log.info(`${queue.length} cars to generate with ${enabled.map((key) => apps[key].name).join(' + ')} (${cars.length} selected in total).`);
  if (!queue.length) return;

  const shared = { config, state, client, names, queue, referencePng, doUpload, generated: 0 };
  const workers = enabled.map((key) => new WORKER_CLASSES[key]({ ...appSettings(apps[key]), maxAttemptsPerCar: apps.maxAttemptsPerCar }));
  try {
    await Promise.all(workers.map((worker) => workerLoop(worker, shared)));
  } finally {
    shutdownDesktop();
  }
  log.info(`Run finished: ${shared.generated} images generated this run. ${queue.length} cars left in the list.`);
}

/**
 * An app's settings for THIS computer: the shared ones, with the "mac" or
 * "windows" section on top (app identity, and labels where the apps differ).
 */
export function appSettings(appConfig) {
  const { mac, windows, ...shared } = appConfig;
  const own = appConfig[platformKey] ?? {};
  return { ...shared, ...own, labels: { ...shared.labels, ...own.labels } };
}

/** The apps get the reference via the clipboard, which needs a PNG file. */
async function prepareReference(config) {
  if (!config.referenceImage.enabled) throw new Error('The desktop apps need the reference image (referenceImage.enabled).');
  const source = resolveFromRoot(config.referenceImage.path);
  if (!fs.existsSync(source)) throw new Error(`Reference image not found: ${source}`);
  const pngPath = path.join(PATHS.images, 'reference.png');
  await sharp(source).png().toFile(pngPath);
  return pngPath;
}

async function workerLoop(worker, shared) {
  const { config, state, client, names, queue, referencePng, doUpload } = shared;
  const s = worker.settings;
  const fromEnd = s.from === 'end';
  const take = () => (fromEnd ? queue.pop() : queue.shift());
  const giveBack = (car) => (fromEnd ? queue.push(car) : queue.unshift(car));
  const tag = `[${worker.name}]`;
  let consecutiveFailures = 0;

  while (!isStopRequested()) {
    const car = take();
    if (!car) break; // the two apps met: nothing left
    const carName = nameFor(car, names);
    log.info(`${tag} #${car.id} ${carName} (${queue.length} left in the list)`);

    try {
      const downloaded = await worker.generate(buildPrompt(config, carName), carName, path.join(PATHS.images, String(car.id)), referencePng);
      const filePath = await finalizeImage(config, car.id, downloaded);
      state.update(car.id, { status: 'generated', file: path.relative(PATHS.images, filePath), name: carName, by: worker.name, error: null });
      state.countImageToday();
      shared.generated++;
      consecutiveFailures = 0;
      log.info(`${tag}   saved images/${path.relative(PATHS.images, filePath)}`);
      if (doUpload) await uploadOne(config, client, state, car);
    } catch (error) {
      if (error instanceof DailyLimitError) {
        // Not the car's fault: hand it back so the other app (or this one later)
        // can do it, then wait. Wake up early if the list runs empty meanwhile.
        giveBack(car);
        const waitMs = error.resetAt
          ? Math.max(60_000, error.resetAt - Date.now() + 2 * 60_000)
          : s.limitWaitMinutes * 60_000;
        log.warn(`${tag} usage limit: "${error.message}". Pausing this app until ${new Date(Date.now() + waitMs).toLocaleString()}; the other app keeps going.`);
        await sleep(waitMs, () => queue.length === 0);
        continue;
      }

      const attempts = state.get(car.id).attempts + 1;
      state.update(car.id, { status: 'failed', attempts, error: error.message.split('\n')[0] });
      const shot = path.join(PATHS.logs, `fail-${car.id}-${attempts}.png`);
      await worker.screenshot(shot).catch(() => {});
      log.error(`${tag}   failed (attempt ${attempts}/${s.maxAttemptsPerCar}): ${error.message.split('\n')[0]} (screenshot: logs/${path.basename(shot)})`);

      if (attempts < s.maxAttemptsPerCar) {
        // Usually a one-off ("tool error"): retry the same car soon, a bit later each time.
        giveBack(car);
        await sleep(s.retryDelaySec * attempts * 1000);
        continue;
      }

      consecutiveFailures++;
      log.error(`${tag}   gave up on #${car.id} for now (retry later with --retry-failed)`);
      if (consecutiveFailures >= s.maxConsecutiveFailures * 3) {
        // Most likely the app changed or is logged out. Stop only THIS app.
        log.error(`${tag} ${consecutiveFailures} cars in a row failed; stopping ${worker.name}. Check logs/ for screenshots.`);
        break;
      }
      if (consecutiveFailures % s.maxConsecutiveFailures === 0) {
        log.warn(`${tag} ${consecutiveFailures} cars in a row failed. Pausing ${worker.name} for ${s.failurePauseMinutes} minutes.`);
        await sleep(s.failurePauseMinutes * 60_000, () => queue.length === 0);
      }
    }

    if (queue.length && !isStopRequested()) {
      await sleep(randomBetween(s.minDelaySec, s.maxDelaySec) * 1000);
    }
  }
  log.info(`${tag} done.`);
}

function randomBetween(min, max) {
  return Math.round(min + Math.random() * (max - min));
}
