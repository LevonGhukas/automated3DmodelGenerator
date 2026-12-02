import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from './config.js';
import { processImage } from './process.js';

/**
 * Turns a freshly downloaded image into the final file, right away (also when
 * nothing is uploaded):
 *   images/originals/<id>.<png|jpeg|...>  the untouched download, kept as master copy
 *   images/<id>.webp                      transparent background, like the reference
 * Returns the final file's path. With output.enabled = false the original is the final file.
 */
export async function finalizeImage(config, carId, downloadedPath) {
  const originalsDir = path.join(PATHS.images, 'originals');
  fs.mkdirSync(originalsDir, { recursive: true });
  const originalPath = path.join(originalsDir, `${carId}${path.extname(downloadedPath).toLowerCase()}`);
  fs.renameSync(downloadedPath, originalPath);

  if (!config.output?.enabled) return originalPath;
  const webpPath = path.join(PATHS.images, `${carId}.webp`);
  await processImage(originalPath, webpPath, config.output);
  return webpPath;
}
