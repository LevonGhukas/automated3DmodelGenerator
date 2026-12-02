import fs from 'node:fs';
import path from 'node:path';
import { PATHS, resolveFromRoot, providerConfig } from './config.js';
import { loadCars, loadNames, filterCars } from './cars.js';
import { nameFor, buildPrompt } from './names.js';
import { State } from './state.js';
import { ChatSession, DailyLimitError, NotLoggedInError } from './chat-session.js';
import { createMinioClient, ensureBucket, objectKeyFor, uploadImage } from './upload.js';
import { processImage } from './process.js';
import { finalizeImage } from './finalize.js';
import { log } from './log.js';

// Ctrl+C once = finish the current car and stop cleanly. Twice = quit right away.
let stopRequested = false;
process.on('SIGINT', () => {
  if (stopRequested) process.exit(130);
  stopRequested = true;
  log.warn('Stop requested: finishing the current step, then exiting. Press Ctrl+C again to quit immediately.');
});

/**
 * The long-running job: for every car that has no image yet, generate it in Gemini,
 * then upload it to MinIO. Safe to stop and restart at any time.
 */
export async function run(config, { limit, make, ids, upload = true, retryFailed = false } = {}) {
  const { minio } = config;
  const chat = providerConfig(config);
  const cars = filterCars(loadCars(), { make, ids });
  const names = loadNames();
  const state = new State();
  fs.mkdirSync(PATHS.images, { recursive: true });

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

  const referenceImage = config.referenceImage.enabled ? resolveFromRoot(config.referenceImage.path) : null;
  if (referenceImage && !fs.existsSync(referenceImage)) throw new Error(`Reference image not found: ${referenceImage}`);

  const needsImage = (car) => {
    const s = state.get(car.id);
    return (s.status === 'pending' || s.status === 'failed') && s.attempts < chat.maxAttemptsPerCar;
  };
  let queue = cars.filter(needsImage);
  if (limit) queue = queue.slice(0, limit);
  log.info(`${queue.length} cars to generate with ${chat.name} (${cars.length} selected in total).`);
  if (queue.length === 0) return;

  let session = await ChatSession.open(chat);
  let consecutiveFailures = 0;
  let generatedThisRun = 0;
  let browserRestarts = 0;

  try {
    for (let i = 0; i < queue.length && !stopRequested; i++) {
      const car = queue[i];

      if (chat.maxImagesPerDay > 0 && state.imagesToday() >= chat.maxImagesPerDay) {
        log.info(`Reached your own maxImagesPerDay (${chat.maxImagesPerDay}). Waiting until tomorrow.`);
        await sleep(msUntilTomorrow());
        i--; continue;
      }

      // Chrome can disappear (window closed by hand, crash, out of memory). Open a
      // new one instead of failing every remaining car without a browser.
      if (session.closed) {
        browserRestarts++;
        if (browserRestarts > 10) throw new Error('The browser closed more than 10 times; stopping. Check that nobody closes the Chrome window and that the computer has enough memory.');
        log.warn(`The browser was closed. Opening a new one (restart ${browserRestarts}/10).`);
        session = await ChatSession.open(chat);
      }

      const carName = nameFor(car, names);
      const outBase = path.join(PATHS.images, String(car.id));
      log.info(`[${i + 1}/${queue.length}] #${car.id} ${carName}`);

      try {
        const downloaded = await session.generate(buildPrompt(config, carName), outBase, referenceImage);
        const filePath = await finalizeImage(config, car.id, downloaded);
        state.update(car.id, { status: 'generated', file: path.relative(PATHS.images, filePath), name: carName, error: null });
        state.countImageToday();
        generatedThisRun++;
        consecutiveFailures = 0;
        log.info(`  saved images/${path.basename(filePath)}`);

        if (doUpload) await uploadOne(config, client, state, car);
      } catch (error) {
        if (error instanceof NotLoggedInError) throw error;

        if (session.closed) {
          // The browser went away mid-car: not the car's fault, so do not count
          // an attempt. The check at the top of the loop opens a new browser.
          log.warn(`  the browser closed while working on #${car.id}; retrying this car with a new browser.`);
          i--; continue;
        }

        if (error instanceof DailyLimitError) {
          // Not the car's fault: retry the same car after waiting.
          // If the site told us when images come back, sleep exactly until then
          // (+2 min margin); otherwise fall back to the configured wait.
          const waitMs = error.resetAt
            ? Math.max(60_000, error.resetAt - Date.now() + 2 * 60_000)
            : chat.limitWaitMinutes * 60_000;
          const until = new Date(Date.now() + waitMs);
          log.warn(`${chat.name} usage limit reached: "${error.message}". Sleeping until ${until.toLocaleString()} (${Math.round(waitMs / 60_000)} min).`);
          await sleep(waitMs);
          i--; continue;
        }

        const attempts = state.get(car.id).attempts + 1;
        state.update(car.id, { status: 'failed', attempts, error: error.message.split('\n')[0] });
        const shot = path.join(PATHS.logs, `fail-${car.id}-${attempts}.png`);
        await session.screenshot(shot);
        log.error(`  failed (attempt ${attempts}/${chat.maxAttemptsPerCar}): ${error.message.split('\n')[0]} (screenshot: logs/${path.basename(shot)})`);

        // Gemini's "something went wrong" errors are usually one-off, so retry the
        // same car soon, waiting a bit longer each time (backoff: 45s, 90s, ...).
        if (attempts < chat.maxAttemptsPerCar) {
          const retryDelaySec = chat.retryDelaySec * attempts;
          log.info(`  retrying #${car.id} in ${retryDelaySec}s`);
          await sleep(retryDelaySec * 1000);
          i--; continue;
        }

        // The car used up all its attempts. If many cars in a row end like this,
        // Gemini is really having problems: pause, and after a very long streak
        // stop (that usually means Gemini changed its page).
        consecutiveFailures++;
        log.error(`  gave up on #${car.id} for now (retry later with --retry-failed)`);
        if (consecutiveFailures >= chat.maxConsecutiveFailures * 3) {
          throw new Error(`${consecutiveFailures} cars in a row failed all attempts; stopping. Check logs/ and the selectors in config.json.`);
        }
        if (consecutiveFailures % chat.maxConsecutiveFailures === 0) {
          log.warn(`${consecutiveFailures} cars in a row failed. Pausing ${chat.failurePauseMinutes} minutes before continuing.`);
          await sleep(chat.failurePauseMinutes * 60_000);
        }
      }

      if (i < queue.length - 1 && !stopRequested) {
        const delaySec = randomBetween(chat.minDelaySec, chat.maxDelaySec);
        log.info(`  waiting ${delaySec}s`);
        await sleep(delaySec * 1000);
      }
    }
  } finally {
    await session.close();
    log.info(`Run finished: ${generatedThisRun} images generated this run.`);
  }
}

/** Uploads images that were generated but not uploaded yet (e.g. MinIO was down). */
export async function uploadPending(config, client, state = new State(), cars = loadCars()) {
  const pending = cars.filter((car) => state.get(car.id).status === 'generated');
  if (pending.length) log.info(`Uploading ${pending.length} images that were generated earlier ...`);
  for (const car of pending) {
    if (stopRequested) break;
    await uploadOne(config, client, state, car);
  }
}

export async function uploadOne(config, client, state, car) {
  const { bucket } = config.minio;
  const originalPath = path.join(PATHS.images, state.get(car.id).file);
  try {
    // New images are already the final WebP (see finalize.js). Images made by
    // older versions are still JPEG/PNG and get converted here, into images/webp/.
    let filePath = originalPath;
    if (config.output?.enabled && path.extname(originalPath).toLowerCase() !== '.webp') {
      fs.mkdirSync(path.join(PATHS.images, 'webp'), { recursive: true });
      filePath = path.join(PATHS.images, 'webp', `${car.id}.webp`);
      await processImage(originalPath, filePath, config.output);
    }
    const objectKey = objectKeyFor(car, config.minio, filePath);
    await uploadImage(client, bucket, objectKey, filePath);
    state.update(car.id, { status: 'uploaded', objectKey });
    log.info(`  uploaded to ${bucket}/${objectKey}`);
  } catch (error) {
    // The image stays on disk with status 'generated' and is retried next run.
    log.error(`  upload failed for #${car.id}: ${error.message}`);
  }
}

function randomBetween(min, max) {
  return Math.round(min + Math.random() * (max - min));
}

function msUntilTomorrow() {
  const next = new Date();
  next.setHours(24, 5, 0, 0);
  return next - Date.now();
}

/**
 * Sleep that wakes up early when Ctrl+C is pressed, or when `wakeEarly()`
 * returns true (checked every second).
 */
export function sleep(ms, wakeEarly = () => false) {
  return new Promise((resolve) => {
    const end = Date.now() + ms;
    const tick = () => (stopRequested || wakeEarly() || Date.now() >= end ? resolve() : setTimeout(tick, Math.min(1000, end - Date.now())));
    tick();
  });
}

export const isStopRequested = () => stopRequested;
