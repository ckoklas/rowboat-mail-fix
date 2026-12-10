import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Outlook attachments (2026-12-10). Production logged
//   Graph request failed (400): Parsing OData Select and Expand failed: Could not find a property named
//   'contentId' on type 'microsoft.graph.attachment'.
// because the attachment listing selected `contentId`, which only the derived fileAttachment type defines.
// Every message with an attachment lost its attachment listing (and inline images) as a result, and no
// test noticed: the existing Outlook fixtures all set hasAttachments:false.
//
// SIMULATED PROVIDER, NOT MICROSOFT GRAPH. The synthetic mailbox below sits at the HTTP boundary (`fetch`), so the
// real OutlookClientFactory.graphFetch (headers, 429 handling, error mapping), graphGetAllPages, performSync, the
// conversation fetch, the Markdown mirror, the snapshot parser and cache, attachment saving and on-demand download
// all run for real against a synthetic WORKDIR. Only the account's tokens (spied, as outlook-client-factory.test.ts
// does) and the AI classifier (returns a fixed verdict and counts calls) are replaced; no production authentication or
// endpoint override exists or is needed. The emulator is STRICT about the documented attachment resource shape, so
// the original query fails here exactly as it failed in production. It models what Microsoft documents; it cannot
// prove what the live service does (see docs/reliability-patches/H for the prepared, unexecuted live probe).
// All data is synthetic; nothing leaves the process.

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

let sync = await import('./sync_outlook.js');
let factory = await import('./outlook-client-factory.js');
let limiter = await import('./outlook-rate-limit.js');
const { emailMarkdownPath, readCachedSnapshot, cachePath, SYNC_DIR, CACHE_DIR } = await import('./email/store.js');

vi.setConfig({ testTimeout: 30_000 }); // some tests build 25 MiB attachments (about 33 MB of JSON each); a loaded machine needs the room

const GRAPH = 'https://graph.microsoft.com/v1.0';
const DELTA = `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=SYNTHETIC`;
const STATE_FILE = path.join(WORKDIR, 'outlook_sync', 'sync_state.json');
const ATTACH_DIR = path.join(SYNC_DIR, 'attachments');
/** Mirrors AUTO_ATTACHMENT_MAX_BYTES in sync_outlook.ts: the largest attachment the background sync fetches by itself. */
const AUTO_MAX = 25 * 1024 * 1024;
/** Mirrors INLINE_EMBED_MAX_BYTES in sync_outlook.ts: the largest inline image baked into the HTML body. */
const EMBED_MAX = 2 * 1024 * 1024;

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
  /** What Graph REPORTS as `size`, when it differs from the real length (it has been reported to). */
  reportedSize?: number;
  /** The raw `contentBytes` the single-attachment response carries: a string as is, null = property absent. */
  contentBytesOverride?: string | null;
}
interface Fx {
  id: string;
  conv: string;
  html: string;
  attachments: Att[];
  /** Graph computes this WITHOUT inline attachments; tests override it only to model odd responses. */
  hasAttachments?: boolean;
  bodyType?: 'html' | 'text';
  modified?: string;
  received?: string;
}
interface Call { kind: 'list' | 'single'; url: string; select: string | null; messageId: string; attachmentId?: string }

class HttpFault extends Error {
  constructor(readonly status: number, message: string, readonly headers: Record<string, string> = {}) { super(message); }
}
// A Retry-After beyond the in-request cap makes the real graphFetch fail through instead of sleeping.
const fail = (status: number) =>
  new HttpFault(status, status === 429 ? 'Too Many Requests' : `synthetic failure ${status}`, status === 429 ? { 'Retry-After': '3600' } : {});

let mailbox: Fx[] = [];
let deltaChanges: Fx[] = [];
let calls: Call[] = [];
let listedBytes = 0; // contentBytes returned by a LIST response (must stay 0)
let pageSize = 100;
let convFetches = 0; // conversation fetches: proves a replayed change was processed, not skipped
const fault = { listStatus: 0, listFor: new Map<string, number>(), single: new Map<string, number>(), conv: new Map<string, number>() };
const unhandled: string[] = [];

const ODATA_TYPE = { file: '#microsoft.graph.fileAttachment', item: '#microsoft.graph.itemAttachment', reference: '#microsoft.graph.referenceAttachment' } as const;

function attachmentResource(a: Att, mode: 'list' | 'single', select: string[] | null): Record<string, unknown> {
  const base = {
    '@odata.type': ODATA_TYPE[a.kind], id: a.id, name: a.name, contentType: a.contentType,
    size: a.reportedSize ?? a.bytes?.length ?? 2048, isInline: a.isInline ?? false,
  };
  if (mode === 'list' && select) {
    // $select projects the item; @odata.type is always present on polymorphic collections.
    return Object.fromEntries(Object.entries(base).filter(([k]) => k === '@odata.type' || select.includes(k)));
  }
  if (a.kind !== 'file') return base; // item/reference attachments carry neither contentId nor contentBytes
  // Unprojected (a list without $select, or a single GET): the full derived resource.
  const bytes = a.contentBytesOverride === undefined ? (a.bytes ?? Buffer.alloc(0)).toString('base64') : a.contentBytesOverride;
  return { ...base, ...(a.contentId === undefined ? {} : { contentId: a.contentId }), ...(bytes === null ? {} : { contentBytes: bytes }) };
}

function attachmentsRoute(url: string): unknown {
  const u = new URL(url);
  const m = u.pathname.match(/\/me\/messages\/([^/]+)\/attachments(?:\/([^/]+))?$/);
  if (!m) return undefined;
  const messageId = decodeURIComponent(m[1]!);
  const fx = [...mailbox, ...deltaChanges].find((x) => x.id === messageId);
  if (!fx) throw fail(404);
  const select = u.searchParams.get('$select');

  if (m[2] === undefined) {
    calls.push({ kind: 'list', url, select, messageId });
    const status = fault.listFor.get(messageId) ?? fault.listStatus;
    if (status) throw fail(status);
    const props = select ? select.split(',').map((p) => p.trim()) : null;
    for (const p of props ?? []) {
      if (!BASE_ATTACHMENT_PROPS.has(p)) {
        throw new HttpFault(400, `Parsing OData Select and Expand failed: Could not find a property named '${p}' on type 'microsoft.graph.attachment'.`);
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
  calls.push({ kind: 'single', url, select, messageId, attachmentId: attId });
  const status = fault.single.get(attId);
  if (status) throw fail(status);
  const a = fx.attachments.find((x) => x.id === attId);
  if (!a) throw fail(404);
  return attachmentResource(a, 'single', null);
}

// Documented (message resource): `hasAttachments` "doesn't include inline attachments, so if a message contains only inline
// attachments, this property is false".
function wire(m: Fx) {
  return {
    id: m.id, conversationId: m.conv, parentFolderId: 'inbox-id', isRead: false, isDraft: false,
    receivedDateTime: m.received ?? '2026-12-01T09:00:00Z', lastModifiedDateTime: m.modified ?? '2026-12-01T10:00:00Z',
    subject: `Subject ${m.conv}`, from: { emailAddress: { name: 'Sarah', address: 'sarah@example.test' } },
    toRecipients: [], ccRecipients: [], hasAttachments: m.hasAttachments ?? m.attachments.some((a) => !a.isInline), bodyPreview: 'preview',
    body: { contentType: m.bodyType ?? 'html', content: m.html },
  };
}

function route(url: string): unknown {
  const fromAttachments = attachmentsRoute(url);
  if (fromAttachments !== undefined) return fromAttachments;
  const u = decodeURIComponent(url.startsWith(GRAPH) ? url.slice(GRAPH.length) : url);
  if (/^\/me\/mailFolders\/[a-z]+\?\$select=id$/.test(u)) return { id: `${u.split('/')[3]!.split('?')[0]}-id` };
  if (u.startsWith('/me?')) return { mail: 'owner@example.test', displayName: 'Owner' };
  if (u.includes('messages/delta') && (u.includes('deltatoken=latest') || u.includes('$select=id'))) return { value: [], '@odata.deltaLink': DELTA };
  if (u.includes('$deltatoken=SYNTHETIC')) return { value: deltaChanges.map(wire), '@odata.deltaLink': DELTA };
  const conv = u.match(/conversationId eq '([^']+)'/);
  if (conv) {
    const status = fault.conv.get(conv[1]!);
    if (status) throw fail(status);
    convFetches++;
    return { value: mailbox.filter((m) => m.conv === conv[1]).map(wire) };
  }
  if (u.startsWith('/me/mailFolders/inbox/messages?') || u.startsWith('/me/messages?')) return { value: mailbox.map(wire) };
  unhandled.push(u);
  return { value: [] };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const graphWire = async (input: RequestInfo | URL): Promise<Response> => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  try {
    return json(200, route(url));
  } catch (err) {
    if (err instanceof HttpFault) return json(err.status, { error: { message: err.message } }, err.headers);
    throw err;
  }
};

// --- Fixtures and readers ----------------------------------------------------------------------------

const bytesOf = (tag: string) => Buffer.from(`synthetic-bytes:${tag}`);
const file = (id: string, name: string, extra: Partial<Att> = {}): Att =>
  ({ kind: 'file', id, name, contentType: 'application/pdf', bytes: bytesOf(id), contentId: null, ...extra });
const inlineImage = (id: string, contentId: string | null | undefined, extra: Partial<Att> = {}): Att =>
  ({ kind: 'file', id, name: `${id}.png`, contentType: 'image/png', isInline: true, contentId, bytes: bytesOf(id), ...extra });
const msg = (id: string, conv: string, attachments: Att[], html = `<p>Body of ${conv}</p>`, extra: Partial<Fx> = {}): Fx =>
  ({ id, conv, html, attachments, ...extra });
const img = (cid: string) => `<img src="cid:${cid}">`;
const dataUrl = (id: string) => `data:image/png;base64,${bytesOf(id).toString('base64')}`;

const listCalls = () => calls.filter((c) => c.kind === 'list');
const isBaseOnlySelect = (select: string | null) => select !== null && select.split(',').every((p) => BASE_ATTACHMENT_PROPS.has(p.trim()));
const singleCalls = () => calls.filter((c) => c.kind === 'single');
const singleIds = () => singleCalls().map((c) => c.attachmentId).sort();
const mirror = (conv: string) => fs.readFileSync(emailMarkdownPath(conv), 'utf-8');
const snapshotMessages = (conv: string) => readCachedSnapshot(conv)?.snapshot.messages ?? [];
const snapshot = (conv: string) => snapshotMessages(conv)[0];
const attachmentNames = (conv: string, index = 0) => snapshotMessages(conv)[index]?.attachments?.map((a) => a.filename);
const savedFiles = () => (fs.existsSync(ATTACH_DIR) ? fs.readdirSync(ATTACH_DIR).sort() : []);
const savedNames = () => savedFiles().map((f) => f.replace(/^[^_]+_/, '')).sort();
const diskNameFor = (name: string) => savedFiles().find((f) => f.endsWith(`_${name}`));
const savedDisk = (name: string): string => {
  const disk = diskNameFor(name);
  expect(disk, `${name} should have been saved by the sync`).toBeDefined();
  return disk!;
};
const state = (): { deltaLink?: string; pending_conversations?: Record<string, unknown> } =>
  (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) : {});
let warn: ReturnType<typeof vi.spyOn>;

const performSync = () => sync.performSync();
async function syncMailbox(messages: Fx[]) {
  mailbox = messages;
  await performSync();
  expect(unhandled).toEqual([]);
}
/** A process restart: every module-level variable (rate limiter, caches, in-flight state) is lost; WORKDIR survives. */
async function restart() {
  vi.resetModules();
  sync = await import('./sync_outlook.js');
  factory = await import('./outlook-client-factory.js');
  limiter = await import('./outlook-rate-limit.js');
  limiter.resetOutlookRateLimitForTests();
  vi.spyOn(factory.OutlookClientFactory, 'getAccessToken').mockResolvedValue('synthetic-token');
}

beforeEach(() => {
  // Fresh mailbox state per test: the mirror, snapshot cache, attachments and sync state live in WORKDIR.
  for (const dir of [SYNC_DIR, CACHE_DIR, path.join(WORKDIR, 'outlook_sync')]) fs.rmSync(dir, { recursive: true, force: true });
  mailbox = []; deltaChanges = []; calls = []; listedBytes = 0; pageSize = 100; convFetches = 0;
  fault.listStatus = 0; fault.listFor.clear(); fault.single.clear(); fault.conv.clear(); unhandled.length = 0;
  classifyThread.mockClear();
  limiter.resetOutlookRateLimitForTests();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(factory.OutlookClientFactory, 'getAccessToken').mockResolvedValue('synthetic-token');
  vi.stubGlobal('fetch', graphWire);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const listingFailureWarnings = () => warn.mock.calls.filter((c: unknown[]) => String(c[0]).includes('attachment listing failed'));

// --- Tests -------------------------------------------------------------------------------------------

describe('attachment metadata query', () => {
  it('asks Graph only for base attachment properties: no HTTP 400, and contentBytes is never listed', async () => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'report.pdf'), inlineImage('i1', '<logo@x>')], `<p>Hi</p>${img('logo@x')}`)]);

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

    const disk = savedDisk('report.pdf');
    expect(fs.readFileSync(path.join(ATTACH_DIR, disk))).toEqual(bytesOf('a1'));
    expect(mirror('c1')).toContain(`**Attachments:**\n- [report.pdf](attachments/${disk})\n`);
    expect(snapshot('c1')?.attachments).toEqual([expect.objectContaining({
      filename: 'report.pdf', mimeType: 'application/pdf', sizeBytes: bytesOf('a1').length,
      savedPath: `gmail_sync/attachments/${disk}`, messageId: 'm1', attachmentId: 'a1',
    })]);
    // One byte download for the one real attachment: listing never fetched bytes.
    expect(singleIds()).toEqual(['a1']);
  });

  it('handles several attachments on one message, in order', async () => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'one.pdf'), file('a2', 'two.xlsx', { contentType: 'application/vnd.ms-excel' }), inlineImage('i1', 'sig1')], `<p>x</p>${img('sig1')}`)]);

    expect(savedNames()).toEqual(['one.pdf', 'two.xlsx']);
    const text = mirror('c1');
    expect(text.indexOf('[one.pdf]')).toBeGreaterThan(-1);
    expect(text.indexOf('[two.xlsx]')).toBeGreaterThan(text.indexOf('[one.pdf]'));
    expect(attachmentNames('c1')).toEqual(['one.pdf', 'two.xlsx']);
    expect(snapshot('c1')?.bodyHtml).toContain(dataUrl('i1'));
    // The two files once (mirror pass; the snapshot pass finds them on disk) and the inline image once.
    expect(singleIds()).toEqual(['a1', 'a2', 'i1']);
  });

  it('works when a file attachment has no content id', async () => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'plain.pdf', { contentId: null })])]);

    expect(diskNameFor('plain.pdf')).toBeDefined();
    expect(attachmentNames('c1')).toEqual(['plain.pdf']);
    expect(listingFailureWarnings()).toEqual([]);
  });

  it('follows every page of the attachment listing, keeping the base-only $select on each page', async () => {
    pageSize = 2;
    await syncMailbox([msg('m1', 'c1', ['a', 'b', 'c', 'd', 'e'].map((n) => file(`a-${n}`, `${n}.pdf`)))]);

    expect(savedNames()).toEqual(['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf', 'e.pdf']);
    // Pagination is exercised by the mirror pass and the snapshot pass (3 pages each), never fewer.
    expect(listCalls().filter((c) => c.url.includes('$skiptoken')).length).toBeGreaterThanOrEqual(2);
    for (const c of listCalls()) expect(isBaseOnlySelect(c.select), c.url).toBe(true);
    expect(listedBytes).toBe(0);
  });
});

describe('inline images', () => {
  // A message that also carries a real attachment, so it reaches the attachment code through `hasAttachments` alone.
  const withFile = (...atts: Att[]) => [file('a1', 'report.pdf'), ...atts];

  it('bakes cid: references into the cached HTML, resolving the content id from the attachment itself', async () => {
    await syncMailbox([msg('m1', 'c1', withFile(inlineImage('i1', '<logo123@example.test>'), inlineImage('i2', 'sig456')),
      `<p>Hi</p>${img('logo123@example.test')}${img('sig456')}`)]);

    const m = snapshot('c1');
    expect(m?.bodyHtml).toContain(dataUrl('i1'));
    expect(m?.bodyHtml).toContain(dataUrl('i2'));
    expect(m?.bodyHtml).not.toMatch(/cid:/);
    // Embedded images are not double-reported as ordinary attachments, in the snapshot, on disk or in the mirror.
    expect(attachmentNames('c1')).toEqual(['report.pdf']);
    expect(savedNames()).toEqual(['report.pdf']);
    expect(mirror('c1')).toContain('[report.pdf](attachments/');
    expect(mirror('c1')).not.toContain('i1.png');
    expect(singleIds()).toEqual(['a1', 'i1', 'i2']); // one GET per inline image, none extra
    expect(listingFailureWarnings()).toEqual([]);
  });

  it('the cid path fetches inline IMAGES only: a non-image inline attachment costs one download, not two', async () => {
    const embeddedPdf: Att = { ...file('p1', 'embedded.pdf'), isInline: true };
    await syncMailbox([msg('m1', 'c1', withFile(inlineImage('i1', 'logo1'), embeddedPdf), `<p>Hi</p>${img('logo1')}`)]);

    expect(singleIds()).toEqual(['a1', 'i1', 'p1']);
    expect(attachmentNames('c1')).toEqual(['report.pdf', 'embedded.pdf']);
  });

  it('a non-image inline attachment that the HTML refers to is not baked in as an image: it stays an attachment', async () => {
    const pdf: Att = { ...file('p1', 'inline.pdf', { contentId: 'doc@x' }), isInline: true };
    await syncMailbox([msg('m1', 'c1', withFile(inlineImage('i1', 'logo1'), pdf), `<p>Hi</p>${img('logo1')}<embed src="cid:doc@x">`)]);

    expect(snapshot('c1')?.bodyHtml).toContain(dataUrl('i1'));
    expect(snapshot('c1')?.bodyHtml).not.toContain('data:application/pdf');
    expect(snapshot('c1')?.bodyHtml).toContain('cid:doc@x');
    expect(attachmentNames('c1')).toEqual(['report.pdf', 'inline.pdf']);
    expect(singleIds()).toEqual(['a1', 'i1', 'p1']);
  });

  it('keeps an inline image that nothing references as an ordinary attachment', async () => {
    await syncMailbox([msg('m1', 'c1', withFile(inlineImage('i1', 'orphan1')), '<p>no image reference here</p>')]);

    expect(attachmentNames('c1')).toEqual(['report.pdf', 'i1.png']);
    expect(mirror('c1')).not.toContain('i1.png'); // the mirror skips inline parts either way
  });

  it.each([null, undefined])('does not lose an inline image whose content id is %s: it stays reachable as an attachment', async (contentId) => {
    await syncMailbox([msg('m1', 'c1', withFile(inlineImage('i1', contentId)), `<p>x</p>${img('whatever')}`)]);

    expect(snapshot('c1')?.bodyHtml).toContain('cid:whatever'); // nothing to match against
    expect(attachmentNames('c1')).toEqual(['report.pdf', 'i1.png']);
  });
});

describe('inline-only messages (Graph hasAttachments is false for them)', () => {
  it('embeds the image: the message is looked at because its HTML refers to a cid:', async () => {
    const only = msg('m1', 'c1', [inlineImage('i1', '<logo1@x>')], `<p>Hi</p>${img('logo1@x')}`);
    expect(wire(only).hasAttachments).toBe(false); // the premise: Graph does not count inline attachments

    await syncMailbox([only]);

    expect(snapshot('c1')?.bodyHtml).toContain(dataUrl('i1'));
    expect(snapshot('c1')?.bodyHtml).not.toMatch(/cid:/);
    expect(snapshot('c1')?.attachments).toBeUndefined(); // embedded, so not an attachment
    expect(savedFiles()).toEqual([]);
    expect(mirror('c1')).toContain('Hi');
    // One listing and one byte download: the mirror pass skips inline parts and so does not list this message at all.
    expect(listCalls()).toHaveLength(1);
    expect(singleIds()).toEqual(['i1']);
    expect(listingFailureWarnings()).toEqual([]);
  });

  it('handles several inline images, with and without angle brackets around the content id', async () => {
    await syncMailbox([msg('m1', 'c1', [inlineImage('i1', '<a@x>'), inlineImage('i2', 'b@x'), inlineImage('i3', '<c@x>')],
      `<p>Hi</p>${img('a@x')}${img('b@x')}${img('c@x')}`)]);

    for (const id of ['i1', 'i2', 'i3']) expect(snapshot('c1')?.bodyHtml).toContain(dataUrl(id));
    expect(snapshot('c1')?.attachments).toBeUndefined();
    expect(singleIds()).toEqual(['i1', 'i2', 'i3']);
  });

  it('keeps a signature logo on every message of a reply chain: one listing and one download per message', async () => {
    const chain = [1, 2, 3, 4].map((n) => msg(`m${n}`, 'c1', [inlineImage(`logo${n}`, 'sig@corp')], `<p>Reply ${n}</p>${img('sig@corp')}`,
      { received: `2026-12-01T0${n}:00:00Z` }));
    await syncMailbox(chain);

    expect(snapshotMessages('c1')).toHaveLength(4);
    snapshotMessages('c1').forEach((m, i) => {
      expect(m.bodyHtml).toContain(dataUrl(`logo${i + 1}`));
      expect(m.attachments).toBeUndefined();
    });
    expect(listCalls()).toHaveLength(4);
    expect(singleIds()).toEqual(['logo1', 'logo2', 'logo3', 'logo4']);
  });

  it('a quoted cid: whose attachment is not on this message costs one listing and no download', async () => {
    await syncMailbox([msg('m1', 'c1', [], `<p>See below</p><blockquote>${img('older@x')}</blockquote>`)]);

    expect(listCalls()).toHaveLength(1);
    expect(singleCalls()).toEqual([]);
    expect(snapshot('c1')?.bodyHtml).toContain('cid:older@x');
    expect(snapshot('c1')?.attachments).toBeUndefined();
    expect(mirror('c1')).toContain('See below');
  });

  it('a listing failure on an inline-only message keeps the body and loses nothing else', async () => {
    fault.listStatus = 500;
    await syncMailbox([msg('m1', 'c1', [inlineImage('i1', 'logo1')], `<p>Body stays</p>${img('logo1')}`)]);

    expect(snapshot('c1')?.bodyHtml).toContain('Body stays');
    expect(mirror('c1')).toContain('Body stays');
    expect(state().deltaLink).toBe(DELTA);
    expect(Object.keys(state().pending_conversations ?? {})).toEqual([]);
    expect(listingFailureWarnings().length).toBeGreaterThan(0);
  });

  describe('ordinary messages cost no attachment request', () => {
    it.each([
      ['plain text', '<p>Just words</p>', 'html' as const],
      ['an external image', '<p>Hi</p><img src="https://images.example.test/banner.png">', 'html' as const],
      ['the word cid: in prose', '<p>Quote the cid: header as written</p>', 'html' as const],
      ['a data: image', '<p>Hi</p><img src="data:image/png;base64,AAAA">', 'html' as const],
      ['a text/plain body that mentions src="cid:x"', 'see src="cid:x" here', 'text' as const],
    ])('%s', async (_label, html, bodyType) => {
      await syncMailbox([msg('m1', 'c1', [], html, { bodyType })]);

      expect(listCalls()).toEqual([]);
      expect(singleCalls()).toEqual([]);
      expect(snapshot('c1')).toBeDefined();
    });
  });
});

describe('an inline image is excluded from the attachment list only when it was embedded', () => {
  // [label, what Graph returns, HTTP failure, requests for the image]: a response with nothing usable is not asked for twice
  const cases: Array<[string, Partial<Att>, number | null, number]> = [
    ['empty content bytes', { contentBytesOverride: '' }, null, 1],
    ['no content bytes at all', { contentBytesOverride: null }, null, 1],
    ['undecodable content bytes', { contentBytesOverride: '!!!!' }, null, 1],
    ['a failed download (HTTP 500)', {}, 500, 2],
  ];

  describe.each([
    ['inline-only message', false],
    ['message that also has a file', true],
  ])('%s', (_kind, withReport) => {
    const others = withReport ? ['report.pdf'] : [];
    const build = (inline: Att, html: string) => msg('m1', 'c1', withReport ? [file('a1', 'report.pdf'), inline] : [inline], html);

    it.each(cases)('%s: the body is intact, the image stays an attachment and nothing broken is saved', async (_label, override, status, requests) => {
      if (status) fault.single.set('i1', status);
      await syncMailbox([build(inlineImage('i1', 'logo1', override), `<p>Body stays</p>${img('logo1')}`)]);

      const m = snapshot('c1');
      expect(m?.bodyHtml).toContain('Body stays');
      expect(m?.bodyHtml).toContain('cid:logo1'); // not rewritten: nothing was embedded
      expect(attachmentNames('c1')).toEqual([...others, 'i1.png']); // not lost: it stays reachable
      expect(m?.attachments?.find((a) => a.filename === 'i1.png')).toMatchObject({ messageId: 'm1', attachmentId: 'i1' });
      expect(savedNames()).toEqual(others); // no empty or junk file under the image's name
      expect(singleIds()).toEqual([...(withReport ? ['a1'] : []), ...Array(requests).fill('i1')]);
      expect(mirror('c1')).toContain('Body stays');
      expect(state().deltaLink).toBe(DELTA);
      expect(Object.keys(state().pending_conversations ?? {})).toEqual([]);
    });
  });

  it('an image that was embedded is not listed, and one that was not is: both on the same message', async () => {
    fault.single.set('bad', 500);
    await syncMailbox([msg('m1', 'c1', [inlineImage('good', 'g@x'), inlineImage('bad', 'b@x')], `<p>Hi</p>${img('g@x')}${img('b@x')}`)]);

    expect(snapshot('c1')?.bodyHtml).toContain(dataUrl('good'));
    expect(snapshot('c1')?.bodyHtml).toContain('cid:b@x');
    expect(attachmentNames('c1')).toEqual(['bad.png']);
  });

  it('bytes that were fetched once are not requested again: an inline image nothing refers to is saved from the first response', async () => {
    // Content id does not match what the HTML refers to, so it cannot be embedded; it still has to be fetched to find that out.
    await syncMailbox([msg('m1', 'c1', [inlineImage('i1', 'other@x')], `<p>Hi</p>${img('logo1')}`)]);

    expect(attachmentNames('c1')).toEqual(['i1.png']);
    expect(fs.readFileSync(path.join(ATTACH_DIR, savedDisk('i1.png')))).toEqual(bytesOf('i1'));
    expect(singleIds()).toEqual(['i1']); // ONE request served both the embedding check and the save
  });

  it('a failed download is retried once by the save step, not more', async () => {
    fault.single.set('i1', 500);
    await syncMailbox([msg('m1', 'c1', [inlineImage('i1', 'logo1')], img('logo1'))]);

    expect(singleIds()).toEqual(['i1', 'i1']); // the embedding attempt and the save attempt
  });
});

describe('inline images above the embedding limit (2 MiB) stay attachments', () => {
  const html = `<p>Body stays</p>${img('big@x')}`;
  const isEmbedded = (conv: string, bytes: Buffer) => !!snapshot(conv)?.bodyHtml?.includes(`data:image/png;base64,${bytes.toString('base64')}`);

  it('an image exactly at the limit is embedded', async () => {
    const edge = Buffer.alloc(EMBED_MAX, 1);
    await syncMailbox([msg('m1', 'c1', [inlineImage('big', 'big@x', { bytes: edge })], html)]);

    expect(isEmbedded('c1', edge)).toBe(true);
    expect(snapshot('c1')?.attachments).toBeUndefined();
    expect(savedFiles()).toEqual([]);
  });

  it.each([
    ['inline-only message', false],
    ['message that also has a file', true],
  ])('one byte over the limit, %s: not embedded, listed with its metadata, one request, saved like any attachment', async (_kind, withReport) => {
    const big = Buffer.alloc(EMBED_MAX + 1, 2);
    const atts = [...(withReport ? [file('a1', 'report.pdf')] : []), inlineImage('big', 'big@x', { bytes: big })];
    await syncMailbox([msg('m1', 'c1', atts, html)]);

    const m = snapshot('c1');
    expect(m?.bodyHtml).toContain('Body stays');
    expect(m?.bodyHtml).toContain('cid:big@x'); // the reference is left as it was
    expect(m?.bodyHtml).not.toContain('data:image');
    expect(m?.bodyHtml?.length).toBeLessThan(1000); // the 2 MiB image is not in the cached body
    const entry = m?.attachments?.find((a) => a.filename === 'big.png');
    expect(entry).toMatchObject({ mimeType: 'image/png', sizeBytes: EMBED_MAX + 1, messageId: 'm1', attachmentId: 'big' });
    expect(singleIds()).toEqual([...(withReport ? ['a1'] : []), 'big']); // skipped by the embedding pass on its listed size, fetched once by the save pass
    expect(fs.readFileSync(path.join(WORKDIR, entry!.savedPath))).toEqual(big); // within the 25 MiB download limit: saved whole
  });

  it('is available for explicit retrieval when its file is gone', async () => {
    const big = Buffer.alloc(EMBED_MAX + 1, 3);
    await syncMailbox([msg('m1', 'c1', [inlineImage('big', 'big@x', { bytes: big })], html)]);
    const entry = snapshot('c1')!.attachments![0]!;
    fs.rmSync(path.join(WORKDIR, entry.savedPath));

    expect(await sync.downloadAttachment({ messageId: 'm1', savedPath: entry.savedPath, attachmentId: 'big' })).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(WORKDIR, entry.savedPath))).toEqual(big);
  });

  it('a size the listing under-reports is caught by the real length: fetched once, not embedded, saved from that response', async () => {
    const big = Buffer.alloc(EMBED_MAX + 1, 4);
    await syncMailbox([msg('m1', 'c1', [inlineImage('big', 'big@x', { bytes: big, reportedSize: 100 })], html)]);

    expect(snapshot('c1')?.bodyHtml).not.toContain('data:image');
    expect(snapshot('c1')?.bodyHtml).toContain('cid:big@x');
    expect(attachmentNames('c1')).toEqual(['big.png']);
    expect(singleIds()).toEqual(['big']); // the embedding pass fetched it; the save pass reused those bytes
    expect(fs.readFileSync(path.join(ATTACH_DIR, savedDisk('big.png')))).toEqual(big);
  });

  it('a small image and a large one on one message: the small one is embedded, the large one is listed', async () => {
    const big = Buffer.alloc(EMBED_MAX + 1, 5);
    await syncMailbox([msg('m1', 'c1', [inlineImage('small', 'small@x'), inlineImage('big', 'big@x', { bytes: big })], `<p>Hi</p>${img('small@x')}${img('big@x')}`)]);

    expect(snapshot('c1')?.bodyHtml).toContain(dataUrl('small'));
    expect(snapshot('c1')?.bodyHtml).toContain('cid:big@x');
    expect(attachmentNames('c1')).toEqual(['big.png']);
  });

  it('a search (which downloads nothing) does not fetch an image that is too large to embed, and still lists it', async () => {
    mailbox = [msg('m1', 'c1', [inlineImage('small', 'small@x'), inlineImage('big', 'big@x', { bytes: Buffer.alloc(EMBED_MAX + 1, 7) })],
      `<p>quarterly</p>${img('small@x')}${img('big@x')}`)];

    const result = await sync.searchThreads('quarterly');

    expect(result.error).toBeUndefined();
    const m = result.threads[0]?.messages[0];
    expect(m?.bodyHtml).toContain(dataUrl('small'));
    expect(m?.bodyHtml).toContain('cid:big@x');
    expect(m?.attachments?.map((a) => a.filename)).toEqual(['big.png']);
    expect(singleIds()).toEqual(['small']); // the large image costs no request on this path
    expect(savedFiles()).toEqual([]);
  });

  it('the limit only applies to embedding: the download limit is unchanged for the same image above 25 MiB', async () => {
    const huge = Buffer.alloc(AUTO_MAX + 1, 6);
    await syncMailbox([msg('m1', 'c1', [inlineImage('big', 'big@x', { bytes: huge })], html)]);

    expect(singleIds()).toEqual([]); // not fetched for embedding, and above the download limit as well
    expect(attachmentNames('c1')).toEqual(['big.png']);
    expect(savedFiles()).toEqual([]);
  });
});

describe('non-file attachments and empty cases', () => {
  it('item and reference attachments do not break the message: no bytes, no broken mirror link, no 400', async () => {
    const item: Att = { kind: 'item', id: 'it1', name: 'Forwarded message', contentType: 'application/octet-stream' };
    const ref: Att = { kind: 'reference', id: 'rf1', name: 'Shared spec', contentType: 'text/plain' };
    await syncMailbox([msg('m1', 'c1', [item, ref, file('a1', 'real.pdf')])]);

    expect(savedNames()).toEqual(['real.pdf']);
    const text = mirror('c1');
    expect(text).toContain('[real.pdf](attachments/');
    expect(text).not.toContain('Forwarded message');
    expect(text).not.toContain('Shared spec');
    expect(attachmentNames('c1')).toEqual(['Forwarded message', 'Shared spec', 'real.pdf']); // the metadata is kept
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

    expect(savedNames()).toEqual(['good.pdf']);
    const text = mirror('c1');
    expect(text).toContain('[good.pdf](attachments/');
    expect(text).not.toContain('bad.pdf');
    expect(text).toContain('Body stays');
    expect(attachmentNames('c1')).toEqual(['good.pdf', 'bad.pdf']); // metadata kept: the file is fetched on demand
    expect(state().deltaLink).toBe(DELTA);
    expect(Object.keys(state().pending_conversations ?? {})).toEqual([]);
  });
});

describe('resource safeguards for automatic downloads', () => {
  it('missing, empty and undecodable content is never written to disk', async () => {
    await syncMailbox([msg('m1', 'c1', [
      file('a1', 'empty.pdf', { contentBytesOverride: '' }),
      file('a2', 'missing.pdf', { contentBytesOverride: null }),
      file('a3', 'garbage.pdf', { contentBytesOverride: '!!!!' }),
      file('a4', 'good.pdf'),
    ])]);

    expect(savedNames()).toEqual(['good.pdf']);
    expect(attachmentNames('c1')).toEqual(['empty.pdf', 'missing.pdf', 'garbage.pdf', 'good.pdf']); // metadata is kept
  });

  it('an attachment above the automatic limit is listed but not downloaded; the on-demand download still works', async () => {
    const huge = Buffer.alloc(AUTO_MAX + 1, 7);
    await syncMailbox([msg('m1', 'c1', [file('big', 'archive.zip', { bytes: huge }), file('a1', 'small.pdf')])]);

    expect(singleIds()).toEqual(['a1']); // the big one was never requested
    expect(savedNames()).toEqual(['small.pdf']);
    const entry = snapshot('c1')?.attachments?.find((a) => a.filename === 'archive.zip');
    expect(entry).toMatchObject({ sizeBytes: AUTO_MAX + 1, messageId: 'm1', attachmentId: 'big' });
    expect(mirror('c1')).not.toContain('archive.zip');
    expect(mirror('c1')).toContain('Body of c1');

    const result = await sync.downloadAttachment({ messageId: 'm1', savedPath: entry!.savedPath, attachmentId: 'big' });
    expect(result).toEqual({ ok: true });
    expect(fs.statSync(path.join(WORKDIR, entry!.savedPath)).size).toBe(AUTO_MAX + 1);
  });

  it('an attachment exactly at the limit is downloaded', async () => {
    const edge = Buffer.alloc(AUTO_MAX, 3);
    await syncMailbox([msg('m1', 'c1', [file('edge', 'edge.bin', { bytes: edge })])]);

    expect(fs.statSync(path.join(ATTACH_DIR, savedDisk('edge.bin'))).size).toBe(AUTO_MAX);
  });

  it('trusts the bytes over a size the listing under-reports: nothing above the limit is written', async () => {
    const huge = Buffer.alloc(AUTO_MAX + 1, 9);
    await syncMailbox([msg('m1', 'c1', [file('big', 'claims-small.bin', { bytes: huge, reportedSize: 100 })])]);

    expect(singleIds()).toEqual(['big', 'big']); // the reported size let it through to the download (mirror pass and snapshot pass)…
    expect(savedFiles()).toEqual([]); // …and the real length kept it off the disk
    expect(snapshot('c1')?.attachments?.[0]).toMatchObject({ filename: 'claims-small.bin', sizeBytes: 100 }); // reported as Graph said
  });

  it('an inline image above the limit is not fetched or embedded and stays reachable', async () => {
    const huge = Buffer.alloc(AUTO_MAX + 1, 5);
    await syncMailbox([msg('m1', 'c1', [inlineImage('big', 'big@x', { bytes: huge })], `<p>Body stays</p>${img('big@x')}`)]);

    expect(singleIds()).toEqual([]); // the cid path skipped it on its listed size, and the save path did too
    expect(snapshot('c1')?.bodyHtml).toContain('Body stays');
    expect(snapshot('c1')?.bodyHtml).toContain('cid:big@x');
    expect(attachmentNames('c1')).toEqual(['big.png']);
  });

  it('an inline image whose real size exceeds the limit although the listing under-reports it is not embedded', async () => {
    const huge = Buffer.alloc(AUTO_MAX + 1, 6);
    await syncMailbox([msg('m1', 'c1', [inlineImage('big', 'big@x', { bytes: huge, reportedSize: 100 })], `<p>Body stays</p>${img('big@x')}`)]);

    expect(snapshot('c1')?.bodyHtml).toContain('cid:big@x'); // not baked in as a 33 MB data URL
    expect(snapshot('c1')?.bodyHtml).not.toContain('data:image');
    expect(attachmentNames('c1')).toEqual(['big.png']);
    expect(savedFiles()).toEqual([]);
    expect(singleIds()).toEqual(['big']); // fetched once (the embedding check), its bytes reused for the save decision
  });

  it('a write that fails half way leaves no file behind, and the next attempt downloads it whole', async () => {
    const realWrite = fs.writeFileSync.bind(fs);
    let broken = true;
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) => {
      if (broken && typeof target === 'string' && target.startsWith(ATTACH_DIR)) {
        realWrite(target, (data as Buffer).subarray(0, 5)); // a truncated write…
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); // …then the disk is full
      }
      return (realWrite as (...a: unknown[]) => void)(target, data, ...rest);
    }) as typeof fs.writeFileSync);

    const fx = msg('m1', 'c1', [file('a1', 'report.pdf')]);
    await syncMailbox([fx]);

    expect(savedFiles()).toEqual([]); // neither a truncated file nor a stray temporary one
    expect(attachmentNames('c1')).toEqual(['report.pdf']); // the metadata is kept
    expect(mirror('c1')).toContain('Body of c1');
    expect(state().deltaLink).toBe(DELTA);

    broken = false;
    fx.modified = '2026-12-02T10:00:00Z'; // Graph reports the conversation again
    deltaChanges = [fx];
    await performSync();

    expect(fs.readFileSync(path.join(ATTACH_DIR, savedDisk('report.pdf')))).toEqual(bytesOf('a1')); // whole, not truncated
    expect(savedFiles()).toHaveLength(1);
  });
});

describe('attachments that share a name on one message', () => {
  // The disk name is hash(messageId) + the cleaned file name. Two attachments of one message with the same name used to
  // share one file: the first download won and the other attachment was served its bytes (2026-12-10).
  const plainDisk = (messageId: string, name: string) => `${crypto.createHash('sha1').update(messageId).digest('hex').slice(0, 12)}_${name}`;
  const twins = () => [file('a1', 'image.png', { bytes: bytesOf('first') }), file('a2', 'image.png', { bytes: bytesOf('second') })];
  const pathsById = (conv: string): Record<string, string> => Object.fromEntries(snapshot(conv)!.attachments!.map((a) => [a.attachmentId ?? '', a.savedPath]));
  const onDisk = (savedPath: string) => fs.readFileSync(path.join(WORKDIR, savedPath));

  it('each attachment gets its own file with its own bytes, in the snapshot, on disk and in the mirror', async () => {
    await syncMailbox([msg('m1', 'c1', twins())]);

    const paths = pathsById('c1');
    expect(paths.a1).not.toBe(paths.a2);
    expect(onDisk(paths.a1!)).toEqual(bytesOf('first'));
    expect(onDisk(paths.a2!)).toEqual(bytesOf('second'));
    expect(savedFiles()).toHaveLength(2);
    expect(singleIds()).toEqual(['a1', 'a2']); // neither was skipped as "already saved"
    const links = [...mirror('c1').matchAll(/\[image\.png\]\(attachments\/([^)]+)\)/g)].map((m) => m[1]);
    expect(links).toEqual([path.basename(paths.a1!), path.basename(paths.a2!)]);
    expect(path.extname(paths.a1!)).toBe('.png'); // the extension survives, so the file still opens with the right program
  });

  it('does not depend on the order Graph lists them in', async () => {
    const fx = msg('m1', 'c1', twins());
    await syncMailbox([fx]);
    const first = pathsById('c1');

    // Same message, listed the other way round, with everything derived thrown away: the paths must come out the same.
    for (const dir of [SYNC_DIR, CACHE_DIR]) fs.rmSync(dir, { recursive: true, force: true });
    fx.attachments.reverse();
    fx.modified = '2026-12-02T10:00:00Z';
    deltaChanges = [fx];
    await performSync();

    expect(pathsById('c1')).toEqual(first);
    expect(onDisk(first.a1!)).toEqual(bytesOf('first'));
    expect(onDisk(first.a2!)).toEqual(bytesOf('second'));
    expect(savedFiles()).toHaveLength(2);
  });

  it('a name that is unique on its message keeps the exact path it always had, next to renamed twins', async () => {
    await syncMailbox([msg('m1', 'c1', [file('r1', 'report.pdf'), ...twins()])]);

    expect(pathsById('c1').r1).toBe(`gmail_sync/attachments/${plainDisk('m1', 'report.pdf')}`);
    expect(savedFiles()).toContain(plainDisk('m1', 'report.pdf'));
  });

  it('a file already under the old plain name is still used for a unique attachment, with no new request', async () => {
    fs.mkdirSync(ATTACH_DIR, { recursive: true });
    fs.writeFileSync(path.join(ATTACH_DIR, plainDisk('m1', 'report.pdf')), 'already here');
    await syncMailbox([msg('m1', 'c1', [file('a1', 'report.pdf')])]);

    expect(singleIds()).toEqual([]);
    expect(fs.readFileSync(path.join(ATTACH_DIR, plainDisk('m1', 'report.pdf')), 'utf-8')).toBe('already here');
  });

  it('a file an older build left under the shared plain name is served for neither twin', async () => {
    fs.mkdirSync(ATTACH_DIR, { recursive: true });
    fs.writeFileSync(path.join(ATTACH_DIR, plainDisk('m1', 'image.png')), 'first twin, written by the old naming');
    await syncMailbox([msg('m1', 'c1', twins())]);

    const paths = pathsById('c1');
    expect(onDisk(paths.a1!)).toEqual(bytesOf('first'));
    expect(onDisk(paths.a2!)).toEqual(bytesOf('second'));
    expect(Object.values(paths)).not.toContain(`gmail_sync/attachments/${plainDisk('m1', 'image.png')}`);
  });

  it('on-demand download returns each twin its own bytes, by id and when the stored id is stale', async () => {
    await syncMailbox([msg('m1', 'c1', twins())]);
    const paths = pathsById('c1');
    for (const p of Object.values(paths)) fs.rmSync(path.join(WORKDIR, p));

    expect(await sync.downloadAttachment({ messageId: 'm1', savedPath: paths.a2!, attachmentId: 'a2' })).toEqual({ ok: true });
    expect(onDisk(paths.a2!)).toEqual(bytesOf('second'));
    expect(fs.existsSync(path.join(WORKDIR, paths.a1!))).toBe(false); // downloading one twin does not create the other

    // The by-name fallback: the stale id is useless, and the listing identifies the twin by its own id-derived name.
    expect(await sync.downloadAttachment({ messageId: 'm1', savedPath: paths.a1!, attachmentId: 'stale-id' })).toEqual({ ok: true });
    expect(onDisk(paths.a1!)).toEqual(bytesOf('first'));
  });

  describe('an inline sibling with the same name (the names come from the whole listing at every call site)', () => {
    // A real "image.png" next to an inline "image.png" that nothing embeds: both are in the listing, so both get an id-derived name.
    const build = () => msg('m1', 'c1', [
      file('a1', 'image.png', { contentType: 'image/png', bytes: bytesOf('real') }),
      inlineImage('i1', 'unused@x', { name: 'image.png', bytes: bytesOf('inline') }),
    ], '<p>no image reference</p>');

    it('the Markdown mirror links the very file the snapshot refers to, and no second file is written', async () => {
      await syncMailbox([build()]);

      const real = snapshot('c1')!.attachments!.find((a) => a.attachmentId === 'a1')!;
      expect(mirror('c1')).toContain(`[image.png](attachments/${path.basename(real.savedPath)})`);
      expect(onDisk(real.savedPath)).toEqual(bytesOf('real'));
      expect(singleIds()).toEqual(['a1', 'i1']); // each attachment fetched once; the second pass found a1's file under the same name
      expect(savedFiles()).toHaveLength(2);
    });

    it('the by-name fallback of an on-demand download finds the real attachment among its same-named inline sibling', async () => {
      await syncMailbox([build()]);
      const real = snapshot('c1')!.attachments!.find((a) => a.attachmentId === 'a1')!;
      fs.rmSync(path.join(WORKDIR, real.savedPath));

      expect(await sync.downloadAttachment({ messageId: 'm1', savedPath: real.savedPath, attachmentId: 'stale-id' })).toEqual({ ok: true });
      expect(onDisk(real.savedPath)).toEqual(bytesOf('real'));
    });
  });

  it('an id that Graph lists twice is one attachment: a unique name keeps its old path', async () => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'report.pdf'), file('a1', 'report.pdf')])]);

    expect(new Set(snapshot('c1')!.attachments!.map((a) => a.savedPath))).toEqual(new Set([`gmail_sync/attachments/${plainDisk('m1', 'report.pdf')}`]));
    expect(savedFiles()).toEqual([plainDisk('m1', 'report.pdf')]);
  });

  it.each([
    ['names that differ only in case (a case-insensitive filesystem would merge them)', 'Report.pdf', 'report.PDF'],
    ['names that differ only in Unicode normalisation (macOS treats them as one)', 'caf\u00e9.pdf', 'cafe\u0301.pdf'],
    ['names that clean to the same name', 'a:b.pdf', 'ab.pdf'],
    ['long names whose first 100 characters agree', `${'x'.repeat(100)}-1.pdf`, `${'x'.repeat(100)}-2.pdf`],
  ])('%s do not share a file', async (_label, n1, n2) => {
    await syncMailbox([msg('m1', 'c1', [file('a1', n1, { bytes: bytesOf('one') }), file('a2', n2, { bytes: bytesOf('two') })])]);

    const paths = pathsById('c1');
    // The invariant that matters on macOS and Windows: no two paths are equal once case and Unicode form are ignored.
    expect(new Set(Object.values(paths).map((p) => p.normalize('NFC').toLowerCase())).size).toBe(2);
    expect(onDisk(paths.a1!)).toEqual(bytesOf('one'));
    expect(onDisk(paths.a2!)).toEqual(bytesOf('two'));
  });

  it('three attachments with one name get three files', async () => {
    await syncMailbox([msg('m1', 'c1', ['a1', 'a2', 'a3'].map((id) => file(id, 'scan.pdf', { bytes: bytesOf(`scan-${id}`) })))]);

    const paths = pathsById('c1');
    expect(new Set(Object.values(paths)).size).toBe(3);
    for (const id of ['a1', 'a2', 'a3']) expect(onDisk(paths[id]!)).toEqual(bytesOf(`scan-${id}`));
  });

  it('whether an inline image was embedded does not move where a same-named real attachment is saved', async () => {
    const html = `<p>Hi</p>${img('logo1')}`;
    const build = () => [inlineImage('i1', 'logo1', { name: 'image.png' }), file('a1', 'image.png', { contentType: 'image/png', bytes: bytesOf('real') })];

    await syncMailbox([msg('m1', 'c1', build(), html)]);
    const embeddedRun = pathsById('c1').a1;
    expect(snapshot('c1')?.bodyHtml).toContain(dataUrl('i1'));

    // Same message again, but now the image download fails, so the image stays an attachment next to the real one.
    for (const dir of [SYNC_DIR, CACHE_DIR]) fs.rmSync(dir, { recursive: true, force: true });
    fault.single.set('i1', 500);
    const fx = msg('m1', 'c1', build(), html, { modified: '2026-12-02T10:00:00Z' });
    deltaChanges = [fx];
    mailbox = [fx];
    await performSync();

    expect(pathsById('c1').a1).toBe(embeddedRun);
    expect(onDisk(embeddedRun!)).toEqual(bytesOf('real'));
  });
});

describe('bounded retries', () => {
  it('a download that keeps failing is attempted once per processing of the conversation, never in a loop', async () => {
    fault.single.set('a1', 500);
    const fx = msg('m1', 'c1', [file('a1', 'report.pdf')]);
    await syncMailbox([fx]);
    const afterFirst = singleCalls().length;
    expect(afterFirst).toBe(2); // the mirror pass and the snapshot pass

    deltaChanges = [fx]; // Graph replays the unchanged conversation: the cached snapshot short-circuits the second pass
    for (let cycle = 0; cycle < 3; cycle++) await performSync();

    expect(singleCalls().length - afterFirst).toBe(3); // one mirror-pass attempt per replay, nothing from the snapshot pass
    expect(Object.keys(state().pending_conversations ?? {})).toEqual([]);
  });
});

describe('on-demand download', () => {
  it('re-downloads a missing attachment by id', async () => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'report.pdf')])]);
    const disk = savedDisk('report.pdf');
    const target = path.join(ATTACH_DIR, disk);
    fs.rmSync(target);

    const result = await sync.downloadAttachment({ messageId: 'm1', savedPath: `gmail_sync/attachments/${disk}`, attachmentId: 'a1' });
    expect(result).toEqual({ ok: true });
    expect(fs.readFileSync(target)).toEqual(bytesOf('a1'));
  });

  it('falls back to the attachment listing when the stored id is stale', async () => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'report.pdf')])]);
    const disk = savedDisk('report.pdf');
    const target = path.join(ATTACH_DIR, disk);
    fs.rmSync(target);
    calls = [];

    const result = await sync.downloadAttachment({ messageId: 'm1', savedPath: `gmail_sync/attachments/${disk}`, attachmentId: 'stale-id' });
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

    const result = await sync.downloadAttachment({ messageId: 'm1', savedPath: `gmail_sync/attachments/${disk}`, attachmentId: 'a1' });
    expect(result.ok).toBe(false);
  });

  it.each(['', '!!!!'])('refuses to write an attachment whose content is %j and leaves nothing behind', async (junk) => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'report.pdf', { contentBytesOverride: junk })])]);
    const target = snapshot('c1')!.attachments![0]!.savedPath;

    const result = await sync.downloadAttachment({ messageId: 'm1', savedPath: target, attachmentId: 'a1' });
    expect(result.ok).toBe(false);
    expect(fs.existsSync(path.join(WORKDIR, target))).toBe(false);
    expect(savedFiles()).toEqual([]);
  });

  it('is not subject to the automatic limit and does not truncate', async () => {
    const huge = Buffer.alloc(AUTO_MAX + 7, 1);
    await syncMailbox([msg('m1', 'c1', [file('big', 'archive.zip', { bytes: huge })])]);
    const entry = snapshot('c1')!.attachments![0]!;

    expect(await sync.downloadAttachment({ messageId: 'm1', savedPath: entry.savedPath, attachmentId: 'big' })).toEqual({ ok: true });
    expect(fs.statSync(path.join(WORKDIR, entry.savedPath)).size).toBe(AUTO_MAX + 7);
    expect(savedFiles().filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('repeated sync cycles stay idempotent', () => {
  it('an unchanged replay rewrites nothing, re-downloads nothing, re-classifies nothing and keeps the cursor', async () => {
    const fixtures = [
      msg('m1', 'c1', [file('a1', 'report.pdf'), inlineImage('i1', 'logo1')], `<p>Hi</p>${img('logo1')}`),
      msg('m2', 'c2', [inlineImage('i2', 'logo2')], `<p>Inline only</p>${img('logo2')}`),
    ];
    await syncMailbox(fixtures);
    const frozen = new Date('2026-01-01T00:00:00Z');
    for (const c of ['c1', 'c2']) fs.utimesSync(emailMarkdownPath(c), frozen, frozen);
    const before = {
      md: ['c1', 'c2'].map(mirror), snap: ['c1', 'c2'].map((c) => JSON.stringify(readCachedSnapshot(c)?.snapshot)),
      singles: singleCalls().length, classified: classifyThread.mock.calls.length,
    };

    const fetchedBefore = convFetches;
    deltaChanges = fixtures.slice(); // Graph may replay a change that did not alter anything
    for (let cycle = 0; cycle < 3; cycle++) await performSync();

    expect(convFetches - fetchedBefore).toBe(2 * 3); // both conversations were really processed on every replay
    expect(['c1', 'c2'].map(mirror)).toEqual(before.md);
    for (const c of ['c1', 'c2']) expect(fs.statSync(emailMarkdownPath(c)).mtime).toEqual(frozen);
    expect(['c1', 'c2'].map((c) => JSON.stringify(readCachedSnapshot(c)?.snapshot))).toEqual(before.snap);
    expect(singleCalls().length).toBe(before.singles); // saved attachments and embedded images are not downloaded again
    expect(classifyThread).toHaveBeenCalledTimes(before.classified);
    expect(state().deltaLink).toBe(DELTA);
    expect(Object.keys(state().pending_conversations ?? {})).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});

describe('conversations cached while the attachment listing was failing (no parser-version bump)', () => {
  // The shared SNAPSHOT_PARSER_VERSION is deliberately NOT bumped: it is read by Gmail too, and a bump would make every
  // cached snapshot of both providers rebuild, and re-run AI classification, on its next visit. A snapshot cached while
  // the listing was failing therefore stays as it is until Graph reports a change to that conversation.
  // The entries are stamped with the parser version the DEPLOYED release writes (3). If the shared constant were raised, they
  // would no longer count as fresh and the tests below would fail: that is what pins "no bump".
  const DEPLOYED_PARSER_VERSION = 3;
  const stampAsWrittenByDeployedRelease = (conv: string) => {
    const entry = readCachedSnapshot(conv)!;
    fs.writeFileSync(cachePath(conv), JSON.stringify({ ...entry, parserVersion: DEPLOYED_PARSER_VERSION }));
  };
  const cachedWhileFailing = async () => {
    const m1 = msg('m1', 'c1', [file('a1', 'report.pdf')], '<p>Quarterly</p>');
    const m2 = msg('m2', 'c2', [], '<p>Body of c2</p>');
    fault.listStatus = 400; // what the deployed release did on every message with an attachment
    await syncMailbox([m1, m2]);
    fault.listStatus = 0;
    expect(snapshot('c1')?.attachments).toBeUndefined();
    stampAsWrittenByDeployedRelease('c1');
    stampAsWrittenByDeployedRelease('c2');
    classifyThread.mockClear();
    return { m1, m2 };
  };

  it('a replay without a change repairs the mirror (it has no cache) but does not rebuild the snapshot or classify again', async () => {
    const { m1 } = await cachedWhileFailing();
    const before = fs.readFileSync(cachePath('c1'), 'utf-8');

    deltaChanges = [m1]; // replayed, unchanged
    await performSync();

    expect(fs.readFileSync(cachePath('c1'), 'utf-8')).toBe(before); // snapshot: same fingerprint, same parser version
    expect(classifyThread).not.toHaveBeenCalled();
    expect(mirror('c1')).toContain('[report.pdf](attachments/'); // mirror: rebuilt from Graph on every processing
    expect(diskNameFor('report.pdf')).toBeDefined();
  });

  it('get their attachments in the snapshot the next time Graph reports a change, and only that conversation is rebuilt', async () => {
    const { m1 } = await cachedWhileFailing();
    const neighbour = fs.readFileSync(cachePath('c2'), 'utf-8');

    m1.modified = '2026-12-02T10:00:00Z'; // a read-state change, a flag, a move: any change moves lastModifiedDateTime
    deltaChanges = [m1];
    await performSync();

    expect(attachmentNames('c1')).toEqual(['report.pdf']);
    expect(mirror('c1')).toContain('[report.pdf](attachments/');
    expect(fs.existsSync(path.join(ATTACH_DIR, savedDisk('report.pdf')))).toBe(true);
    expect(classifyThread).toHaveBeenCalledTimes(1); // the changed conversation, once
    expect(fs.readFileSync(cachePath('c2'), 'utf-8')).toBe(neighbour); // untouched
    expect(state().deltaLink).toBe(DELTA);
    expect(Object.keys(state().pending_conversations ?? {})).toEqual([]);
  });

  it('a new reply in the conversation repairs the earlier message too', async () => {
    const { m1 } = await cachedWhileFailing();
    const reply = msg('m3', 'c1', [file('a3', 'second.pdf')], '<p>Reply</p>', { received: '2026-12-02T09:00:00Z' });

    mailbox = [m1, reply, mailbox[1]!];
    deltaChanges = [reply];
    await performSync();

    expect(attachmentNames('c1', 0)).toEqual(['report.pdf']);
    expect(attachmentNames('c1', 1)).toEqual(['second.pdf']);
  });
});

// --- A simulated corporate mailbox, end to end --------------------------------------------------------
//
// One synthetic account with the shapes a real corporate mailbox mixes, driven through the real sync: first sync, a
// restart with unchanged replays, a change, and a recovery. Every assertion is about what the sync produced on disk
// (mirror, snapshot cache, attachments) and what it asked of the (simulated) provider.

describe('simulated corporate mailbox: first sync, restart, replay, change and recovery', () => {
  const T = (n: number) => `2026-12-01T0${n}:00:00Z`;
  const CONVERSATIONS = ['t-plain', 't-sig', 't-docs', 't-mixed', 't-fwd', 't-broken', 't-many', 't-big', 't-flaky'];
  const buildAccount = (): Fx[] => [
    // t-plain: an ordinary two-message conversation
    msg('p1', 't-plain', [], '<p>Lunch on Friday?</p>', { received: T(1) }),
    msg('p2', 't-plain', [], '<p>Yes, noon.</p>', { received: T(2) }),
    // t-sig: a reply chain where every message carries the signature logo (inline-only, hasAttachments=false)
    ...[1, 2, 3].map((n) => msg(`s${n}`, 't-sig', [inlineImage(`logo${n}`, 'sig@corp')], `<p>Chain ${n}</p>${img('sig@corp')}`, { received: T(n) })),
    // t-docs: regular files
    msg('d1', 't-docs', [file('d1-pdf', 'contract.pdf'), file('d1-xls', 'terms.xlsx', { contentType: 'application/vnd.ms-excel' })], '<p>Contract attached</p>'),
    // t-mixed: a pasted screenshot plus a real file
    msg('x1', 't-mixed', [inlineImage('shot', 'shot@x'), file('x1-pdf', 'report.pdf')], `<p>See screenshot</p>${img('shot@x')}`),
    // t-fwd: item and reference attachments next to a file
    msg('f1', 't-fwd', [{ kind: 'item', id: 'f1-item', name: 'Original message', contentType: 'application/octet-stream' },
      { kind: 'reference', id: 'f1-ref', name: 'Shared spec', contentType: 'text/plain' }, file('f1-doc', 'notes.docx')], '<p>FYI</p>'),
    // t-broken: missing, empty and malformed bytes
    msg('b1', 't-broken', [file('b1-empty', 'empty.pdf', { contentBytesOverride: '' }), file('b1-null', 'none.pdf', { contentBytesOverride: null }),
      file('b1-junk', 'junk.pdf', { contentBytesOverride: '!!!!' }), file('b1-ok', 'ok.pdf')], '<p>Odd attachments</p>'),
    // t-many: more attachments than one listing page
    msg('y1', 't-many', Array.from({ length: 7 }, (_, n) => file(`y1-${n}`, `part-${n}.pdf`)), '<p>Seven parts</p>'),
    // t-big: an attachment above the automatic limit next to a small one
    msg('z1', 't-big', [file('z1-zip', 'archive.zip', { bytes: Buffer.alloc(AUTO_MAX + 1, 2) }), file('z1-txt', 'cover.txt')], '<p>Big file</p>'),
    // t-flaky: its attachment listing is failing at first
    msg('k1', 't-flaky', [file('k1-pdf', 'flaky.pdf')], '<p>Flaky listing</p>'),
  ];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-10T12:00:00Z'));
    pageSize = 3;
  });

  it('syncs the whole account', async () => {
    fault.listFor.set('k1', 500);
    await syncMailbox(buildAccount());

    // every conversation was mirrored, snapshotted and classified once; nothing is queued, the cursor is stored
    for (const c of CONVERSATIONS) {
      expect(fs.existsSync(emailMarkdownPath(c)), `${c} mirror`).toBe(true);
      expect(readCachedSnapshot(c), `${c} snapshot`).toBeDefined();
    }
    expect(classifyThread).toHaveBeenCalledTimes(CONVERSATIONS.length);
    expect(state().deltaLink).toBe(DELTA);
    expect(Object.keys(state().pending_conversations ?? {})).toEqual([]);

    // t-sig: three signature logos embedded, none listed, none saved
    expect(snapshotMessages('t-sig').map((m) => m.attachments)).toEqual([undefined, undefined, undefined]);
    snapshotMessages('t-sig').forEach((m, i) => expect(m.bodyHtml).toContain(dataUrl(`logo${i + 1}`)));
    // files, pagination, item/reference attachments, broken bytes and the oversize attachment
    expect(attachmentNames('t-docs')).toEqual(['contract.pdf', 'terms.xlsx']);
    expect(attachmentNames('t-many')).toHaveLength(7);
    expect(attachmentNames('t-fwd')).toEqual(['Original message', 'Shared spec', 'notes.docx']);
    expect(attachmentNames('t-broken')).toEqual(['empty.pdf', 'none.pdf', 'junk.pdf', 'ok.pdf']);
    expect(attachmentNames('t-big')).toEqual(['archive.zip', 'cover.txt']);
    expect(singleIds()).not.toContain('z1-zip'); // never requested
    // t-mixed: the screenshot is embedded, the PDF is an attachment
    expect(snapshot('t-mixed')?.bodyHtml).toContain(dataUrl('shot'));
    expect(attachmentNames('t-mixed')).toEqual(['report.pdf']);
    // t-flaky: the listing failed, the body and the mirror survived
    expect(snapshot('t-flaky')?.attachments).toBeUndefined();
    expect(mirror('t-flaky')).toContain('Flaky listing');

    expect(savedNames()).toEqual([
      'contract.pdf', 'cover.txt', 'notes.docx', 'ok.pdf', ...Array.from({ length: 7 }, (_, n) => `part-${n}.pdf`), 'report.pdf', 'terms.xlsx',
    ].sort());
    expect(listedBytes).toBe(0);
    expect(unhandled).toEqual([]);
  });

  it('survives a restart and unchanged replays, then repairs exactly what changed', async () => {
    fault.listFor.set('k1', 500);
    const account = buildAccount();
    await syncMailbox(account);
    const classified = classifyThread.mock.calls.length;
    const frozen = new Date('2026-01-01T00:00:00Z');
    for (const c of CONVERSATIONS) fs.utimesSync(emailMarkdownPath(c), frozen, frozen);
    const before = new Map(CONVERSATIONS.map((c) => [c, { md: mirror(c), snap: fs.readFileSync(cachePath(c), 'utf-8') }]));
    const files = savedFiles();

    await restart(); // process restart: all in-memory state is lost
    calls = [];
    deltaChanges = account.slice(); // Graph replays every message
    for (let cycle = 0; cycle < 2; cycle++) {
      vi.setSystemTime(Date.now() + 30_000);
      await performSync();
    }

    for (const c of CONVERSATIONS) {
      expect(mirror(c), c).toBe(before.get(c)!.md);
      expect(fs.statSync(emailMarkdownPath(c)).mtime, c).toEqual(frozen);
      expect(fs.readFileSync(cachePath(c), 'utf-8'), c).toBe(before.get(c)!.snap);
    }
    expect(savedFiles()).toEqual(files);
    // The only downloads are for attachments that never reach the disk, retried once per replay: the three unusable ones of
    // t-broken and the item/reference attachments of t-fwd (a single GET each returns no bytes; pre-existing, cheap, not
    // changed). The oversize file is not requested, nor is anything that was saved or embedded.
    expect(singleIds()).toEqual(Array(2).fill(['b1-empty', 'b1-junk', 'b1-null', 'f1-item', 'f1-ref']).flat().sort());
    expect(classifyThread).toHaveBeenCalledTimes(classified);
    expect(state().deltaLink).toBe(DELTA);
    expect(unhandled).toEqual([]);

    // the provider recovers; Graph reports the flaky conversation (a read-state change) and a new signature reply
    fault.listFor.clear();
    const flaky = account.find((m) => m.id === 'k1')!;
    flaky.modified = '2026-12-02T10:00:00Z';
    const s4 = msg('s4', 't-sig', [inlineImage('logo4', 'sig@corp')], `<p>Chain 4</p>${img('sig@corp')}`, { received: T(4) });
    mailbox = [...account, s4];
    deltaChanges = [flaky, s4];
    vi.setSystemTime(Date.now() + 30_000);
    await performSync();

    expect(attachmentNames('t-flaky')).toEqual(['flaky.pdf']);
    expect(snapshotMessages('t-sig')).toHaveLength(4);
    expect(snapshotMessages('t-sig')[3]?.bodyHtml).toContain(dataUrl('logo4'));
    expect(classifyThread).toHaveBeenCalledTimes(classified + 2); // exactly the two changed conversations
    for (const c of CONVERSATIONS.filter((x) => x !== 't-flaky' && x !== 't-sig')) {
      expect(fs.readFileSync(cachePath(c), 'utf-8'), `${c} untouched`).toBe(before.get(c)!.snap);
    }
  });

  it('recovers a conversation whose fetch failed, with its attachments, once the provider works again', async () => {
    fault.conv.set('t-docs', 503);
    await syncMailbox(buildAccount());

    expect(fs.existsSync(emailMarkdownPath('t-docs'))).toBe(false);
    expect(Object.keys(state().pending_conversations ?? {})).toEqual(['t-docs']);
    expect(state().deltaLink).toBe(DELTA); // the cursor moved on: the failure is recorded, not skipped
    expect(savedNames()).not.toContain('contract.pdf');

    fault.conv.clear();
    deltaChanges = [];
    vi.setSystemTime(Date.now() + 2 * 60_000); // the first retry backoff elapses
    await performSync();

    expect(attachmentNames('t-docs')).toEqual(['contract.pdf', 'terms.xlsx']);
    expect(savedNames()).toEqual(expect.arrayContaining(['contract.pdf', 'terms.xlsx']));
    expect(mirror('t-docs')).toContain('[contract.pdf](attachments/');
    expect(state().pending_conversations).toBeUndefined();
  });
});

describe('malformed base64 content never becomes a file', () => {
  // Buffer.from(text, 'base64') skips what it does not understand and decodes a truncated tail, so a damaged response used to be
  // saved as a complete-looking file with the wrong bytes (2026-12-10).
  const raw = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + 11) % 256));
  const standard = (n: number) => raw(n).toString('base64'); // 30 bytes: no padding, 31: "==", 32: "="
  const special = Buffer.from([0xfb, 0xff, 0xfe, 0xfa, 0xfc]); // its base64 uses '+' and '/'

  const accepted: Array<[string, string, Buffer]> = [
    ['padded (no padding needed)', standard(30), raw(30)],
    ['padded with ==', standard(31), raw(31)],
    ['padded with =', standard(32), raw(32)],
    ['not padded', standard(31).replace(/=+$/, ''), raw(31)],
    ['wrapped in MIME-style lines', standard(90).replace(/(.{76})/g, '$1\r\n'), raw(90)],
    ['using + and /', special.toString('base64'), special],
    ['ending in bits that are not zero (they carry no data: QR== is the same byte as QQ==)', 'QR==', Buffer.from('A')],
  ];
  const rejected: Array<[string, string]> = [
    ['a stray character inside', `${standard(31).slice(0, 10)}!${standard(31).slice(10)}`],
    ['the URL-safe alphabet', special.toString('base64url')],
    ['a one-character tail (truncated mid group)', standard(30).slice(0, -3)],
    ['padding that does not complete the group', standard(31).replace(/=+$/, '=')],
    ['excess padding', `${standard(32)}=`],
    ['two encoded values joined', standard(31) + standard(31)],
    ['a space inside (only CR and LF are line breaks)', `${standard(30).slice(0, 10)} ${standard(30).slice(10)}`],
    ['a data URL', `data:application/pdf;base64,${standard(30)}`],
    ['an error page', '<html><body>Service Unavailable</body></html>'],
    ['padding only', '=='],
    ['whitespace only', ' \r\n '],
  ];

  it.each(accepted)('accepts content that is %s, byte for byte', async (_label, contentBytes, expected) => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'doc.bin', { bytes: expected, contentBytesOverride: contentBytes })])]);

    expect(fs.readFileSync(path.join(ATTACH_DIR, savedDisk('doc.bin')))).toEqual(expected);
  });

  it.each(rejected)('rejects content with %s: nothing is saved, by the sync or on demand, and the metadata is kept', async (_label, contentBytes) => {
    await syncMailbox([msg('m1', 'c1', [file('a1', 'doc.bin', { contentBytesOverride: contentBytes }), file('a2', 'good.pdf')], '<p>Body stays</p>')]);

    expect(savedNames()).toEqual(['good.pdf']); // no file under the damaged one's name, and no temporary file either
    expect(mirror('c1')).toContain('Body stays');
    expect(mirror('c1')).not.toContain('doc.bin');
    const entry = snapshot('c1')?.attachments?.find((a) => a.filename === 'doc.bin');
    expect(entry).toMatchObject({ attachmentId: 'a1', messageId: 'm1' });

    const result = await sync.downloadAttachment({ messageId: 'm1', savedPath: entry!.savedPath, attachmentId: 'a1' });
    expect(result).toEqual({ ok: false, error: 'Attachment had no usable data.' });
    expect(fs.existsSync(path.join(WORKDIR, entry!.savedPath))).toBe(false);
    expect(savedNames()).toEqual(['good.pdf']);
  });

  it('a damaged inline image is not embedded: the body keeps the cid: reference and the image stays an attachment', async () => {
    await syncMailbox([msg('m1', 'c1', [inlineImage('i1', 'logo1', { contentBytesOverride: `${standard(31).slice(0, 10)}!${standard(31).slice(10)}` })], `<p>Body stays</p>${img('logo1')}`)]);

    expect(snapshot('c1')?.bodyHtml).toContain('cid:logo1');
    expect(snapshot('c1')?.bodyHtml).not.toContain('data:image');
    expect(attachmentNames('c1')).toEqual(['i1.png']);
    expect(savedFiles()).toEqual([]);
    expect(singleIds()).toEqual(['i1']); // the response was fetched once and reused for the save decision
  });

  it('an intact inline image that is not padded is still embedded', async () => {
    const png = raw(31);
    await syncMailbox([msg('m1', 'c1', [inlineImage('i1', 'logo1', { bytes: png, contentBytesOverride: standard(31).replace(/=+$/, '') })], img('logo1'))]);

    expect(snapshot('c1')?.bodyHtml).toContain('data:image/png;base64,');
    expect(snapshot('c1')?.bodyHtml).not.toContain('cid:');
  });
});
