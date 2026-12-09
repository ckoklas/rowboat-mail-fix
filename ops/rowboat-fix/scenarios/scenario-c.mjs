// Scenario C — a real process restart. Runs the BUILT core (dist/) against a
// synthetic work dir with a stubbed fetch (no network, no real mailbox).
//   node scenario-c.mjs <coreDist> <workdir> <phase: 1|2>
// Phase 1 is SIGKILLed by its own fetch stub while paging the delta init;
// phase 2 is a brand-new process over the same files.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [coreDist, workdir, phase] = process.argv.slice(2);
process.env.ROWBOAT_WORKDIR = workdir;
const LOG = path.join(workdir, 'requests.log');
const G = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta';
const page = (n) => `${G}?$skiptoken=P${n}`;
const TERMINAL = `${G}?$deltatoken=TERM`;
const INIT = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$select=id,conversationId,isDraft';
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const msg = (id, conv) => ({ id, conversationId: conv, parentFolderId: 'inbox-id', isRead: false, isDraft: false, receivedDateTime: '2026-12-01T09:00:00Z', lastModifiedDateTime: '2026-12-01T10:00:00Z', subject: `S ${conv}`, from: { emailAddress: { name: 'Sarah', address: 's@example.test' } }, toRecipients: [], ccRecipients: [], hasAttachments: false, bodyPreview: 'p', body: { contentType: 'text', content: `body ${id}` } });

globalThis.fetch = async (input) => {
  const url = String(input);
  fs.appendFileSync(LOG, `${phase} ${url}\n`);
  const u = decodeURIComponent(url);
  if (!url.startsWith('https://graph.microsoft.com/')) throw new Error(`blocked non-Graph request: ${url}`);
  if (url === INIT) return json({ value: [{ id: 'x' }], '@odata.nextLink': page(1) });
  if (url === page(1)) return json({ value: [], '@odata.nextLink': page(2) });
  if (url === page(2)) return json({ value: [], '@odata.nextLink': page(3) });
  if (url === page(3)) {
    if (phase === '1') process.kill(process.pid, 'SIGKILL'); // hard crash mid-initialization
    return json({ value: [], '@odata.deltaLink': TERMINAL });
  }
  if (url === TERMINAL) return json({ value: [], '@odata.deltaLink': TERMINAL });
  if (/\/me\/mailFolders\/[a-z]+\?\$select=id$/.test(u)) return json({ id: `${u.split('/mailFolders/')[1].split('?')[0]}-id` });
  if (u.includes('/me?')) return json({ mail: 'owner@example.test', displayName: 'Owner' });
  if (u.includes("conversationId eq 'conv-A'")) return json({ value: [msg('m0', 'conv-A')] });
  if (u.includes('/me/messages?') || u.includes('/me/mailFolders/inbox/messages?')) return json({ value: [msg('m0', 'conv-A')] });
  throw new Error(`unscripted request: ${u}`);
};

const { OutlookClientFactory } = await import(pathToFileURL(path.join(coreDist, 'knowledge/outlook-client-factory.js')).href);
OutlookClientFactory.getAccessToken = async () => 'synthetic-token';
const { performSync } = await import(pathToFileURL(path.join(coreDist, 'knowledge/sync_outlook.js')).href);
await performSync();
console.log(`phase ${phase} finished normally`);
process.exit(0);
