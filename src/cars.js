import fs from 'node:fs';
import { PATHS } from './config.js';

/**
 * Minimal RFC 4180 CSV parser (quoted fields, "" escapes, commas/newlines inside
 * quotes). Enough for psql's --csv output, without adding a dependency.
 */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') inQuotes = false;
      else field += char;
    } else if (char === '"') inQuotes = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += char;
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }

  const [header, ...body] = rows.filter((r) => r.length > 1 || r[0] !== '');
  if (!header) return [];
  return body.map((values) => Object.fromEntries(header.map((key, i) => [key, values[i] ?? ''])));
}

/** Cars exported by `npm run export`, one row per generation. */
export function loadCars() {
  if (!fs.existsSync(PATHS.cars)) {
    throw new Error('data/cars.csv not found. Run `npm run export` first (or copy the file from another machine).');
  }
  return parseCsv(fs.readFileSync(PATHS.cars, 'utf8')).map((row) => ({
    ...row,
    id: Number(row.generation_id),
    start_year: row.start_year ? Number(row.start_year) : null,
    end_year: row.end_year ? Number(row.end_year) : null,
  }));
}

/** Clean names produced by `npm run names` ({ "<id>": "<name>" }). */
export function loadNames() {
  if (!fs.existsSync(PATHS.names)) return {};
  return JSON.parse(fs.readFileSync(PATHS.names, 'utf8'));
}

export function yearRange(car) {
  if (!car.start_year) return '';
  return car.end_year ? `${car.start_year}-${car.end_year}` : `${car.start_year}-present`;
}

/**
 * Name built only from database fields, used when DeepSeek is disabled or has no
 * answer for a car. The generation code often already contains the model name
 * ("C-class (W205)"), so the model is only added when it is missing.
 */
export function fallbackName(car) {
  const generation = car.generation.toLowerCase().includes(car.model.toLowerCase())
    ? car.generation
    : `${car.model} ${car.generation}`;
  const years = yearRange(car);
  return `${car.make} ${generation}${years ? ` (${years})` : ''}`;
}

/** Applies --make / --ids filters from the command line. */
export function filterCars(cars, { make, ids } = {}) {
  let result = cars;
  if (make) result = result.filter((car) => car.make.toLowerCase() === make.toLowerCase());
  if (ids?.length) result = result.filter((car) => ids.includes(car.id));
  return result;
}
