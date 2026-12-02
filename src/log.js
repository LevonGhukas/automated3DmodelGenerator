import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from './config.js';

// Logs go to the console and to logs/run.log, so you can check what happened
// while the machine was left alone.
fs.mkdirSync(PATHS.logs, { recursive: true });
const logFile = path.join(PATHS.logs, 'run.log');

function write(level, message) {
  const line = `${new Date().toISOString()} [${level}] ${message}`;
  (level === 'ERROR' ? console.error : console.log)(line);
  fs.appendFileSync(logFile, line + '\n');
}

export const log = {
  info: (message) => write('INFO', message),
  warn: (message) => write('WARN', message),
  error: (message) => write('ERROR', message),
};
