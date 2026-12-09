import fs from 'fs';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// WorkDir is read from the env at module load, so it is set before the
// dynamic imports below (see classification_stamp.test.ts for the same pattern).
process.env.ROWBOAT_WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-outlook-mirror-test-'));

const { classifyThread } = vi.hoisted(() => ({
  classifyThread: vi.fn(async () => ({ importance: 'important', category: 'correspondence', knowledge: 'extract' })),
}));
vi.mock('./classify_thread.js', () => ({
  // sync_outlook's sweeps also import these; a factory mock that lacks them makes the sweep throw (and be swallowed).
  classifierPausedUntil: async () => null,
  shouldStopRetryingDeferred: () => false, classifyThread }));
vi.mock('../di/container.js', () => ({ default: { resolve: vi.fn() } }));
vi.mock('../services/service_logger.js', () => ({
  serviceLogger: {
    log: vi.fn(async () => undefined),
    startRun: vi.fn(async () => ({ service: 'outlook', runId: 'r', startedAt: Date.now() })),
  },
}));

const { performSync } = await import('./sync_outlook.js');
const { OutlookClientFactory } = await import('./outlook-client-factory.js');
const { resetOutlookRateLimitForTests } = await import('./outlook-rate-limit.js');
const { emailAdmission } = await import('./build_graph.js');
const { markFileAsProcessed, hasFileChanged } = await import('./graph_state.js');
const { emailMarkdownPath } = await import('./email/store.js');

const DELTA = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=SYNTHETIC';

interface Msg {
  id: string; conversationId: string; parentFolderId: string; isRead: boolean; isDraft: boolean;
  receivedDateTime: string; lastModifiedDateTime: string; subject: string; bodyHtml: string;
}

let mailbox: Msg[] = [];
let deltaChanges: Msg[] = [];
const unhandled: string[] = [];

function wire(m: Msg) {
  return {
    id: m.id, conversationId: m.conversationId, parentFolderId: m.parentFolderId, isRead: m.isRead,
    isDraft: m.isDraft, receivedDateTime: m.receivedDateTime, lastModifiedDateTime: m.lastModifiedDateTime,
    subject: m.subject, from: { emailAddress: { name: 'Sarah', address: 'sarah@example.test' } },
    toRecipients: [], ccRecipients: [], hasAttachments: false, bodyPreview: 'preview',
    body: { contentType: 'html', content: m.bodyHtml },
  };
}

function route(url: string): unknown {
  const u = decodeURIComponent(url);
  if (/^\/me\/mailFolders\/[a-z]+\?\$select=id$/.test(u)) return { id: u.split('/')[3].split('?')[0] };
  if (u.startsWith('/me?')) return { mail: 'owner@example.test', displayName: 'Owner' };
  // Delta initialization: the resumable flow walks `/messages/delta?$select=id`
  // (one page here) and takes its terminal link. The legacy `$deltatoken=latest`
  // request is kept so this fixture also describes the base behaviour.
  if (u.includes('messages/delta') && (u.includes('deltatoken=latest') || u.includes('$select=id'))) return { value: [], '@odata.deltaLink': DELTA };
  if (u.startsWith('https://graph.microsoft.com/') && u.includes('$deltatoken=SYNTHETIC')) {
    return { value: deltaChanges.map(wire), '@odata.deltaLink': DELTA };
  }
  const conv = u.match(/conversationId eq '([^']+)'/);
  if (conv) return { value: mailbox.filter((m) => m.conversationId === conv[1]).map(wire) };
  if (u.startsWith('/me/mailFolders/inbox/messages?') || u.startsWith('/me/messages?')) {
    return { value: mailbox.map(wire) };
  }
  unhandled.push(u);
  return { value: [] };
}

function msg(id: string, conv: string, body: string, lastModified = '2026-12-01T10:00:00Z', isRead = false): Msg {
  return {
    id, conversationId: conv, parentFolderId: 'inbox-id', isRead, isDraft: false,
    receivedDateTime: '2026-12-01T09:00:00Z', lastModifiedDateTime: lastModified, subject: `Subject ${conv}`,
    bodyHtml: `<p>${body}</p>`,
  };
}

const CONVS = ['conv-A', 'conv-B', 'conv-C'];

describe('Outlook sync leaves unchanged email mirrors untouched', () => {
  beforeEach(() => {
    resetOutlookRateLimitForTests();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(OutlookClientFactory, 'getAccessToken').mockResolvedValue('synthetic-token');
    vi.spyOn(OutlookClientFactory, 'graphFetch').mockImplementation(async (url: string) => route(url) as never);
  });

  it('full sync, then repeated unchanged delta cycles do not rewrite, restamp or requeue', async () => {
    mailbox = CONVS.map((c, i) => msg(`m${i}`, c, `Hello from ${c}`));
    deltaChanges = [];

    // Cycle 1: no state yet → full sync writes + classifies + stamps every mirror.
    await performSync();
    expect(unhandled).toEqual([]);
    expect(classifyThread).toHaveBeenCalledTimes(CONVS.length);
    const paths = CONVS.map((c) => emailMarkdownPath(c));
    for (const p of paths) {
      const text = fs.readFileSync(p, 'utf-8');
      expect(emailAdmission(text)).toBe('process');
      expect(text).toMatch(/classified_at: "/);
    }

    // The graph builder has processed all three.
    const state = { processedFiles: {}, lastBuildTime: new Date(0).toISOString() };
    const frozen = new Date('2026-01-01T00:00:00Z');
    const before = new Map<string, string>();
    for (const p of paths) {
      fs.utimesSync(p, frozen, frozen);
      markFileAsProcessed(p, state);
      before.set(p, fs.readFileSync(p, 'utf-8'));
    }

    // Cycles 2..4: the delta reports every conversation as touched (replays
    // are legal per the Graph docs), nothing actually changed.
    deltaChanges = mailbox.slice();
    for (let cycle = 0; cycle < 3; cycle++) {
      await performSync();
      for (const p of paths) {
        expect(fs.readFileSync(p, 'utf-8')).toBe(before.get(p));
        expect(fs.statSync(p).mtime).toEqual(frozen);
        expect(hasFileChanged(p, state)).toBe(false);
      }
    }
    // No re-classification either: fingerprints are unchanged.
    expect(classifyThread).toHaveBeenCalledTimes(CONVS.length);
    expect(unhandled).toEqual([]);
  });

  it('a read/unread flip keeps the knowledge mirror byte-identical', async () => {
    const p = emailMarkdownPath('conv-A');
    const before = fs.readFileSync(p, 'utf-8');
    const frozen = new Date('2026-01-01T00:00:00Z');
    fs.utimesSync(p, frozen, frozen);

    mailbox[0] = msg('m0', 'conv-A', 'Hello from conv-A', '2026-12-01T11:00:00Z', true);
    deltaChanges = [mailbox[0]];
    await performSync();

    expect(fs.readFileSync(p, 'utf-8')).toBe(before);
    expect(fs.statSync(p).mtime).toEqual(frozen);
  });

  it('a genuine new reply rewrites the mirror, is re-stamped, and becomes eligible again', async () => {
    const p = emailMarkdownPath('conv-B');
    const state = { processedFiles: {}, lastBuildTime: new Date(0).toISOString() };
    markFileAsProcessed(p, state);
    const classifiedBefore = classifyThread.mock.calls.length;

    mailbox.push(msg('m-reply', 'conv-B', 'A brand new reply', '2026-12-01T12:00:00Z'));
    deltaChanges = [mailbox[mailbox.length - 1]];
    await performSync();

    const text = fs.readFileSync(p, 'utf-8');
    expect(text).toContain('A brand new reply');
    expect(emailAdmission(text)).toBe('process'); // restamped from the new verdict
    expect(classifyThread.mock.calls.length).toBe(classifiedBefore + 1);
    expect(hasFileChanged(p, state)).toBe(true);
  });
});
