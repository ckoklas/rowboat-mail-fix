// Builds the synthetic baseline (baseline.mjs) in the database named by DB_URL and writes the ids the later checks need. See baseline.mjs.
import fs from 'node:fs';
import { buildBaseline } from './baseline.mjs';
const { OLD_SERVER_DIR, NEW_CLIENT_DIST, DB_URL, ISSUER, HOST, IDS } = process.env;
const oldH = await import(`file://${OLD_SERVER_DIR}/dist/index.js`);
const { SpacesClient } = await import(`file://${NEW_CLIENT_DIST}`);
const mint = async (sub, email, name) => (await fetch(`${ISSUER}/mint?sub=${sub}${email ? `&email=${email}` : ''}${name ? `&name=${encodeURIComponent(name)}` : ''}`)).text();
const out = await buildBaseline({ oldH, SpacesClient, dbUrl: DB_URL, issuer: ISSUER, host: HOST, mint, marker: 'backfill:017-mentions:org-synthetic-0001' });
fs.writeFileSync(IDS, JSON.stringify(out.ids));
console.log('baseline built; ids written');
process.exit(0);
