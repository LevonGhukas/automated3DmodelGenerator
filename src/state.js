import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from './config.js';

/**
 * Progress per generation id, persisted to data/state.json after every change.
 * This is what makes the tool resumable: stop it at any time (or let it crash),
 * start it again, and it continues with the cars that are not done yet.
 *
 * status: 'pending' | 'failed' | 'generated' (image on disk) | 'uploaded' (in MinIO)
 */
export class State {
  constructor(filePath = PATHS.state) {
    this.filePath = filePath;
    this.data = { cars: {}, daily: {} };
    if (fs.existsSync(filePath)) {
      this.data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      this.data.cars ??= {};
      this.data.daily ??= {};
    }
  }

  get(id) {
    return this.data.cars[id] ?? { status: 'pending', attempts: 0 };
  }

  update(id, patch) {
    this.data.cars[id] = { ...this.get(id), ...patch, updatedAt: new Date().toISOString() };
    this.save();
  }

  imagesToday() {
    return this.data.daily[localDate()] ?? 0;
  }

  countImageToday() {
    const today = localDate();
    this.data.daily[today] = (this.data.daily[today] ?? 0) + 1;
    this.save();
  }

  save() {
    // Write to a temp file and rename it: a rename is atomic, so a crash or power
    // loss in the middle of writing can never leave a half-written state.json.
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.filePath);
  }
}

export function localDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
