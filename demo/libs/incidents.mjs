import { readdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, '..', 'fixtures', 'incidents');

export function loadIncidents() {
  return readdirSync(DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(DIR, f), 'utf8')));
}

export function pickIncident(wanted = process.env.INCIDENT) {
  const incidents = loadIncidents();
  const incident = wanted
    ? incidents.find((i) => i.id === wanted)
    : incidents[Math.floor(Math.random() * incidents.length)];
  if (!incident) {
    console.error(`Unknown incident "${wanted}". Known: ${incidents.map((i) => i.id).join(', ')}`);
    process.exit(1);
  }
  return incident;
}
