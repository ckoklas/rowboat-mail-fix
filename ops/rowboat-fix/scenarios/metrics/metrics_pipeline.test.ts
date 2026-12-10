import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

// Measurement harness (identical file runs on the unmodified base and on the
// corrected tree; it imports no new module). Mocked Graph + mocked model
// runtime: counts are INVOCATIONS, never tokens. Prints `METRIC {...}` lines.
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-metrics-pipeline-'));
process.env.ROWBOAT_WORKDIR = WORKDIR;

const { runMock, classifyMock, modelMock } = vi.hoisted(() => ({
  runMock: vi.fn(),
  classifyMock: vi.fn(async () => ({ importance: 'important', category: 'correspondence', knowledge: 'extract' })),
  modelMock: vi.fn(async () => ({ provider: 'codex', model: 'gpt-5.6-luna' })),
}));
vi.mock('./classify_thread.js', () => ({
  // sync_outlook's sweeps also import these; a factory mock that lacks them makes the sweep throw (and be swallowed).
  classifierPausedUntil: async () => null,
  shouldStopRetryingDeferred: () => false, classifyThread: classifyMock }));
vi.mock('../runtime/assembly/headless-app.js', () => ({ runWhenPossible: runMock, toolInputPaths: () => new Set<string>() }));
vi.mock('../models/defaults.js', async (orig) => ({ ...(await orig<typeof import('../models/defaults.js')>()), getKgModel: modelMock }));
vi.mock('../di/container.js', () => ({ default: { resolve: vi.fn() } }));
vi.mock('../services/service_logger.js', () => ({ serviceLogger: { log: vi.fn(async () => undefined), startRun: vi.fn(async () => ({ service: 's', runId: 'r', startedAt: Date.now() })) } }));
vi.mock('./version_history.js', () => ({ commitAll: vi.fn(async () => undefined), initRepo: vi.fn(async () => undefined) }));
vi.mock('./sources/sync_slack.js', () => ({ syncSlackKnowledgeSources: vi.fn(async () => []) }));

const G = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta';
const page = (n: number) => `${G}?$skiptoken=P${n}`;
const TERMINAL = `${G}?$deltatoken=TERM`;
const CONVS = ['c1', 'c2', 'c3', 'c4', 'c5'];
let requested: string[] = [];
const wire = (c: string, i: number) => ({
  id: `m${i}`, conversationId: c, parentFolderId: 'inbox-id', isRead: false, isDraft: false, receivedDateTime: '2026-12-01T09:00:00Z',
  lastModifiedDateTime: '2026-12-01T10:00:00Z', subject: `S ${c}`, from: { emailAddress: { name: 'S', address: 's@example.test' } },
  toRecipients: [], ccRecipients: [], hasAttachments: false, bodyPreview: 'p', body: { contentType: 'text', content: `body ${c}` },
});
function route(url: string): unknown {
  requested.push(url);
  const u = decodeURIComponent(url);
  // What the incident is consistent with: $deltatoken=latest is ignored for Outlook messages and an ordinary
  // first page (nextLink, no deltaLink) comes back. The documented flow (…/delta?$select=id) pages to a deltaLink.
  if (u.includes('deltatoken=latest')) return { value: [{ id: 'x' }], '@odata.nextLink': page(1) };
  if (url.startsWith('/me/mailFolders/inbox/messages/delta?$select=id')) return { value: [{ id: 'x' }], '@odata.nextLink': page(1) };
  if (url === page(1)) return { value: [], '@odata.nextLink': page(2) };
  if (url === page(2)) return { value: [], '@odata.deltaLink': TERMINAL };
  if (url === TERMINAL) return { value: CONVS.map(wire), '@odata.deltaLink': TERMINAL }; // Graph may replay everything
  if (/^\/me\/mailFolders\/[a-z]+\?\$select=id$/.test(u)) return { id: 'x-id' };
  if (u.startsWith('/me?')) return { mail: 'owner@example.test', displayName: 'Owner' };
  const conv = u.match(/conversationId eq '([^']+)'/);
  if (conv) return { value: CONVS.filter((c) => c === conv[1]).map(wire) };
  if (u.startsWith('/me/messages?') || u.startsWith('/me/mailFolders/inbox/messages?')) return { value: CONVS.map(wire) };
  throw new Error(`unscripted: ${u}`);
}

describe('metrics: repeated sync of an unchanged mailbox', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.parse('2026-12-09T12:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('10 cycles (sync + graph), 5 conversations', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    runMock.mockImplementation(async () => ({ turnId: 't', state: {}, outcome: { status: 'completed' }, summary: null }));
    const factory = await import('./outlook-client-factory.js');
    const sync = await import('./sync_outlook.js');
    const graph = await import('./build_graph.js');
    vi.spyOn(factory.OutlookClientFactory, 'getAccessToken').mockResolvedValue('t');
    vi.spyOn(factory.OutlookClientFactory, 'graphFetch').mockImplementation(async (url: string) => route(url) as never);

    const mirrors = CONVS.map((c) => path.join(WORKDIR, 'gmail_sync', `${c}.md`));
    const stamp = (p: string) => (fs.readFileSync(p, 'utf-8').match(/classified_at: "([^"]+)"/) ?? [])[1];
    const seenMtime = new Map<string, number>(); const seenStamp = new Map<string, Set<string>>();
    let mirrorRewrites = 0;
    const CYCLES = 10;
    for (let i = 0; i < CYCLES; i++) {
      await sync.performSync();
      for (const p of mirrors) {
        if (!fs.existsSync(p)) continue;
        const mt = fs.statSync(p).mtimeMs;
        if (seenMtime.has(p) && seenMtime.get(p) !== mt) mirrorRewrites++;
        seenMtime.set(p, mt);
        const s = stamp(p); if (s) { (seenStamp.get(p) ?? seenStamp.set(p, new Set()).get(p)!).add(s); }
      }
      vi.setSystemTime(Date.now() + 30_000);
      await graph.processAllSources();
      vi.setSystemTime(Date.now() + 15_000);
    }
    const fullSyncs = requested.filter((u) => u.startsWith('/me/messages?$top=100') && u.includes('orderby')).length;
    const initRequests = requested.filter((u) => u.includes('$select=id') && u.includes('delta') || u.includes('deltatoken=latest') || u.includes('$skiptoken')).length;
    const restamps = [...seenStamp.values()].reduce((n, set) => n + Math.max(0, set.size - 1), 0);
    process.stdout.write('METRIC ' + JSON.stringify({
      scenario: 'unchanged-mailbox-10-cycles', cycles: CYCLES, conversations: CONVS.length,
      fullSyncPasses: fullSyncs, cursorInitRequests: initRequests, mirrorRewrites, classifiedAtChanges: restamps,
      noteCreationTurns: runMock.mock.calls.length, classifierInvocations: classifyMock.mock.calls.length,
    }) + '\n');
  });
});
