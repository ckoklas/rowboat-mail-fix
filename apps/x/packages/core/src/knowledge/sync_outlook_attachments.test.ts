import fs from 'fs';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Outlook attachment metadata (2026-12-10). Production logged
//   Graph request failed (400): Parsing OData Select and Expand failed: Could not find a property named
//   'contentId' on type 'microsoft.graph.attachment'.
// because the attachment listing selected `contentId`, which only the derived fileAttachment type defines.
// Every message with an attachment lost its attachment listing (and inline images) as a result, and no
// test noticed: the existing Outlook fixtures all set hasAttachments:false.
//
// The Graph emulator below is STRICT about the documented attachment resource shape, so the original
// query fails here exactly as it failed in production. All data is synthetic; nothing leaves the process.

// WorkDir is read at module load, so set it before the dynamic imports (same pattern as sync_outlook_mirror.test.ts).
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-outlook-attach-test-'));
process.env.ROWBOAT_WORKDIR = WORKDIR;

const { classifyThread } = vi.hoisted(() => ({
  classifyThread: vi.fn(async () => ({ importance: 'important', category: 'correspondence', knowledge: 'extract' })),
}));
vi.mock('./classify_thread.js', () => ({
  // sync_outlook's sweeps also import these; a factory mock that lacks them makes the sweep throw (and be swallowed).
  classifierPausedUntil: async () => null,
  shouldStopRetryingDeferred: () => false,
  classifyThread,
}));
vi.mock('../di/container.js', () => ({ default: { resolve: vi.fn() } }));
vi.mock('../services/service_logger.js', () => ({
  serviceLogger: {
    log: vi.fn(async () => undefined),
    startRun: vi.fn(async () => ({ service: 'outlook', runId: 'r', startedAt: Date.now() })),
  },
}));

const { performSync, downloadAttachment } = await import('./sync_outlook.js');
const { OutlookClientFactory, GraphError } = await import('./outlook-client-factory.js');
const { resetOutlookRateLimitForTests } = await import('./outlook-rate-limit.js');
const { emailMarkdownPath, readCachedSnapshot, cachePath, SYNC_DIR, CACHE_DIR } = await import('./email/store.js');

const GRAPH = 'https://graph.microsoft.com/v1.0';
const DELTA = `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=SYNTHETIC`;
const STATE_FILE = path.join(WORKDIR, 'outlook_sync', 'sync_state.json');
const ATTACH_DIR = path.join(SYNC_DIR, 'attachments');

// --- Synthetic Graph ---------------------------------------------------------------------------------

/** Documented properties of the BASE microsoft.graph.attachment type. contentId/contentBytes are NOT among them. */
const BASE_ATTACHMENT_PROPS = new Set(['id', 'name', 'contentType', 'size', 'isInline', 'lastModifiedDateTime']);

interface Att {
  kind: 'file' | 'item' | 'reference';
  id: string;
  name: string;
  contentType: string;
  isInline?: boolean;
  contentId?: string | null;
  bytes?: Buffer;
}
interface Fx {
  id: string;
  conv: string;
  html: string;
  attachments: Att[];
  hasAttachments?: boolean;
  modified?: string;
}
interface Call { kind: 'list' | 'single'; url: string; select: string | null; attachmentId?: string }

let mailbox: Fx[] = [];
let deltaChanges: Fx[] = [];
let calls: Call[] = [];
let listedBytes = 0; // contentBytes returned by a LIST response (must stay 0)
let pageSize = 100;
const fault = { listStatus: 0, single: new Map<string, number>() };
const unhandled: string[] = [];

const ODATA_TYPE = { file: '#microsoft.graph.fileAttachment', item: '#microsoft.graph.itemAttachment', reference: '#microsoft.graph.referenceAttachment' } as const;

function attachmentResource(a: Att, mode: 'list' | 'single', select: string[] | null): Record<string, unknown> {
  const base = {
    '@odata.type': ODATA_TYPE[a.kind], id: a.id, name: a.name, contentType: a.contentType,
    size: a.bytes?.length ?? 2048, isInline: a.isInline ?? false,
  };
  if (mode === 'list' && select) {
    // $select projects the item; @odata.type is always present on polymorphic collections.
    return Object.fromEntries(Object.entries(base).filter(([k]) => k === '@odata.type' || select.includes(k)));
  }
  // Unprojected (a list without $select, or a single GET): the full derived resource.
  return a.kind === 'file'
    ? { ...base, ...(a.contentId === undefined ? {} : { contentId: a.contentId }), contentBytes: (a.bytes ?? Buffer.alloc(0)).toString('base64') }
    : base;
}

function attachmentsRoute(url: string): unknown {
  const u = new URL(url.startsWith('https://') ? url : `${GRAPH}${url}`);
  const m = u.pathname.match(/\/me\/messages\/([^/]+)\/attachments(?:\/([^/]+))?$/);
  if (!m) return undefined;
  const fx = [...mailbox, ...deltaChanges].find((x) => x.id === decodeURIComponent(m[1]));
  if (!fx) throw new GraphError('Graph request failed (404)', 404);
  const select = u.searchParams.get('$select');

  if (m[2] === undefined) {
    calls.push({ kind: 'list', url, select });
    if (fault.listStatus) throw new GraphError(`Graph request failed (${fault.listStatus})`, fault.listStatus);
    const props = select ? select.split(',').map((p) => p.trim()) : null;
    for (const p of props ?? []) {
      if (!BASE_ATTACHMENT_PROPS.has(p)) {
        throw new GraphError(`Graph request failed (400): Parsing OData Select and Expand failed: Could not find a property named '${p}' on type 'microsoft.graph.attachment'.`, 400);
      }
    }
    const offset = Number(u.searchParams.get('$skiptoken') ?? 0);
    const items = fx.attachments.slice(offset, offset + pageSize).map((a) => attachmentResource(a, 'list', props));
    listedBytes += items.filter((i) => 'contentBytes' in i).length;
    const more = offset + pageSize < fx.attachments.length;
    return {
      value: items,
      ...(more ? { '@odata.nextLink': `${GRAPH}/me/messages/${m[1]}/attachments?${select ? `$select=${select}&` : ''}$skiptoken=${offset + pageSize}` } : {}),
    };
  }

  const attId = decodeURIComponent(m[2]);
  calls.push({ kind: 'single', url, select, attachmentId: attId });
  const status = fault.single.get(attId);
  if (status) throw new GraphError(`Graph request failed (${status})`, status);
  const a = fx.attachments.find((x) => x.id === attId);
  if (!a) throw new GraphError('Graph request failed (404)', 404);
  return attachmentResource(a, 'single', null);
}

// Documented (message resource): `hasAttachments` "doesn't include inline attachments, so if a message contains only inline
// attachments, this property is false". sync_outlook only looks at attachments when it is true.
function wire(m: Fx) {
  return {
    id: m.id, conversationId: m.conv, parentFolderId: 'inbox-id', isRead: false, isDraft: false,
    receivedDateTime: '2026-12-01T09:00:00Z', lastModifiedDateTime: m.modified ?? '2026-12-01T10:00:00Z',
    subject: `Subject ${m.conv}`, from: { emailAddress: { name: 'Sarah', address: 'sarah@example.test' } },
    toRecipients: [], ccRecipients: [], hasAttachments: m.hasAttachments ?? m.attachments.some((a) => !a.isInline), bodyPreview: 'preview',
    body: { contentType: 'html', content: m.html },
  };
}

function route(url: string): unknown {
  const fromAttachments = attachmentsRoute(url);
  if (fromAttachments !== undefined) return fromAttachments;
  const u = decodeURIComponent(url);
  if (/^\/me\/mailFolders\/[a-z]+\?\$select=id$/.test(u)) return { id: `${u.split('/')[3].split('?')[0]}-id` };
  if (u.startsWith('/me?')) return { mail: 'owner@example.test', displayName: 'Owner' };
  if (u.includes('messages/delta') && (u.includes('deltatoken=latest') || u.includes('$select=id'))) return { value: [], '@odata.deltaLink': DELTA };
  if (u.startsWith('https://graph.microsoft.com/') && u.includes('$deltatoken=SYNTHETIC')) {
    return { value: deltaChanges.map(wire), '@odata.deltaLink': DELTA };
  }
  const conv = u.match(/conversationId eq '([^']+)'/);
  if (conv) return { value: mailbox.filter((m) => m.conv === conv[1]).map(wire) };
  if (u.startsWith('/me/mailFolders/inbox/messages?') || u.startsWith('/me/messages?')) return { value: mailbox.map(wire) };
  unhandled.push(u);
  return { value: [] };
}

// --- Fixtures and readers ----------------------------------------------------------------------------

const bytesOf = (tag: string) => Buffer.from(`synthetic-bytes:${tag}`);
const file = (id: string, name: string, extra: Partial<Att> = {}): Att =>
  ({ kind: 'file', id, name, contentType: 'application/pdf', bytes: bytesOf(id), contentId: null, ...extra });
const inlineImage = (id: string, contentId: string | null | undefined, name = `${id}.png`): Att =>
  ({ kind: 'file', id, name, contentType: 'image/png', isInline: true, contentId, bytes: bytesOf(id) });
const msg = (id: string, conv: string, attachments: Att[], html = `<p>Body of ${conv}</p>`, extra: Partial<Fx> = {}): Fx =>
  ({ id, conv, html, attachments, ...extra });

const listCalls = () => calls.filter((c) => c.kind === 'list');
const isBaseOnlySelect = (select: string | null) => select !== null && select.split(',').every((p) => BASE_ATTACHMENT_PROPS.has(p.trim()));
const singleCalls = () => calls.filter((c) => c.kind === 'single');
const mirror = (conv: string) => fs.readFileSync(emailMarkdownPath(conv), 'utf-8');
const snapshot = (conv: string) => readCachedSnapshot(conv)?.snapshot.messages[0];
const savedFiles = () => (fs.existsSync(ATTACH_DIR) ? fs.readdirSync(ATTACH_DIR).sort() : []);
const diskNameFor = (name: string) => savedFiles().find((f) => f.endsWith(`_${name}`));
const savedDisk = (name: string): string => {
  const disk = diskNameFor(name);
  expect(disk, `${name} should have been saved by the sync`).toBeDefined();
  return disk!;
};
const state = (): { deltaLink?: string; pending_conversations?: Record<string, unknown> } =>
  (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) : {});
let warn: ReturnType<typeof vi.spyOn>;

async function syncMailbox(messages: Fx[]) {
  mailbox = messages;
  await performSync();
  expect(unhandled).toEqual([]);
}

beforeEach(() => {
  // Fresh mailbox state per test: the mirror, snapshot cache, attachments and sync state live in WORKDIR.
  for (const dir of [SYNC_DIR, CACHE_DIR, path.join(WORKDIR, 'outlook_sync')]) fs.rmSync(dir, { recursive: true, force: true });
  mailbox = []; deltaChanges = []; calls = []; listedBytes = 0; pageSize = 100;
  fault.listStatus = 0; fault.single.clear(); unhandled.length = 0;
  classifyThread.mockClear();
  resetOutlookRateLimitForTests();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(OutlookClientFactory, 'getAccessToken').mockResolvedValue('synthetic-token');
  vi.spyOn(OutlookClientFactory, 'graphFetch').mockImplementation(async (url: string) => route(url) as never);
});

const listingFailureWarnings = () => warn.mock.calls.filter((c: unknown[]) => String(c[0]).includes('attachment listing failed'));

// --- Tests -------------------------------------------------------------------------------------------

describe('attachment metadata query', () => {
  it('asks Graph only for base attachment properties: no HTTP 400, and contentBytes is never listed', async () => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'report.pdf'), inlineImage('i1', '<logo@x>')], '<p>Hi</p><img src="cid:logo@x">')]);

    expect(listCalls().length).toBeGreaterThan(0);
    for (const c of listCalls()) {
      expect(c.select, 'the listing must carry a $select so bytes are not returned').not.toBeNull();
      for (const p of c.select!.split(',')) expect(BASE_ATTACHMENT_PROPS.has(p), `${p} is not a base attachment property`).toBe(true);
      expect(c.select).not.toMatch(/contentBytes|contentId/);
    }
    expect(listedBytes).toBe(0);
    expect(listingFailureWarnings()).toEqual([]);
  });
});

describe('file attachments', () => {
  it('saves the bytes under gmail_sync/attachments and links them from the mirror and the snapshot', async () => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'report.pdf')])]);

    const disk = diskNameFor('report.pdf');
    expect(disk).toBeDefined();
    expect(fs.readFileSync(path.join(WORKDIR, 'gmail_sync', 'attachments', disk!))).toEqual(bytesOf('a1'));
    expect(mirror('c1')).toContain(`**Attachments:**\n- [report.pdf](attachments/${disk})\n`);

    const m = snapshot('c1');
    expect(m?.attachments).toEqual([expect.objectContaining({
      filename: 'report.pdf', mimeType: 'application/pdf', sizeBytes: bytesOf('a1').length,
      savedPath: `gmail_sync/attachments/${disk}`, messageId: 'm1', attachmentId: 'a1',
    })]);
    // One byte download for the one real attachment: listing never fetched bytes.
    expect(singleCalls().map((c) => c.attachmentId)).toEqual(['a1']);
  });

  it('handles several attachments on one message, in order', async () => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'one.pdf'), file('a2', 'two.xlsx', { contentType: 'application/vnd.ms-excel' }), inlineImage('i1', 'sig1')], '<p>x</p><img src="cid:sig1">')]);

    expect(savedFiles().map((f) => f.replace(/^[^_]+_/, ''))).toEqual(['one.pdf', 'two.xlsx']);
    const text = mirror('c1');
    expect(text.indexOf('[one.pdf]')).toBeGreaterThan(-1);
    expect(text.indexOf('[two.xlsx]')).toBeGreaterThan(text.indexOf('[one.pdf]'));
    expect(snapshot('c1')?.attachments?.map((a) => a.filename)).toEqual(['one.pdf', 'two.xlsx']);
    expect(snapshot('c1')?.bodyHtml).toContain(`data:image/png;base64,${bytesOf('i1').toString('base64')}`);
    // Byte requests: the two files once (mirror pass; the snapshot pass finds them on disk) and the inline image once.
    // The cid path never fetches a non-candidate.
    expect(singleCalls().map((c) => c.attachmentId).sort()).toEqual(['a1', 'a2', 'i1']);
  });

  it('works when a file attachment has no content id', async () => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'plain.pdf', { contentId: null })])]);

    expect(diskNameFor('plain.pdf')).toBeDefined();
    expect(snapshot('c1')?.attachments?.map((a) => a.filename)).toEqual(['plain.pdf']);
    expect(listingFailureWarnings()).toEqual([]);
  });

  it('follows every page of the attachment listing, keeping the base-only $select on each page', async () => {
    pageSize = 2;
    await syncMailbox([msg('m1', 'c1', ['a', 'b', 'c', 'd', 'e'].map((n) => file(`a-${n}`, `${n}.pdf`)))]);

    expect(savedFiles().map((f) => f.replace(/^[^_]+_/, ''))).toEqual(['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf', 'e.pdf']);
    // Pagination is exercised by the mirror pass and the snapshot pass (3 pages each), never fewer.
    const pageUrls = listCalls().filter((c) => c.url.includes('$skiptoken'));
    expect(pageUrls.length).toBeGreaterThanOrEqual(2);
    for (const c of listCalls()) expect(isBaseOnlySelect(c.select), c.url).toBe(true);
    expect(listedBytes).toBe(0);
  });
});

describe('inline images', () => {
  // `hasAttachments` does not count inline attachments (see wire()), so every message below also carries a real
  // attachment, as it must in order to reach the attachment code at all.
  const withFile = (...atts: Att[]) => [file('a1', 'report.pdf'), ...atts];

  it('bakes cid: references into the cached HTML, resolving the content id from the attachment itself', async () => {
    await syncMailbox([msg('m1', 'c1', withFile(inlineImage('i1', '<logo123@example.test>'), inlineImage('i2', 'sig456')),
      '<p>Hi</p><img src="cid:logo123@example.test"><img src="cid:sig456">')]);

    const m = snapshot('c1');
    expect(m?.bodyHtml).toContain(`data:image/png;base64,${bytesOf('i1').toString('base64')}`);
    expect(m?.bodyHtml).toContain(`data:image/png;base64,${bytesOf('i2').toString('base64')}`);
    expect(m?.bodyHtml).not.toMatch(/cid:/);
    // Inlined images are not double-reported as ordinary attachments, in the snapshot, on disk or in the mirror.
    expect(m?.attachments?.map((a) => a.filename)).toEqual(['report.pdf']);
    expect(savedFiles().map((f) => f.replace(/^[^_]+_/, ''))).toEqual(['report.pdf']);
    expect(mirror('c1')).toContain('[report.pdf](attachments/');
    expect(mirror('c1')).not.toContain('i1.png');
    expect(singleCalls().map((c) => c.attachmentId).sort()).toEqual(['a1', 'i1', 'i2']); // one GET per inline image, none extra
    expect(listingFailureWarnings()).toEqual([]);
  });

  it('LIMIT (pre-existing, not changed here): an inline-only message is never looked at, so its cid: stays', async () => {
    // Graph reports hasAttachments:false for a message whose only attachments are inline images, and sync_outlook
    // gates on that flag. Widening the gate (e.g. also on `src="cid:"`) is a separate, owner-approved change.
    await syncMailbox([msg('m1', 'c1', [inlineImage('i1', 'logo1')], '<p>Hi</p><img src="cid:logo1">')]);

    expect(listCalls()).toEqual([]);
    expect(singleCalls()).toEqual([]);
    expect(snapshot('c1')?.bodyHtml).toContain('cid:logo1');
    expect(snapshot('c1')?.attachments).toBeUndefined();
  });

  it('the cid path fetches inline IMAGES only: a non-image inline attachment costs one download, not two', async () => {
    const embeddedPdf: Att = { ...file('p1', 'embedded.pdf'), isInline: true };
    await syncMailbox([msg('m1', 'c1', withFile(inlineImage('i1', 'logo1'), embeddedPdf), '<p>Hi</p><img src="cid:logo1">')]);

    expect(singleCalls().map((c) => c.attachmentId).sort()).toEqual(['a1', 'i1', 'p1']);
    expect(snapshot('c1')?.attachments?.map((a) => a.filename)).toEqual(['report.pdf', 'embedded.pdf']);
  });

  it('keeps an inline image that nothing references as an ordinary attachment', async () => {
    await syncMailbox([msg('m1', 'c1', withFile(inlineImage('i1', 'orphan1')), '<p>no image reference here</p>')]);

    expect(snapshot('c1')?.attachments?.map((a) => a.filename)).toEqual(['report.pdf', 'i1.png']);
    expect(mirror('c1')).not.toContain('i1.png'); // the mirror skips inline parts either way
  });

  it.each([null, undefined])('does not lose an inline image whose content id is %s: it stays reachable as an attachment', async (contentId) => {
    await syncMailbox([msg('m1', 'c1', withFile(inlineImage('i1', contentId)), '<p>x</p><img src="cid:whatever">')]);

    expect(snapshot('c1')?.bodyHtml).toContain('cid:whatever'); // nothing to match against
    expect(snapshot('c1')?.attachments?.map((a) => a.filename)).toEqual(['report.pdf', 'i1.png']);
  });

  it('survives a failed inline image download: the body is intact and the image is not lost', async () => {
    fault.single.set('i1', 500);
    await syncMailbox([msg('m1', 'c1', withFile(inlineImage('i1', 'logo1')), '<p>Body stays</p><img src="cid:logo1">')]);

    expect(snapshot('c1')?.bodyHtml).toContain('Body stays');
    expect(snapshot('c1')?.attachments?.map((a) => a.filename)).toEqual(['report.pdf', 'i1.png']);
    expect(mirror('c1')).toContain('Body stays');
  });
});

describe('non-file attachments and empty cases', () => {
  it('item and reference attachments do not break the message: no bytes, no broken mirror link, no 400', async () => {
    const item: Att = { kind: 'item', id: 'it1', name: 'Forwarded message', contentType: 'application/octet-stream' };
    const ref: Att = { kind: 'reference', id: 'rf1', name: 'Shared spec', contentType: 'text/plain' };
    await syncMailbox([msg('m1', 'c1', [item, ref, file('a1', 'real.pdf')])]);

    expect(savedFiles().map((f) => f.replace(/^[^_]+_/, ''))).toEqual(['real.pdf']);
    const text = mirror('c1');
    expect(text).toContain('[real.pdf](attachments/');
    expect(text).not.toContain('Forwarded message');
    expect(text).not.toContain('Shared spec');
    expect(snapshot('c1')?.attachments?.map((a) => a.filename)).toContain('real.pdf');
    expect(listingFailureWarnings()).toEqual([]);
  });

  it('a message without attachments makes no attachment request at all', async () => {
    await syncMailbox([msg('m1', 'c1', [])]);

    expect(listCalls()).toEqual([]);
    expect(singleCalls()).toEqual([]);
    expect(mirror('c1')).toContain('Body of c1');
    expect(snapshot('c1')?.attachments).toBeUndefined();
  });

  it('hasAttachments with an empty collection is not an error', async () => {
    await syncMailbox([msg('m1', 'c1', [], '<p>Body of c1</p>', { hasAttachments: true })]);

    expect(listCalls().length).toBeGreaterThan(0);
    expect(mirror('c1')).not.toContain('Attachments');
    expect(snapshot('c1')?.attachments).toBeUndefined();
    expect(listingFailureWarnings()).toEqual([]);
  });
});

describe('failures never cost the conversation', () => {
  it.each([400, 429, 500])('attachment listing failure (HTTP %i): body, snapshot and cursor are kept, nothing is queued for retry', async (status) => {
    fault.listStatus = status;
    await syncMailbox([msg('m1', 'c1', [file('a1', 'report.pdf')], '<p>Quarterly numbers inside</p>')]);

    expect(mirror('c1')).toContain('Quarterly numbers inside');
    expect(mirror('c1')).not.toContain('Attachments');
    expect(snapshot('c1')?.bodyHtml).toContain('Quarterly numbers inside');
    expect(snapshot('c1')?.attachments).toBeUndefined();
    expect(classifyThread).toHaveBeenCalledTimes(1);
    expect(state().deltaLink).toBe(DELTA);
    expect(Object.keys(state().pending_conversations ?? {})).toEqual([]);
    expect(listingFailureWarnings().length).toBeGreaterThan(0); // the failure is reported, not swallowed silently
  });

  it('one failed byte download loses neither the other attachments nor the message', async () => {
    fault.single.set('a2', 500);
    await syncMailbox([msg('m1', 'c1', [file('a1', 'good.pdf'), file('a2', 'bad.pdf')], '<p>Body stays</p>')]);

    expect(savedFiles().map((f) => f.replace(/^[^_]+_/, ''))).toEqual(['good.pdf']);
    const text = mirror('c1');
    expect(text).toContain('[good.pdf](attachments/');
    expect(text).not.toContain('bad.pdf');
    expect(text).toContain('Body stays');
    expect(snapshot('c1')).toBeDefined();
    expect(state().deltaLink).toBe(DELTA);
    expect(Object.keys(state().pending_conversations ?? {})).toEqual([]);
  });
});

describe('on-demand download', () => {
  it('re-downloads a missing attachment by id', async () => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'report.pdf')])]);
    const disk = savedDisk('report.pdf');
    const target = path.join(ATTACH_DIR, disk);
    fs.rmSync(target);

    const result = await downloadAttachment({ messageId: 'm1', savedPath: `gmail_sync/attachments/${disk}`, attachmentId: 'a1' });
    expect(result).toEqual({ ok: true });
    expect(fs.readFileSync(target)).toEqual(bytesOf('a1'));
  });

  it('falls back to the attachment listing when the stored id is stale', async () => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'report.pdf')])]);
    const disk = savedDisk('report.pdf');
    const target = path.join(ATTACH_DIR, disk);
    fs.rmSync(target);
    calls = [];

    const result = await downloadAttachment({ messageId: 'm1', savedPath: `gmail_sync/attachments/${disk}`, attachmentId: 'stale-id' });
    expect(result).toEqual({ ok: true });
    expect(fs.readFileSync(target)).toEqual(bytesOf('a1'));
    expect(listCalls().map((c) => isBaseOnlySelect(c.select))).toEqual([true]);
  });

  it('reports a download failure instead of throwing', async () => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'report.pdf')])]);
    const disk = savedDisk('report.pdf');
    fs.rmSync(path.join(ATTACH_DIR, disk));
    fault.single.set('a1', 500);
    fault.listStatus = 500;

    const result = await downloadAttachment({ messageId: 'm1', savedPath: `gmail_sync/attachments/${disk}`, attachmentId: 'a1' });
    expect(result.ok).toBe(false);
  });
});

describe('repeated sync cycles stay idempotent', () => {
  it('an unchanged replay rewrites nothing, re-downloads nothing, re-classifies nothing and keeps the cursor', async () => {
    const fixtures = [msg('m1', 'c1', [file('a1', 'report.pdf'), inlineImage('i1', 'logo1')], '<p>Hi</p><img src="cid:logo1">')];
    await syncMailbox(fixtures);
    const mdPath = emailMarkdownPath('c1');
    const frozen = new Date('2026-01-01T00:00:00Z');
    fs.utimesSync(mdPath, frozen, frozen);
    const before = { md: mirror('c1'), snap: JSON.stringify(readCachedSnapshot('c1')?.snapshot), singles: singleCalls().length };

    deltaChanges = fixtures.slice(); // Graph may replay a change that did not alter anything
    for (let cycle = 0; cycle < 3; cycle++) await performSync();

    expect(mirror('c1')).toBe(before.md);
    expect(fs.statSync(mdPath).mtime).toEqual(frozen);
    expect(JSON.stringify(readCachedSnapshot('c1')?.snapshot)).toBe(before.snap);
    expect(singleCalls().length).toBe(before.singles); // saved attachments are not downloaded again
    expect(classifyThread).toHaveBeenCalledTimes(1);
    expect(state().deltaLink).toBe(DELTA);
    expect(Object.keys(state().pending_conversations ?? {})).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});

describe('snapshots cached while the attachment listing was failing', () => {
  // The deployed release (parser version 3) cached every message-with-attachments WITHOUT its attachments and
  // considers that entry fresh: same fingerprint, same version. Bumping the version (store.ts) is what makes the next
  // visit rebuild it. Nothing eager happens: the cache is consulted only when a conversation is processed.
  const DEPLOYED_PARSER_VERSION = 3;
  const stampAsWrittenByDeployedRelease = (conv: string) => {
    const entry = readCachedSnapshot(conv)!;
    fs.writeFileSync(cachePath(conv), JSON.stringify({ ...entry, parserVersion: DEPLOYED_PARSER_VERSION }));
  };

  it('are rebuilt with their attachments on the next visit, without touching the cursor or other conversations', async () => {
    const fixtures = [msg('m1', 'c1', [file('a1', 'report.pdf')]), msg('m2', 'c2', [], '<p>Body of c2</p>')];
    fault.listStatus = 400; // what production did on every message with an attachment
    await syncMailbox(fixtures);
    fault.listStatus = 0;
    expect(snapshot('c1')?.attachments).toBeUndefined();
    stampAsWrittenByDeployedRelease('c1');
    stampAsWrittenByDeployedRelease('c2');
    classifyThread.mockClear();
    const cursorBefore = state().deltaLink;

    deltaChanges = [fixtures[0]!]; // only c1 is reported again; c2 is not visited at all
    await performSync();

    expect(snapshot('c1')?.attachments?.map((a) => a.filename)).toEqual(['report.pdf']);
    expect(mirror('c1')).toContain('[report.pdf](attachments/');
    expect(classifyThread).toHaveBeenCalledTimes(1); // the rebuild re-classifies the ONE visited conversation
    expect(readCachedSnapshot('c2')?.parserVersion).toBe(DEPLOYED_PARSER_VERSION); // untouched: no mailbox-wide rebuild
    expect(state().deltaLink).toBe(cursorBefore);
    expect(Object.keys(state().pending_conversations ?? {})).toEqual([]);
  });

  it('are reused as-is when the parser version already matches', async () => {
    const fixtures = [msg('m1', 'c1', [file('a1', 'report.pdf')])];
    fault.listStatus = 400;
    await syncMailbox(fixtures); // written by the CURRENT parser, so a matching version
    fault.listStatus = 0;
    classifyThread.mockClear();

    deltaChanges = fixtures.slice();
    await performSync();

    expect(snapshot('c1')?.attachments).toBeUndefined(); // cache hit: no rebuild, no classification
    expect(classifyThread).not.toHaveBeenCalled();
  });
});
