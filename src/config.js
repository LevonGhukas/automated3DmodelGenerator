import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Project root = the folder that holds package.json, so the tool works no matter
// which directory it is started from.
export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PATHS = {
  config: path.join(ROOT_DIR, 'config.json'),
  env: path.join(ROOT_DIR, '.env'),
  cars: path.join(ROOT_DIR, 'data', 'cars.csv'),
  names: path.join(ROOT_DIR, 'data', 'names.json'),
  state: path.join(ROOT_DIR, 'data', 'state.json'),
  images: path.join(ROOT_DIR, 'images'),
  logs: path.join(ROOT_DIR, 'logs'),
};

export function loadConfig() {
  // Built-in .env support (Node >= 20.12), so we do not need the dotenv package.
  if (fs.existsSync(PATHS.env)) process.loadEnvFile(PATHS.env);

  let config;
  try {
    config = JSON.parse(fs.readFileSync(PATHS.config, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read config.json: ${error.message}`);
  }
  if (!config.promptTemplate?.includes('[CAR NAME]')) {
    throw new Error('config.json: promptTemplate must contain the placeholder [CAR NAME].');
  }
  return config;
}

export function resolveFromRoot(relativeOrAbsolute) {
  return path.resolve(ROOT_DIR, relativeOrAbsolute);
}
