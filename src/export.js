import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PATHS } from './config.js';
import { parseCsv } from './cars.js';
import { log } from './log.js';

// Read-only query: one row per generation with its make and model.
const EXPORT_SQL = `
SELECT g.id   AS generation_id,
       m.name AS make,  m.slug  AS make_slug,
       vm.name AS model, vm.slug AS model_slug,
       g.code AS generation, g.slug AS generation_slug,
       g.start_year, g.end_year
FROM generation g
JOIN vehicle_model vm ON vm.id = g.model_id
JOIN make m           ON m.id  = vm.make_id
ORDER BY m.name, vm.name, g.start_year, g.id;
`;

/**
 * Runs psql inside the DB container over SSH and saves the result to data/cars.csv.
 * The SQL is sent on stdin, which avoids shell-quoting problems, and the database
 * password never leaves the server.
 */
export async function exportCars(config) {
  const { sshTarget, dbContainer, dbUser, dbName } = config.server;
  const args = [
    '-o', 'BatchMode=yes', sshTarget,
    'docker', 'exec', '-i', dbContainer,
    'psql', '-q', '-U', dbUser, '-d', dbName, '--csv', '-v', 'ON_ERROR_STOP=1',
  ];
  log.info(`Exporting cars from ${dbContainer} on ${sshTarget} ...`);

  const csv = await new Promise((resolve, reject) => {
    const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => reject(new Error(`Cannot start ssh: ${error.message}`)));
    child.on('close', (code) => (code === 0
      ? resolve(stdout)
      : reject(new Error(`Export failed (exit ${code}): ${stderr.trim()}`))));
    child.stdin.end(EXPORT_SQL);
  });

  const rows = parseCsv(csv);
  if (rows.length === 0) throw new Error('Export returned no rows; data/cars.csv was not changed.');

  fs.mkdirSync(path.dirname(PATHS.cars), { recursive: true });
  fs.writeFileSync(PATHS.cars, csv);
  log.info(`Saved ${rows.length} generations to data/cars.csv`);
}
