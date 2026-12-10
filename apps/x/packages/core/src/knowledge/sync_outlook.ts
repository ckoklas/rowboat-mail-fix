import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { WorkDir } from '../config/config.js';
import { getMaxEmails } from '../config/gmail_sync_config.js';
import { OutlookClientFactory, GraphError } from './outlook-client-factory.js';
import { outlookCooldownInfo, outlookQuotaTight, outlookRateLimitCooldownMs } from './outlook-rate-limit.js';
import { serviceLogger, type ServiceRunContext } from '../services/service_logger.js';
import { limitEventItems } from './limit_event_items.js';
import { formatTimestampForModel } from '@x/shared/dist/time.js';
import { classifyThread, classifierPausedUntil, shouldStopRetryingDeferred } from './classify_thread.js';
import {
    SYNC_DIR,
    CACHE_DIR,
    SNAPSHOT_PARSER_VERSION,
    type EmailThreadSnapshot,
    type SyncedThread,
    readCachedSnapshot,
    writeCachedSnapshot,
    deleteCachedSnapshot,
    readSearchSnapshot,
    writeSearchSnapshot,
    mirrorThreadReadState,
    mirrorThreadDraft,
    stampClassificationFrontmatter,
    notifyNewEmailThreads,
    publishEmailSyncEvent,
    emailMarkdownPath,
    cleanFilename,
    normalizeBody,
    htmlToMarkdownBody,
    plainTextBody,
    stripQuotedReplyText,
    sanitizeReplyBody,
    parseAddressList,
    textToHtml,
} from './email/store.js';
import { writeEmailMarkdownIfChanged } from './email/markdown_mirror.js';
import type {
    EmailProvider,
    ThreadActionResult,
    SendReplyOptions,
    SendReplyResult,
    SaveDraftOptions,
    SaveDraftResult,
    DownloadAttachmentResult,
    SearchResult,
    EmailConnectionStatus,
} from './email/provider.js';
import { searchSentContacts, warmSentContacts } from './outlook_sent_contacts.js';

// Outlook / Microsoft 365 mail backend. Mirrors sync_gmail.ts: a 30s poll
// loop keeps the shared snapshot cache (inbox_lists/) and markdown mirror
// (gmail_sync/ — the generic email artifact dir) in step with the mailbox via
// Microsoft Graph. Threads are Graph "conversations": Graph has no
// first-class thread fetch, so snapshots are built by grouping messages on
// conversationId and fetching each conversation with a $filter query.

// Configuration
const SYNC_INTERVAL_MS = 30 * 1000;
const REQUIRED_SCOPE = 'https://graph.microsoft.com/Mail.ReadWrite';
const RECENT_BACKFILL_INTERVAL_MS = 15 * 60 * 1000;
const STATE_DIR = path.join(WorkDir, 'outlook_sync');
const STATE_FILE = path.join(STATE_DIR, 'sync_state.json');
const ATTACHMENTS_DIR = path.join(SYNC_DIR, 'attachments');
const LOOKBACK_DAYS = 7;
// Graph rejects simple attachment POSTs above ~3 MB; larger files go through
// an upload session with chunked PUTs.
const SIMPLE_ATTACHMENT_MAX_BYTES = 3 * 1024 * 1024;
const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024 - (4 * 1024 * 1024) % 327680; // multiple of 320 KiB

// --- Graph wire types (only the fields we select) ---

interface GraphEmailAddress {
    name?: string;
    address?: string;
}

interface GraphRecipient {
    emailAddress?: GraphEmailAddress;
}

interface GraphItemBody {
    contentType?: 'text' | 'html';
    content?: string;
}

interface GraphMessage {
    id?: string;
    conversationId?: string;
    parentFolderId?: string;
    isRead?: boolean;
    isDraft?: boolean;
    receivedDateTime?: string;
    lastModifiedDateTime?: string;
    subject?: string;
    from?: GraphRecipient;
    toRecipients?: GraphRecipient[];
    ccRecipients?: GraphRecipient[];
    internetMessageId?: string;
    hasAttachments?: boolean;
    body?: GraphItemBody;
    /** Plain-text preview of the body — what Outlook's own list rows show. */
    bodyPreview?: string;
    webLink?: string;
    '@removed'?: { reason?: string };
}

interface GraphAttachment {
    '@odata.type'?: string;
    id?: string;
    name?: string;
    contentType?: string;
    size?: number;
    isInline?: boolean;
    contentId?: string;
    contentBytes?: string;
}

interface GraphListResponse<T> {
    value?: T[];
    '@odata.nextLink'?: string;
    '@odata.deltaLink'?: string;
}

const MESSAGE_SELECT = 'id,conversationId,parentFolderId,isRead,isDraft,receivedDateTime,lastModifiedDateTime,subject,from,toRecipients,ccRecipients,internetMessageId,hasAttachments,body,bodyPreview,webLink';
const LIST_SELECT = 'id,conversationId,parentFolderId,isRead,isDraft,receivedDateTime,lastModifiedDateTime,subject';
const HTML_BODY_PREFER = 'outlook.body-content-type="html"';

// --- Wake Signal for Immediate Sync Trigger ---
let wakeResolve: (() => void) | null = null;

export function triggerSync(): void {
    if (wakeResolve) {
        console.log('[Outlook] Triggered - waking up immediately');
        wakeResolve();
        wakeResolve = null;
    }
}

function interruptibleSleep(ms: number): Promise<void> {
    return new Promise(resolve => {
        const timeout = setTimeout(() => {
            wakeResolve = null;
            resolve();
        }, ms);
        wakeResolve = () => {
            clearTimeout(timeout);
            resolve();
        };
    });
}

// --- Helpers ---

function shortHash(value: string): string {
    return crypto.createHash('sha1').update(value).digest('hex').slice(0, 12);
}

function formatAddress(r: GraphRecipient | undefined): string {
    const name = r?.emailAddress?.name?.trim();
    const address = r?.emailAddress?.address?.trim();
    if (!address) return name || '';
    // `Name <email>` — the RFC 2822 shape the composer's parseAddressList and
    // the contact indexers expect.
    return name && name !== address ? `${name} <${address}>` : address;
}

function formatAddressList(rs: GraphRecipient[] | undefined): string | undefined {
    const formatted = (rs ?? []).map(formatAddress).filter(Boolean);
    return formatted.length > 0 ? formatted.join(', ') : undefined;
}

function toGraphRecipients(header: string | undefined): GraphRecipient[] {
    if (!header?.trim()) return [];
    return parseAddressList(header).map(({ name, email }) => ({
        emailAddress: { address: email, ...(name ? { name } : {}) },
    }));
}

/** Escape a value for a Graph $filter string literal (single quotes double). */
function filterLiteral(value: string): string {
    return value.replace(/'/g, "''");
}

async function graphGetAllPages<T>(firstUrl: string, headers?: Record<string, string>): Promise<T[]> {
    const out: T[] = [];
    let url: string | undefined = firstUrl;
    while (url) {
        const page: GraphListResponse<T> = await OutlookClientFactory.graphFetch<GraphListResponse<T>>(url, { headers });
        out.push(...(page.value ?? []));
        url = page['@odata.nextLink'];
    }
    return out;
}

// Well-known folder ids, resolved once per process. Used to drop junk/deleted
// messages client-side — Graph cannot $filter on "not in folder".
let folderIdsPromise: Promise<Record<string, string>> | null = null;

function getFolderIds(): Promise<Record<string, string>> {
    if (!folderIdsPromise) {
        folderIdsPromise = (async () => {
            const names = ['inbox', 'archive', 'deleteditems', 'junkemail', 'drafts', 'sentitems'];
            const out: Record<string, string> = {};
            for (const name of names) {
                try {
                    const folder = await OutlookClientFactory.graphFetch<{ id?: string }>(`/me/mailFolders/${name}?$select=id`);
                    if (folder?.id) out[name] = folder.id;
                } catch (err) {
                    // Not all mailboxes expose every well-known folder (archive
                    // is missing until first used); tolerate gaps.
                    console.warn(`[Outlook] folder id lookup failed for ${name}:`, err);
                }
            }
            return out;
        })().catch((err) => {
            folderIdsPromise = null;
            throw err;
        });
    }
    return folderIdsPromise;
}

async function excludedFolderIds(): Promise<Set<string>> {
    const folders = await getFolderIds();
    return new Set([folders.deleteditems, folders.junkemail].filter(Boolean));
}

/**
 * Fetch every message of a conversation (all folders) with full bodies,
 * excluding junk/deleted, sorted oldest-first. Graph rejects $orderby combined
 * with a conversationId $filter, so sorting happens client-side.
 */
async function fetchConversationMessages(conversationId: string): Promise<GraphMessage[]> {
    const filter = encodeURIComponent(`conversationId eq '${filterLiteral(conversationId)}'`);
    const messages = await graphGetAllPages<GraphMessage>(
        `/me/messages?$filter=${filter}&$top=100&$select=${MESSAGE_SELECT}`,
        { Prefer: HTML_BODY_PREFER },
    );
    const excluded = await excludedFolderIds();
    return messages
        .filter((m) => !m.parentFolderId || !excluded.has(m.parentFolderId))
        .sort((a, b) => Date.parse(a.receivedDateTime ?? '') - Date.parse(b.receivedDateTime ?? ''));
}

// --- Attachments ---

function attachmentDiskName(messageId: string, name: string): string {
    // Graph immutable ids run to 140+ characters — hash them so the filename
    // stays well under path limits. The full id lives on the attachment record.
    return `${shortHash(messageId)}_${cleanFilename(name || 'attachment')}`;
}

/**
 * Disk name of every attachment of one message, by attachment id (2026-12-10). A name that is unique within the message
 * is exactly attachmentDiskName, so every existing path stays valid. Two attachments of one message with the same name
 * used to share one file: the first download won and each `existsSync` check then served its bytes for the other
 * attachment. Every member of such a group now gets a suffix derived from its own attachment id; none keeps the plain
 * name, so the result does not depend on the order Graph lists them in. Names are compared case-insensitively and
 * Unicode-normalised, which also keeps a case-insensitive filesystem (macOS, Windows) from merging "Report.pdf" and
 * "report.PDF". The ids are Graph's own; no new persistent field is involved.
 */
function attachmentDiskNames(messageId: string, attachments: GraphAttachment[]): Map<string, string> {
    const groups = new Map<string, Array<{ id: string; plain: string }>>();
    for (const att of attachments) {
        if (!att.id || !att.name) continue;
        const plain = attachmentDiskName(messageId, att.name);
        const key = plain.normalize('NFC').toLowerCase();
        groups.set(key, [...(groups.get(key) ?? []), { id: att.id, plain }]);
    }
    const names = new Map<string, string>();
    for (const group of groups.values()) {
        // Distinct ids, not entries: an id listed twice (a repeated page) is still one attachment and keeps its plain name.
        const shared = new Set(group.map((member) => member.id)).size > 1;
        for (const { id, plain } of group) {
            const ext = path.extname(plain);
            names.set(id, shared ? `${plain.slice(0, plain.length - ext.length)}_${shortHash(id)}${ext}` : plain);
        }
    }
    return names;
}

/**
 * Base-type properties only (2026-12-10). `contentId` is defined on the derived fileAttachment type, not on
 * microsoft.graph.attachment, so selecting it on this collection is rejected with HTTP 400 ("Could not find a
 * property named 'contentId' on type 'microsoft.graph.attachment'") and every message with an attachment lost its
 * attachment listing. The $select stays so `contentBytes` (also file-only) is never returned for the whole list;
 * the content id of an inline image comes from the single-attachment response instead (see fetchAttachment).
 * The qualified `microsoft.graph.fileAttachment/contentId` form is not documented for this endpoint, so it is not used.
 */
const ATTACHMENT_LIST_SELECT = 'id,name,contentType,size,isInline';

async function listAttachmentMetadata(messageId: string): Promise<GraphAttachment[]> {
    return graphGetAllPages<GraphAttachment>(
        `/me/messages/${encodeURIComponent(messageId)}/attachments?$select=${ATTACHMENT_LIST_SELECT}`,
    );
}

/** One attachment in full: a file attachment carries `contentBytes` and `contentId`; item/reference attachments carry neither. */
async function fetchAttachment(messageId: string, attachmentId: string): Promise<GraphAttachment | null> {
    const att = await OutlookClientFactory.graphFetch<GraphAttachment>(
        `/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    );
    return att ?? null;
}

async function fetchAttachmentBytes(messageId: string, attachmentId: string): Promise<string | null> {
    return (await fetchAttachment(messageId, attachmentId))?.contentBytes ?? null;
}

/**
 * Largest attachment the background sync fetches by itself (2026-12-10). The attachment listing used to fail for every
 * message, so no attachment was ever downloaded in production; fixing it starts automatic downloads for the first time.
 * Exchange Online lets an administrator raise a message to 150 MB, and a download holds the base64 JSON, its string and
 * the decoded buffer in memory at once. Bigger files stay in the snapshot as metadata and are fetched on demand
 * (downloadAttachment is not limited). The limit is applied to the listed size and to the decoded length: graphFetch has
 * already read and parsed the whole response by then, so it does not bound the response itself. It does not apply to Gmail.
 */
const AUTO_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

/** Graph's `size` is advisory (it has been reported to differ from the real length), so it only avoids a request. */
const exceedsAutoLimit = (size: number | undefined): boolean => typeof size === 'number' && size > AUTO_ATTACHMENT_MAX_BYTES;

/**
 * Decoded attachment content, or null when the response carries nothing usable (missing, empty, malformed, too big).
 * Buffer.from(text, 'base64') never fails (2026-12-10): it skips characters outside the alphabet and decodes a truncated
 * tail, so a damaged response would be saved as a file that looks complete. The text is therefore checked first. It has to
 * be standard base64, padded or not (CR and LF are ignored, as in MIME): nothing outside the alphabet, padding that
 * completes the last group, and no one-character tail. The unused bits of the last character carry no data, so they are
 * not checked. Truncation exactly at a group boundary cannot be detected from the text; `size` is the only other signal.
 */
function decodeAttachment(contentBytes: string | null | undefined, maxBytes = Infinity): Buffer | null {
    if (typeof contentBytes !== 'string') return null;
    const text = contentBytes.replace(/[\r\n]+/g, '');
    const body = text.replace(/={1,2}$/, '');
    if (body.length === 0 || body.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(body)) return null;
    if (text.length > body.length && text.length % 4 !== 0) return null;
    const bytes = Buffer.from(body, 'base64');
    return bytes.length <= maxBytes ? bytes : null;
}

/**
 * Write-then-rename (same pattern as writeEmailMarkdownIfChanged): a full disk or a crash mid-write must not leave a
 * truncated file under the final name, because every caller treats "the file exists" as "the download is complete".
 */
function writeAttachmentFile(filePath: string, bytes: Buffer): void {
    const tmp = `${filePath}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(tmp, bytes);
        fs.renameSync(tmp, filePath);
    } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
    }
}

async function saveAttachmentToDisk(messageId: string, att: GraphAttachment, diskName: string | undefined): Promise<string | null> {
    if (!att.id || !att.name || !diskName) return null;
    const filePath = path.join(ATTACHMENTS_DIR, diskName);
    if (fs.existsSync(filePath)) return diskName;
    if (exceedsAutoLimit(att.size)) {
        console.log(`[Outlook] Not downloading attachment ${diskName} automatically (${att.size} bytes); it is fetched on demand.`);
        return null;
    }
    try {
        // The inline-image pass of the snapshot may already hold the bytes: do not request them twice.
        const encoded = att.contentBytes !== undefined ? att.contentBytes : await fetchAttachmentBytes(messageId, att.id);
        const bytes = decodeAttachment(encoded, AUTO_ATTACHMENT_MAX_BYTES);
        if (!bytes) return null;
        writeAttachmentFile(filePath, bytes);
        console.log(`[Outlook] Saved attachment: ${diskName}`);
        return diskName;
    } catch (err) {
        console.error(`[Outlook] Error saving attachment ${att.name}:`, err);
        return null;
    }
}

/**
 * Largest inline image baked into the HTML body as a data URL (2026-12-10). The data URL is stored in the cached snapshot and
 * travels with every render of the message, so embedding is bounded far below AUTO_ATTACHMENT_MAX_BYTES. A bigger image is not
 * an error: it is not embedded, stays in the attachment list with its metadata, follows the ordinary download rules for a
 * listed attachment, and is fetched on demand when it was not downloaded.
 */
const INLINE_EMBED_MAX_BYTES = 2 * 1024 * 1024;
const exceedsEmbedLimit = (size: number | undefined): boolean => typeof size === 'number' && size > INLINE_EMBED_MAX_BYTES;

/** Substitute `cid:` references in the HTML body with data URLs. */
function inlineCidImages(html: string, inlineAtts: Array<{ contentId: string; contentType: string; bytes: string }>): string {
    let rewritten = html;
    for (const att of inlineAtts) {
        // Graph often wraps contentId in angle brackets (`<f_abc@xyz>`) while
        // the HTML references `cid:f_abc@xyz` — strip them or the substitution
        // never matches.
        const cid = att.contentId.replace(/^<|>$/g, '').trim();
        const escaped = cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        rewritten = rewritten.replace(new RegExp(`cid:${escaped}`, 'gi'), `data:${att.contentType};base64,${att.bytes}`);
    }
    return rewritten;
}

// --- Snapshot building ---

/** Opaque freshness token for a conversation — the Outlook stand-in for Gmail's historyId. */
function conversationFingerprint(messages: GraphMessage[]): string {
    return shortHash(messages.map((m) => `${m.id}:${m.lastModifiedDateTime}`).join('|'));
}

interface ParsedConversation {
    snapshot: EmailThreadSnapshot;
    fingerprint: string;
}

/**
 * Parse a conversation's messages into a snapshot WITHOUT AI classification or
 * caching — the shared core of buildAndCacheSnapshot, also used by search.
 * Returns null when there are no visible (non-draft) messages. When
 * `downloadAttachments` is set, real attachments are also saved to disk (the
 * background sync does this; search builds snapshots lazily instead).
 */
async function parseConversationSnapshot(
    conversationId: string,
    messages: GraphMessage[],
    opts: { downloadAttachments?: boolean } = {},
): Promise<ParsedConversation | null> {
    if (messages.length === 0) return null;

    const cached = readCachedSnapshot(conversationId);
    const heightCarryover = new Map<string, number>();
    if (cached) {
        for (const m of cached.snapshot.messages) {
            if (m.id && typeof m.bodyHeight === 'number') heightCarryover.set(m.id, m.bodyHeight);
        }
    }

    const parsed: EmailThreadSnapshot['messages'] = [];
    const drafts: Array<{ body: string }> = [];
    for (const msg of messages) {
        const isHtml = msg.body?.contentType !== 'text';
        const rawContent = msg.body?.content ?? '';
        const bodyMd = normalizeBody(isHtml ? htmlToMarkdownBody(rawContent) : plainTextBody(rawContent));

        if (msg.isDraft) {
            drafts.push({ body: bodyMd });
            continue;
        }

        let bodyHtml = isHtml && rawContent ? rawContent : undefined;
        let attachments: NonNullable<EmailThreadSnapshot['messages'][number]['attachments']> = [];
        // Graph's `hasAttachments` does not count inline attachments, so a message whose only attachments are inline
        // images reports false (2026-12-10). A `cid:` image reference in the HTML is the other signal that there is
        // something to resolve; a message with neither costs no attachment request.
        const hasCidImages = !!bodyHtml && /src\s*=\s*["']?cid:/i.test(bodyHtml);
        if ((msg.hasAttachments || hasCidImages) && msg.id) {
            try {
                const metadata = await listAttachmentMetadata(msg.id);
                // Names come from the whole listing, so an embedded image cannot change where another attachment is saved.
                const diskNames = attachmentDiskNames(msg.id, metadata);

                // The cid checks below must run against the pre-inlining HTML —
                // once inlineCidImages rewrites `cid:` refs to data: URIs there
                // is nothing left to match, and inlined images would be
                // double-reported as regular attachments.
                const originalHtml = bodyHtml;
                // Inline images that were actually baked into the HTML: only these are left out of the attachment list.
                const embedded = new Set<string>();

                // Inline images referenced via cid: get baked into the HTML.
                if (originalHtml && hasCidImages) {
                    // The listing has no contentId (see listAttachmentMetadata). The single-attachment response that
                    // returns the bytes also carries it, so each candidate costs exactly one request.
                    const inline = metadata.filter((a) => a.isInline && a.id && (a.contentType ?? '').startsWith('image/') && !exceedsEmbedLimit(a.size));
                    const withBytes: Array<{ contentId: string; contentType: string; bytes: string }> = [];
                    for (const att of inline) {
                        try {
                            const full = await fetchAttachment(msg.id, att.id!);
                            const cid = full?.contentId?.replace(/^<|>$/g, '').trim();
                            const referencedInHtml = !!cid && new RegExp(`cid:${cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(originalHtml);
                            if (referencedInHtml && decodeAttachment(full?.contentBytes, INLINE_EMBED_MAX_BYTES)) {
                                withBytes.push({ contentId: full!.contentId!, contentType: att.contentType || 'image/png', bytes: full!.contentBytes! });
                                embedded.add(att.id!);
                            } else if (full) {
                                // Not embedded (no usable bytes, too large to embed, or nothing refers to it): it stays an attachment, and the
                                // bytes already fetched are what saveAttachmentToDisk uses instead of requesting them again.
                                att.contentBytes = full.contentBytes ?? '';
                            }
                        } catch (err) {
                            console.warn(`[Outlook] inline image fetch failed for ${att.name ?? att.id}:`, err);
                        }
                    }
                    if (withBytes.length > 0) bodyHtml = inlineCidImages(originalHtml, withBytes);
                }

                // Real attachments: everything except inline images that were
                // actually embedded in the HTML body.
                for (const att of metadata) {
                    if (!att.id || !att.name) continue;
                    if (embedded.has(att.id)) continue;
                    const diskName = diskNames.get(att.id);
                    if (opts.downloadAttachments) {
                        await saveAttachmentToDisk(msg.id, att, diskName);
                    }
                    attachments.push({
                        filename: att.name,
                        mimeType: att.contentType ?? undefined,
                        sizeBytes: typeof att.size === 'number' ? att.size : undefined,
                        savedPath: `gmail_sync/attachments/${diskName}`,
                        messageId: msg.id,
                        attachmentId: att.id,
                    });
                }
            } catch (err) {
                console.warn(`[Outlook] attachment listing failed for ${msg.id}:`, err);
                attachments = [];
            }
        }

        parsed.push({
            id: msg.id,
            from: formatAddress(msg.from) || 'Unknown',
            to: formatAddressList(msg.toRecipients),
            cc: formatAddressList(msg.ccRecipients),
            date: msg.receivedDateTime,
            subject: msg.subject || '(No Subject)',
            body: bodyMd,
            bodyHtml,
            unread: msg.isRead === false,
            bodyHeight: msg.id ? heightCarryover.get(msg.id) : undefined,
            messageIdHeader: msg.internetMessageId ?? undefined,
            attachments: attachments.length > 0 ? attachments : undefined,
        });
    }

    if (parsed.length === 0) return null;

    const latestDraftBody = drafts.length > 0
        ? stripQuotedReplyText(drafts[drafts.length - 1]!.body)
        : '';

    const latest = parsed[parsed.length - 1]!;
    const earlier = parsed.slice(0, -1);
    const earlierSummary = earlier
        .map((msg) => {
            const date = msg.date ? ` (${formatTimestampForModel(msg.date)})` : '';
            const body = (msg.body ?? '').replace(/\s+/g, ' ').slice(0, 500).trim();
            return `${msg.from}${date}: ${body}`;
        })
        .filter(Boolean)
        .join('\n\n');

    const latestWithLink = [...messages].reverse().find((m) => !m.isDraft && m.webLink);
    // Provider-native preview for the list row: the latest non-draft
    // message's bodyPreview (already plain text).
    const latestPreview = [...messages].reverse()
        .find((m) => !m.isDraft && m.bodyPreview?.trim())?.bodyPreview;
    const snapshot: EmailThreadSnapshot = {
        threadId: conversationId,
        threadUrl: latestWithLink?.webLink || 'https://outlook.office.com/mail/',
        subject: latest.subject || parsed[0]?.subject,
        from: latest.from,
        to: latest.to,
        date: latest.date,
        latest_email: latest.body,
        past_summary: earlierSummary || undefined,
        preview: latestPreview?.trim() || undefined,
        unread: parsed.some((m) => m.unread),
        messages: parsed,
        gmail_draft: latestDraftBody || undefined,
    };
    return { snapshot, fingerprint: conversationFingerprint(messages) };
}

let cachedAccountEmail: string | null = null;
let cachedAccountName: string | null = null;

async function fetchProfile(): Promise<void> {
    const me = await OutlookClientFactory.graphFetch<{ mail?: string; userPrincipalName?: string; displayName?: string }>(
        '/me?$select=mail,userPrincipalName,displayName',
    );
    cachedAccountEmail = (me?.mail || me?.userPrincipalName || '').toLowerCase() || null;
    cachedAccountName = me?.displayName || null;
}

/** The connected Outlook address (cached). */
export async function getAccountEmail(): Promise<string | null> {
    if (cachedAccountEmail) return cachedAccountEmail;
    try {
        if (!(await OutlookClientFactory.getAccessToken())) return null;
        await fetchProfile();
    } catch (err) {
        console.warn('[Outlook] getAccountEmail failed:', err);
    }
    return cachedAccountEmail;
}

/** The connected account's display name (cached). */
export async function getAccountName(): Promise<string | null> {
    if (cachedAccountName) return cachedAccountName;
    try {
        if (!(await OutlookClientFactory.getAccessToken())) return null;
        await fetchProfile();
    } catch (err) {
        console.warn('[Outlook] getAccountName failed:', err);
    }
    return cachedAccountName;
}

export async function getConnectionStatus(): Promise<EmailConnectionStatus> {
    const status = await OutlookClientFactory.getCredentialStatus(REQUIRED_SCOPE);
    let email: string | null = null;
    if (status.connected) {
        try {
            email = await getAccountEmail();
        } catch {
            email = null;
        }
    }
    return {
        connected: status.connected,
        hasRequiredScope: status.hasRequiredScopes,
        missingScopes: status.missingScopes,
        email,
    };
}

/**
 * Build a snapshot from already-fetched conversation messages, classify it,
 * and write to inbox_lists/. Mirrors sync_gmail's buildAndCacheSnapshot,
 * including the unchanged-fingerprint short-circuit and sticky user verdicts.
 */
async function buildAndCacheSnapshot(conversationId: string, messages: GraphMessage[]): Promise<EmailThreadSnapshot | null> {
    const fingerprint = conversationFingerprint(messages);
    const cached = readCachedSnapshot(conversationId);
    if (
        cached &&
        cached.historyId === fingerprint &&
        cached.parserVersion === SNAPSHOT_PARSER_VERSION &&
        cached.snapshot.importance
    ) {
        stampClassificationFrontmatter(conversationId, cached.snapshot);
        return cached.snapshot;
    }

    const parsed = await parseConversationSnapshot(conversationId, messages, { downloadAttachments: true });
    if (!parsed) return null;
    const { snapshot } = parsed;

    const userOverride = cached?.snapshot.importanceSource === 'user'
        ? cached.snapshot.importance
        : undefined;
    const userCategoryOverride = cached?.snapshot.categorySource === 'user'
        ? cached.snapshot.category
        : undefined;

    try {
        const userEmail = await getAccountEmail();
        const skipDraft = (snapshot.gmail_draft?.length ?? 0) > 0;
        const classification = await classifyThread(snapshot, userEmail, { skipDraft });
        snapshot.importance = classification.importance;
        if (classification.category) snapshot.category = classification.category;
        if (classification.knowledge) snapshot.knowledge = classification.knowledge;
        if (classification.summary) snapshot.summary = classification.summary;
        if (classification.draftResponse) {
            const draftResponse = stripQuotedReplyText(classification.draftResponse);
            if (draftResponse) snapshot.draft_response = draftResponse;
        }
    } catch (err) {
        console.warn(`[Outlook] classify failed for ${conversationId}:`, err);
    }

    if (userOverride) {
        snapshot.importance = userOverride;
        snapshot.importanceSource = 'user';
    }
    if (userCategoryOverride) {
        snapshot.category = userCategoryOverride;
        snapshot.categorySource = 'user';
    }

    writeCachedSnapshot(conversationId, fingerprint, snapshot, 'outlook');
    stampClassificationFrontmatter(conversationId, snapshot);
    return snapshot;
}

/**
 * Fetch a conversation, write its markdown mirror, and build+classify+cache
 * its snapshot — the Outlook mirror of sync_gmail's processThread.
 */
async function processConversation(conversationId: string): Promise<SyncedThread | null> {
    let messages: GraphMessage[];
    try {
        messages = await fetchConversationMessages(conversationId);
    } catch (error) {
        if (error instanceof GraphError) {
            if (error.status === 404) return null;
            // 401 (auth revoked) and 429 (still throttled after graphFetch's
            // built-in retry) are run-wide: bail so the deltaLink is not
            // advanced and the whole batch retries next cycle.
            if (error.status === 401 || error.status === 429) throw error;
            // 5xx/408 are transient: record for bounded retry (see
            // processConversationTracked) rather than skip the change for good.
            if (error.status >= 500 || error.status === 408) throw new ConversationTransientError(conversationId, `Graph status ${error.status}`);
            // Any other Graph status is specific to this conversation. Aborting the run would let one
            // conversation block sync forever, but SKIPPING it would lose a change the cursor then moves
            // past: record it (retried, never dropped) so the cursor can advance safely.
            console.error(`[Outlook] Conversation ${conversationId} could not be fetched (Graph ${error.status}); recorded for retry.`);
            throw new ConversationTransientError(conversationId, `Graph status ${error.status}`);
        }
        // Network-level failure — abort the run and retry next cycle.
        throw error;
    }

    try {
        if (messages.length === 0) return null;

        // Exclude unsent drafts — a draft rendered as a normal message block
        // reads as a sent reply downstream, which is wrong.
        const sentOnly = messages.filter((m) => !m.isDraft);
        if (sentOnly.length === 0) return null;

        const subject = sentOnly[0]?.subject || '(No Subject)';
        let mdContent = `# ${subject}\n\n`;
        mdContent += `**Thread ID:** ${conversationId}\n`;
        mdContent += `**Message Count:** ${sentOnly.length}\n\n---\n\n`;

        for (const msg of sentOnly) {
            const isHtml = msg.body?.contentType !== 'text';
            const rawContent = msg.body?.content ?? '';
            const body = normalizeBody(isHtml ? htmlToMarkdownBody(rawContent) : plainTextBody(rawContent));
            mdContent += `### From: ${formatAddress(msg.from) || 'Unknown'}\n`;
            mdContent += `**Date:** ${msg.receivedDateTime ? formatTimestampForModel(msg.receivedDateTime) : 'Unknown'}\n\n`;
            mdContent += `${body}\n\n`;

            if (msg.hasAttachments && msg.id) {
                try {
                    const metadata = await listAttachmentMetadata(msg.id);
                    const diskNames = attachmentDiskNames(msg.id, metadata);
                    let attachmentsFound = false;
                    for (const att of metadata) {
                        if (att.isInline) continue;
                        const savedName = await saveAttachmentToDisk(msg.id, att, att.id ? diskNames.get(att.id) : undefined);
                        if (savedName) {
                            if (!attachmentsFound) {
                                mdContent += '**Attachments:**\n';
                                attachmentsFound = true;
                            }
                            mdContent += `- [${att.name}](attachments/${savedName})\n`;
                        }
                    }
                } catch (err) {
                    console.warn(`[Outlook] attachment sync failed for ${msg.id}:`, err);
                }
            }
            mdContent += '\n---\n\n';
        }

        writeEmailMarkdownIfChanged(emailMarkdownPath(conversationId), mdContent);
        console.log(`[Outlook] Synced conversation: ${subject}`);

        try {
            await buildAndCacheSnapshot(conversationId, messages);
        } catch (err) {
            console.warn(`[Outlook] Inbox snapshot build failed for ${conversationId}:`, err);
        }

        return { threadId: conversationId, markdown: mdContent };
    } catch (error) {
        // A processing failure (pathological body, or a mirror write error such as a full or
        // read-only disk) means the change was NOT mirrored. Skipping it would let the cursor move
        // past it for good, so record it for retry instead (processConversationTracked); the cursor
        // advances only if that record is durably saved.
        console.error(`[Outlook] Conversation ${conversationId} could not be processed; recorded for retry:`, error);
        throw new ConversationTransientError(conversationId, errorBrief(error));
    }
}

/** A short, single-line description of an error for the state file (no stack, bounded). */
function errorBrief(error: unknown): string {
    const text = error instanceof Error ? `${(error as NodeJS.ErrnoException).code ?? error.name}: ${error.message}` : String(error);
    // Local state only, but keep it free of absolute paths (they embed the home directory).
    return text.split(WorkDir).join('<workdir>').replace(/\s+/g, ' ').slice(0, 200);
}

// --- Sync state ---

/**
 * Resumable delta-cursor initialization (2026-12-09). Optional and additive:
 * older builds ignore it (they treat a missing `deltaLink` as "full sync"), and
 * a build that finds none simply starts initialization from scratch.
 *   enumerating — walking inbox message delta pages; `next_link` is the opaque
 *                 continuation to resume from.
 *   backfill    — a terminal `delta_link` was captured (BEFORE the bounded
 *                 backfill, so changes made during the backfill are replayed by
 *                 the first incremental round); it becomes `deltaLink` only once
 *                 the backfill completes.
 */
interface DeltaInitState {
    phase: 'enumerating' | 'backfill';
    next_link?: string;
    delta_link?: string;
    pages: number;
    started_at: string;
    failures?: number;
    retry_after?: string;
    /**
     * The walk exceeded DELTA_MAX_PAGES: no incremental cursor can be built for this
     * inbox. Until `until`, only the bounded recent-mail refresh runs (no repeated
     * enumeration); then one fresh attempt is made. Operators: deleting this field
     * retries immediately.
     */
    blocked?: { reason: 'inbox_too_large'; pages: number; since: string; until: string; last_refresh?: string };
}

interface PendingConversation {
    attempts: number;
    first_failed_at: string;
    /** Not retried before this time (bounded exponential backoff; daily once exhausted). */
    retry_at: string;
    /**
     * Fast retries are spent. The conversation is NEVER dropped: it stays recorded, is retried
     * once a day, and is retried at once when it next changes or the operator asks (REQUEUE_FILE).
     */
    exhausted?: boolean;
    /** Short, URL-free description of the last failure (state file only; for the operator). */
    last_error?: string;
}

interface OutlookSyncState {
    deltaLink?: string;
    last_sync?: string;
    last_recent_backfill?: string;
    delta_init?: DeltaInitState;
    /** Conversations whose fetch failed transiently (5xx/408); retried, bounded. */
    pending_conversations?: Record<string, PendingConversation>;
}

function loadState(): OutlookSyncState {
    try {
        if (fs.existsSync(STATE_FILE)) {
            return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) as OutlookSyncState;
        }
    } catch { /* corrupted state — treat as fresh */ }
    return {};
}

// Atomic (write-then-rename): a crash mid-write must never leave a truncated
// state file, which loadState would read as "fresh" and discard the cursor.
function saveState(state: OutlookSyncState): void {
    if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = `${STATE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_FILE);
}

// --- Delta cursors ---
//
// Microsoft Graph message delta (docs checked 2026-12-09): it is per-folder;
// the first request carries any options and returns pages linked by the opaque
// `@odata.nextLink` until a page carries `@odata.deltaLink`, which is saved and
// replayed unmodified next time. `$deltatoken=latest` is documented only for
// Entra directory resources and OneDrive/SharePoint — NOT Outlook messages — so
// Graph answers the old `?$deltatoken=latest` request with an ordinary first
// page (`@odata.nextLink`, no `@odata.deltaLink`). A `$filter` on delta is
// capped at 5,000 messages and would narrow ongoing sync, so the whole inbox
// is walked with `$select=id` (metadata only, no bodies, no classification).

const GRAPH_HOST = 'graph.microsoft.com';
// Options on the initial delta request are encoded into every later nextLink/
// deltaLink token (Graph docs), so the incremental rounds return ONLY these
// fields: deltaSync needs `conversationId` and `isDraft`. A bare `$select=id`
// would silently drop every change to an existing conversation (2026-12-09).
const DELTA_INIT_PATH = '/me/mailFolders/inbox/messages/delta?$select=id,conversationId,isDraft';
const DELTA_PAGE_HEADERS = { Prefer: 'odata.maxpagesize=100' };
// Hard ceiling on one initialization (100 ids/page => ~1M messages). Per sync cycle at most
// DELTA_PAGES_PER_CYCLE pages are walked; the checkpoint carries the rest to the next cycle.
const DELTA_MAX_PAGES = 10_000;
const DELTA_PAGES_PER_CYCLE = 200;
const BLOCKED_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
const DELTA_RESOLVE_MAX = 500;
// One bounded exponential ladder (1 min .. 15 min) for initialization failures and
// transient conversation retries alike.
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 15 * 60_000;
const backoffMs = (attempt: number): number => Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1));
// After this many consecutive failures a saved continuation is discarded and
// enumeration restarts, in case the continuation itself is what is broken.
const INIT_FAILURES_BEFORE_RESTART = 5;
const PENDING_MAX_ENTRIES = 200;
const PENDING_MAX_ATTEMPTS = 5;
const PENDING_RETRIES_PER_CYCLE = 10;
const EXHAUSTED_RETRY_MS = 24 * 60 * 60 * 1000;
const ATTENTION_NOTICE_EVERY_MS = 6 * 60 * 60 * 1000;
// Operator recovery: create this (empty) file in the work dir's outlook_sync/ and the next sync
// cycle re-arms every recorded conversation for an immediate retry. No restart, no state edits.
const REQUEUE_FILE = path.join(STATE_DIR, 'requeue_pending');

class DeltaCursorError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'DeltaCursorError';
    }
}

/** The recovery list is full: a new failure cannot be recorded, so the cursor must be held. */
class RecoveryListFullError extends Error {
    constructor() {
        super(`Outlook recovery list is full (${PENDING_MAX_ENTRIES} conversations need attention); sync is held until some are resolved`);
        this.name = 'RecoveryListFullError';
    }
}

/** A conversation could not be mirrored for a reason worth recording and retrying (not skipping). */
class ConversationTransientError extends Error {
    constructor(readonly conversationId: string, readonly reason: string) {
        super(`Conversation could not be mirrored: ${reason}`);
        this.name = 'ConversationTransientError';
    }
}

/**
 * Cursor URLs come from Graph responses (or the persisted state file) and are
 * passed straight to graphFetch, which attaches the bearer token to any
 * https:// URL — so only the Graph host is acceptable.
 */
function isGraphCursorUrl(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && url.hostname === GRAPH_HOST && url.pathname.startsWith('/v1.0/');
    } catch {
        return false;
    }
}

/**
 * Walk one delta round: follow `@odata.nextLink` (empty pages included) until a
 * page carries `@odata.deltaLink`. Links are used exactly as returned. Returns
 * the terminal deltaLink, or undefined when the chain ended without one. Throws
 * DeltaCursorError for a foreign/invalid URL, a repeated link, or the page cap;
 * Graph errors propagate. Never logs a URL (they carry state tokens).
 */
async function walkDeltaPages(
    startUrl: string,
    handlers: {
        onItems?: (items: GraphMessage[]) => void;
        onNextLink?: (nextLink: string, pages: number) => void;
    } = {},
    maxPages: number = DELTA_MAX_PAGES,
): Promise<{ deltaLink?: string; exhausted?: boolean }> {
    const seen = new Set<string>();
    let url = startUrl;
    for (let pages = 1; pages <= maxPages; pages++) {
        const page: GraphListResponse<GraphMessage> = await OutlookClientFactory.graphFetch<GraphListResponse<GraphMessage>>(
            url,
            { headers: DELTA_PAGE_HEADERS },
        );
        handlers.onItems?.(page.value ?? []);
        const next = page['@odata.nextLink'];
        if (next) {
            if (!isGraphCursorUrl(next)) throw new DeltaCursorError('Graph returned an invalid continuation link');
            const key = shortHash(next);
            if (seen.has(key)) throw new DeltaCursorError('Graph returned a repeated continuation link');
            seen.add(key);
            handlers.onNextLink?.(next, pages);
            url = next;
            continue;
        }
        const delta = page['@odata.deltaLink'];
        if (delta === undefined) return {};
        if (!isGraphCursorUrl(delta)) throw new DeltaCursorError('Graph returned an invalid delta link');
        return { deltaLink: delta };
    }
    // Page budget spent with more to walk (the last continuation was already checkpointed).
    return { exhausted: true };
}

/**
 * Capture a terminal inbox delta cursor, resuming from the persisted
 * continuation when one exists. On success the cursor is stored as
 * `delta_init.delta_link` (phase 'backfill'); it only becomes the usable
 * `deltaLink` in promoteDeltaCursor, after the backfill completes.
 */
async function captureDeltaCursor(): Promise<boolean> {
    const prior = loadState().delta_init;
    const resumeFrom =
        prior?.phase === 'enumerating' &&
        isGraphCursorUrl(prior.next_link) &&
        (prior.failures ?? 0) < INIT_FAILURES_BEFORE_RESTART
            ? prior.next_link
            : undefined;

    const run = async (startUrl: string, pagesBefore: number, startedAt: string) => {
        return walkDeltaPages(startUrl, {
            onNextLink: (next, pages) => {
                // Progress resets the failure budget: it counts failures WITHOUT progress,
                // so a long walk on a flaky link keeps resuming instead of restarting.
                saveState({
                    ...loadState(),
                    delta_init: { phase: 'enumerating', next_link: next, pages: pagesBefore + pages, started_at: startedAt },
                });
            },
        }, Math.min(DELTA_PAGES_PER_CYCLE, DELTA_MAX_PAGES - pagesBefore));
    };

    let result: { deltaLink?: string; exhausted?: boolean };
    const startedAt = resumeFrom ? prior!.started_at : new Date().toISOString();
    const pagesBefore = resumeFrom ? prior!.pages : 0;
    try {
        result = await run(resumeFrom ?? DELTA_INIT_PATH, pagesBefore, startedAt);
    } catch (error) {
        // A resumed continuation that Graph no longer honors: start over once.
        if (resumeFrom && error instanceof GraphError && [400, 404, 410].includes(error.status)) {
            console.log('[Outlook] Saved delta continuation rejected — restarting delta initialization.');
            result = await run(DELTA_INIT_PATH, 0, new Date().toISOString());
        } else {
            throw error;
        }
    }

    if (result.exhausted) {
        const state = loadState();
        const pages = state.delta_init?.pages ?? pagesBefore;
        if (pages >= DELTA_MAX_PAGES) {
            // Not a failure to retry: this inbox cannot be walked within the ceiling.
            const now = Date.now();
            saveState({
                ...state,
                delta_init: { phase: 'enumerating', pages, started_at: state.delta_init?.started_at ?? new Date(now).toISOString(),
                    blocked: { reason: 'inbox_too_large', pages, since: new Date(now).toISOString(), until: new Date(now + BLOCKED_RETRY_MS).toISOString() } },
            });
            console.warn(`[Outlook] Inbox is larger than the incremental-sync limit (${pages} pages walked). Falling back to a bounded recent-mail refresh; will retry in 7 days.`);
        } else {
            console.log(`[Outlook] Delta initialization in progress (${pages} pages so far); continuing next cycle.`);
        }
        return false;
    }

    if (!result.deltaLink) throw new DeltaCursorError('Delta enumeration ended without a terminal delta link');
    const state = loadState();
    saveState({
        ...state,
        delta_init: {
            phase: 'backfill',
            delta_link: result.deltaLink,
            pages: state.delta_init?.pages ?? 0,
            started_at: state.delta_init?.started_at ?? new Date().toISOString(),
        },
    });
    return true;
}

/** Ensure a cursor exists or is captured before the backfill runs. */
async function ensureDeltaCursor(): Promise<boolean> {
    const state = loadState();
    // An existing usable cursor is kept: it predates this backfill, so it
    // replays at least everything a fresh one would (idempotently).
    if (isGraphCursorUrl(state.deltaLink)) return true;
    if (isGraphCursorUrl(state.delta_init?.delta_link)) return true; // captured earlier; backfill resumes
    return captureDeltaCursor();
}

/**
 * Make the captured cursor the usable one. Called only after the backfill
 * completed; throws (so completion is not reported) when there is no cursor or
 * it cannot be persisted.
 */
function promoteDeltaCursor(): void {
    const state = loadState();
    const captured = state.delta_init?.delta_link;
    if (isGraphCursorUrl(captured)) {
        saveState({ ...state, deltaLink: captured, delta_init: undefined, last_sync: new Date().toISOString() });
        return;
    }
    if (isGraphCursorUrl(state.deltaLink)) {
        saveState({ ...state, delta_init: undefined, last_sync: new Date().toISOString() });
        return;
    }
    throw new DeltaCursorError('No delta cursor to persist after backfill');
}

/** Bounded exponential backoff for initialization failures (not 429/401: those have their own handling). */
function noteInitFailure(error: unknown): void {
    if (error instanceof GraphError && (error.status === 429 || error.status === 401)) return;
    const state = loadState();
    if (state.deltaLink) return; // not initializing
    const failures = (state.delta_init?.failures ?? 0) + 1;
    saveState({
        ...state,
        delta_init: {
            phase: state.delta_init?.phase ?? 'enumerating',
            next_link: state.delta_init?.next_link,
            delta_link: state.delta_init?.delta_link,
            blocked: state.delta_init?.blocked,
            pages: state.delta_init?.pages ?? 0,
            started_at: state.delta_init?.started_at ?? new Date().toISOString(),
            failures,
            retry_after: new Date(Date.now() + backoffMs(failures)).toISOString(),
        },
    });
}

function initBackoffRemainingMs(state: OutlookSyncState): number {
    const until = Date.parse(state.delta_init?.retry_after ?? '');
    // Clamped: a deadline written while the clock was ahead must not outlast the longest backoff.
    return Number.isFinite(until) ? Math.min(BACKOFF_MAX_MS, Math.max(0, until - Date.now())) : 0;
}

// --- Conversations that failed transiently ---

/**
 * processConversation, but a transient failure (ConversationTransientError) is
 * durably recorded for a bounded number of retries instead of aborting the
 * run or being skipped — so the delta cursor can advance without silently
 * losing the change. If the list is full the error propagates (run-wide
 * failure, cursor not advanced) rather than dropping the record.
 */
async function processConversationTracked(conversationId: string): Promise<SyncedThread | null> {
    try {
        const result = await processConversation(conversationId);
        const state = loadState();
        if (state.pending_conversations?.[conversationId]) {
            const rest = { ...state.pending_conversations };
            delete rest[conversationId];
            saveState({ ...state, pending_conversations: Object.keys(rest).length ? rest : undefined });
        }
        return result;
    } catch (error) {
        if (!(error instanceof ConversationTransientError)) throw error;
        const state = loadState();
        const pending = { ...(state.pending_conversations ?? {}) };
        const prev = pending[conversationId];
        if (!prev && Object.keys(pending).length >= PENDING_MAX_ENTRIES) {
            // Cannot record it, so the cursor must not move past it. Say so where the operator looks.
            console.error(`[Outlook] Recovery list is full (${PENDING_MAX_ENTRIES} conversations need attention); sync is held until some are resolved. Investigate last_error in outlook_sync/sync_state.json, fix the cause, then create outlook_sync/requeue_pending.`);
            await noticeAttention('Outlook sync is held: the recovery list is full. Fix the causes listed as last_error in outlook_sync/sync_state.json, then create outlook_sync/requeue_pending.', { recorded: Object.keys(pending).length });
            throw new RecoveryListFullError();
        }
        const attempts = (prev?.attempts ?? 0) + 1;
        const exhausted = attempts > PENDING_MAX_ATTEMPTS;
        if (exhausted && !prev?.exhausted) {
            console.warn(`[Outlook] Conversation ${conversationId} still fails after ${PENDING_MAX_ATTEMPTS} attempts; kept for a daily retry and for operator recovery (it is not dropped).`);
        }
        pending[conversationId] = {
            attempts,
            first_failed_at: prev?.first_failed_at ?? new Date().toISOString(),
            retry_at: new Date(Date.now() + (exhausted ? EXHAUSTED_RETRY_MS : backoffMs(attempts))).toISOString(),
            ...(exhausted ? { exhausted: true } : {}),
            last_error: error.reason.slice(0, 200),
        };
        if (!exhausted) console.warn(`[Outlook] Conversation ${conversationId} failed (attempt ${attempts}/${PENDING_MAX_ATTEMPTS}); will retry.`);
        saveState({ ...state, pending_conversations: pending });
        return null;
    }
}

/** Is a recorded conversation due for another attempt? (Passed, or implausibly far ahead: a skewed clock.) */
function isRetryDue(p: PendingConversation, now: number): boolean {
    const at = Date.parse(p.retry_at);
    return !(at > now) || at > now + (p.exhausted ? EXHAUSTED_RETRY_MS : BACKOFF_MAX_MS);
}

let lastAttentionNoticeAt = 0;

/** One sync-activity notice per 6 h (counts only: never ids or cursors). */
async function noticeAttention(message: string, details: Record<string, number>): Promise<void> {
    if (Date.now() - lastAttentionNoticeAt < ATTENTION_NOTICE_EVERY_MS) return;
    lastAttentionNoticeAt = Date.now();
    try {
        await serviceLogger.log({ type: 'progress', service: 'outlook', runId: 'outlook_pending_attention', level: 'warn', message, details });
    } catch { /* best-effort: the console message already records it */ }
}

/**
 * Process every conversation. A full recovery list must not stop HEALTHY conversations in the same
 * batch from being mirrored: remember it, finish the batch, then raise it so the cursor is still held.
 */
async function processAll(ids: string[]): Promise<SyncedThread[]> {
    const out: SyncedThread[] = [];
    let listFull: RecoveryListFullError | undefined;
    for (const id of ids) {
        try {
            const result = await processConversationTracked(id);
            if (result) out.push(result);
        } catch (error) {
            if (error instanceof RecoveryListFullError) { listFull ??= error; continue; }
            throw error;
        }
    }
    if (listFull) throw listFull;
    return out;
}

/**
 * Operator recovery + reporting for recorded conversations. Creating REQUEUE_FILE re-arms every
 * entry (attempts reset) for an immediate retry; it is deleted FIRST so a file that cannot be
 * removed cannot cause an unbounded retry loop. Exhausted entries are reported (not hidden).
 */
async function serviceRecoveryList(): Promise<void> {
    if (fs.existsSync(REQUEUE_FILE)) {
        let removed = false;
        try { fs.unlinkSync(REQUEUE_FILE); removed = true; } catch (err) {
            console.warn('[Outlook] Could not remove outlook_sync/requeue_pending; ignoring the request until it can be removed:', err);
        }
        const state = loadState();
        if (removed && !state.pending_conversations) console.log('[Outlook] requeue_pending found, but no conversations are recorded; nothing to retry.');
        if (removed && state.pending_conversations) {
            const now = new Date().toISOString();
            const rearmed = Object.fromEntries(Object.entries(state.pending_conversations).map(([id, p]) => [id, { ...p, attempts: 0, exhausted: undefined, retry_at: now }]));
            saveState({ ...state, pending_conversations: rearmed });
            console.log(`[Outlook] Re-armed ${Object.keys(rearmed).length} recorded conversation(s) for retry.`);
        }
    }
    const entries = Object.values(loadState().pending_conversations ?? {});
    const exhausted = entries.filter((p) => p.exhausted).length;
    if (exhausted > 0 && Date.now() - lastAttentionNoticeAt >= ATTENTION_NOTICE_EVERY_MS) {
        console.warn(`[Outlook] ${exhausted} conversation(s) could not be mirrored after repeated attempts and are retried daily. To retry now, create the file outlook_sync/requeue_pending.`);
        await noticeAttention(`${exhausted} Outlook conversation(s) could not be mirrored and need attention; they are retried daily. Create outlook_sync/requeue_pending to retry now.`, { exhausted, recorded: entries.length });
    }
}

async function retryPendingConversations(): Promise<void> {
    await serviceRecoveryList();
    const now = Date.now();
    const ids = Object.entries(loadState().pending_conversations ?? {})
        .filter(([, p]) => isRetryDue(p, now))
        .map(([id]) => id)
        .slice(0, PENDING_RETRIES_PER_CYCLE);
    if (ids.length === 0) return;
    await publishEmailSyncEvent(await processAll(ids));
}

// --- Sync passes ---

async function fullSync(opts: { degraded?: boolean } = {}): Promise<void> {
    const maxEmails = getMaxEmails();
    console.log(`[Outlook] Performing full sync of the newest ${maxEmails} messages...`);

    let run: ServiceRunContext | null = null;
    const ensureRun = async () => {
        if (!run) {
            run = await serviceLogger.startRun({
                service: 'outlook',
                message: 'Syncing Outlook',
                trigger: 'timer',
            });
        }
    };

    try {
        // Order matters (2026-12-09): capture the delta cursor BEFORE the
        // bounded backfill. Anything that changes while the backfill runs is
        // then replayed by the first incremental round; the reverse order
        // would leave a gap. The cursor is promoted only after the backfill.
        // (degraded mode — inbox too large for a cursor — skips this and the promotion.)
        if (!opts.degraded && !(await ensureDeltaCursor())) return; // initialization continues next cycle

        const excluded = await excludedFolderIds();

        // Newest-first page walk until we have maxEmails messages; drafts and
        // junk/deleted are dropped client-side (Graph can't filter "not in
        // folder", and a $filter would disable $orderby).
        const collected: GraphMessage[] = [];
        let url: string | undefined = `/me/messages?$top=100&$select=${LIST_SELECT}&$orderby=receivedDateTime desc`;
        while (url && collected.length < maxEmails) {
            const page: GraphListResponse<GraphMessage> = await OutlookClientFactory.graphFetch<GraphListResponse<GraphMessage>>(url);
            for (const msg of page.value ?? []) {
                if (msg.isDraft) continue;
                if (msg.parentFolderId && excluded.has(msg.parentFolderId)) continue;
                collected.push(msg);
                if (collected.length >= maxEmails) break;
            }
            url = page['@odata.nextLink'];
        }

        // Group by conversation, keeping newest-first order of first sight.
        const conversationIds: string[] = [];
        const seen = new Set<string>();
        for (const msg of collected) {
            const cid = msg.conversationId;
            if (!cid || seen.has(cid)) continue;
            seen.add(cid);
            conversationIds.push(cid);
        }

        if (conversationIds.length === 0) {
            if (!opts.degraded) promoteDeltaCursor();
            console.log('[Outlook] Full sync complete. No conversations found.');
            return;
        }

        await ensureRun();
        const limited = limitEventItems(conversationIds);
        await serviceLogger.log({
            type: 'changes_identified',
            service: run!.service,
            runId: run!.runId,
            level: 'info',
            message: `Found ${conversationIds.length} conversation${conversationIds.length === 1 ? '' : 's'} to sync`,
            counts: { threads: conversationIds.length },
            items: limited.items,
            truncated: limited.truncated,
        });

        const synced = await processAll(conversationIds);

        await publishEmailSyncEvent(synced);
        if (!opts.degraded) promoteDeltaCursor();

        await serviceLogger.log({
            type: 'run_complete',
            service: run!.service,
            runId: run!.runId,
            level: 'info',
            message: `Outlook sync complete: ${conversationIds.length} conversation${conversationIds.length === 1 ? '' : 's'}`,
            durationMs: Date.now() - run!.startedAt,
            outcome: 'ok',
            summary: { threads: conversationIds.length },
        });
        console.log('[Outlook] Full sync complete.');
    } catch (error) {
        console.error('[Outlook] Error during full sync:', error);
        try {
            noteInitFailure(error);
        } catch (stateError) {
            console.error('[Outlook] Could not record initialization failure:', stateError);
        }
        await ensureRun();
        await serviceLogger.log({
            type: 'error',
            service: run!.service,
            runId: run!.runId,
            level: 'error',
            message: 'Outlook sync error',
            error: error instanceof Error ? error.message : String(error),
        });
        await serviceLogger.log({
            type: 'run_complete',
            service: run!.service,
            runId: run!.runId,
            level: 'error',
            message: 'Outlook sync failed',
            durationMs: Date.now() - run!.startedAt,
            outcome: 'error',
        });
        throw error;
    }
}

function shouldRunRecentBackfill(state: OutlookSyncState): boolean {
    if (!state.last_recent_backfill) return true;
    const lastRunMs = new Date(state.last_recent_backfill).getTime();
    if (!Number.isFinite(lastRunMs)) return true;
    return Date.now() - lastRunMs >= RECENT_BACKFILL_INTERVAL_MS;
}

/**
 * The inbox delta only covers the inbox folder; conversations that live
 * entirely elsewhere (e.g. mail auto-filed by rules) would never get a
 * markdown mirror. Every 15 minutes, list recent messages across the whole
 * mailbox and process conversations whose mirror is missing.
 */
async function backfillMissingRecentConversations(lookbackDays: number): Promise<SyncedThread[]> {
    const state = loadState();
    if (!shouldRunRecentBackfill(state)) return [];

    const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000).toISOString();
    const filter = encodeURIComponent(`receivedDateTime ge ${since}`);
    const excluded = await excludedFolderIds();
    const messages = await graphGetAllPages<GraphMessage>(
        `/me/messages?$filter=${filter}&$top=100&$select=${LIST_SELECT}`,
    );

    const missing: string[] = [];
    const seen = new Set<string>();
    for (const msg of messages) {
        const cid = msg.conversationId;
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        if (msg.isDraft) continue;
        if (msg.parentFolderId && excluded.has(msg.parentFolderId)) continue;
        if (!fs.existsSync(emailMarkdownPath(cid))) {
            // A recorded conversation is retried on ITS schedule (backoff, then daily), not every 15 min here.
            const recorded = state.pending_conversations?.[cid];
            if (recorded && !isRetryDue(recorded, Date.now())) continue;
            missing.push(cid);
        }
    }

    const synced = await processAll(missing);

    saveState({ ...loadState(), last_recent_backfill: new Date().toISOString() });
    if (missing.length > 0) {
        console.log(`[Outlook] Recent backfill synced ${synced.length}/${missing.length} missing conversation(s).`);
    }
    return synced;
}

async function deltaSync(deltaLink: string): Promise<void> {
    let run: ServiceRunContext | null = null;
    const ensureRun = async () => {
        if (!run) {
            run = await serviceLogger.startRun({
                service: 'outlook',
                message: 'Syncing Outlook',
                trigger: 'timer',
            });
        }
    };

    try {
        // Replay the delta chain: changed/new inbox messages since last tick.
        const touched = new Set<string>();
        const unresolved: string[] = [];
        const { deltaLink: newDeltaLink } = await walkDeltaPages(deltaLink, {
            onItems: (items) => {
                for (const msg of items) {
                    if (msg['@removed']) continue; // prune keeps the cache in step
                    // Drafts are not incoming mail: composer autosaves must not
                    // leak into markdown/events or re-run the classifier.
                    if (msg.isDraft) continue;
                    if (msg.conversationId) touched.add(msg.conversationId);
                    // A cursor issued with a narrower $select (e.g. by an older build) yields
                    // id-only items; resolve them below instead of silently dropping the change.
                    else if (msg.id && msg.isDraft === undefined) unresolved.push(msg.id);
                }
            },
        });
        for (const id of unresolved.slice(0, DELTA_RESOLVE_MAX)) {
            try {
                const m = await OutlookClientFactory.graphFetch<GraphMessage>(
                    `/me/messages/${encodeURIComponent(id)}?$select=conversationId,isDraft`,
                );
                if (m?.conversationId && !m.isDraft) touched.add(m.conversationId);
            } catch (err) {
                if (err instanceof GraphError && err.status === 404) continue; // deleted since
                throw err; // anything else: do not advance the cursor past an unresolved change
            }
        }
        if (unresolved.length > DELTA_RESOLVE_MAX) {
            throw new DeltaCursorError('Too many unresolvable delta items; re-initializing');
        }

        if (touched.size === 0) {
            const backfilled = await backfillMissingRecentConversations(2);
            await publishEmailSyncEvent(backfilled);
            saveState({ ...loadState(), deltaLink: newDeltaLink ?? deltaLink, last_sync: new Date().toISOString() });
            return;
        }

        await ensureRun();
        const conversationIds = Array.from(touched);
        const limited = limitEventItems(conversationIds);
        await serviceLogger.log({
            type: 'changes_identified',
            service: run!.service,
            runId: run!.runId,
            level: 'info',
            message: `Found ${conversationIds.length} changed conversation${conversationIds.length === 1 ? '' : 's'}`,
            counts: { threads: conversationIds.length },
            items: limited.items,
            truncated: limited.truncated,
        });

        const synced = await processAll(conversationIds);
        // Notify for the delta-derived threads only — the older backfilled
        // threads merged below stay silent.
        notifyNewEmailThreads(synced.map((t) => t.threadId));
        const backfilled = await backfillMissingRecentConversations(2);
        synced.push(...backfilled);

        await publishEmailSyncEvent(synced);
        saveState({ ...loadState(), deltaLink: newDeltaLink ?? deltaLink, last_sync: new Date().toISOString() });

        await serviceLogger.log({
            type: 'run_complete',
            service: run!.service,
            runId: run!.runId,
            level: 'info',
            message: `Outlook sync complete: ${conversationIds.length} conversation${conversationIds.length === 1 ? '' : 's'}`,
            durationMs: Date.now() - run!.startedAt,
            outcome: 'ok',
            summary: { threads: conversationIds.length },
        });
    } catch (error) {
        if ((error instanceof GraphError && (error.status === 410 || error.status === 404)) || error instanceof DeltaCursorError) {
            // Delta token expired — clear it and rebuild via full sync.
            console.log('[Outlook] Delta link expired. Falling back to full sync.');
            saveState({ ...loadState(), deltaLink: undefined, delta_init: undefined });
            await fullSync();
            return;
        }
        console.error('[Outlook] Error during delta sync:', error);
        await ensureRun();
        await serviceLogger.log({
            type: 'error',
            service: run!.service,
            runId: run!.runId,
            level: 'error',
            message: 'Outlook sync error',
            error: error instanceof Error ? error.message : String(error),
        });
        await serviceLogger.log({
            type: 'run_complete',
            service: run!.service,
            runId: run!.runId,
            level: 'error',
            message: 'Outlook sync failed',
            durationMs: Date.now() - run!.startedAt,
            outcome: 'error',
        });
    }
}

/**
 * Keep inbox_lists/ in lock-step with the Outlook inbox: drop cache entries
 * for conversations no longer present there (archived/deleted elsewhere) and
 * entries stamped by another provider (leftovers from a previous connection).
 */
async function pruneInboxCache(): Promise<void> {
    if (!fs.existsSync(CACHE_DIR)) return;
    try {
        const inInbox = new Set<string>();
        // Latest message preview per conversation — used below to backfill
        // `preview` on cache entries written before the field existed.
        const previewByConv = new Map<string, { dateMs: number; preview: string }>();
        const messages = await graphGetAllPages<GraphMessage>(
            '/me/mailFolders/inbox/messages?$select=conversationId,receivedDateTime,bodyPreview&$top=500',
        );
        for (const msg of messages) {
            const cid = msg.conversationId;
            if (!cid) continue;
            inInbox.add(cid);
            const preview = msg.bodyPreview?.trim();
            if (!preview) continue;
            const dateMs = Date.parse(msg.receivedDateTime ?? '') || 0;
            const prev = previewByConv.get(cid);
            if (!prev || dateMs >= prev.dateMs) previewByConv.set(cid, { dateMs, preview });
        }

        for (const name of fs.readdirSync(CACHE_DIR)) {
            if (!name.endsWith('.json')) continue;
            const threadId = decodeURIComponent(name.replace(/\.json$/, ''));
            const entry = readCachedSnapshot(threadId);
            const foreign = (entry?.provider ?? 'gmail') !== 'outlook';
            if (foreign || !inInbox.has(threadId)) {
                try {
                    fs.rmSync(path.join(CACHE_DIR, name), { force: true });
                } catch (err) {
                    console.warn(`[Outlook] prune failed for ${threadId}:`, err);
                }
                continue;
            }
            // One-time preview backfill: only entries missing the field are
            // touched, so this converges and then no-ops.
            const preview = previewByConv.get(threadId)?.preview;
            if (entry && preview && !entry.snapshot.preview) {
                entry.snapshot.preview = preview;
                writeCachedSnapshot(threadId, entry.historyId, entry.snapshot, 'outlook');
            }
        }
    } catch (err) {
        console.warn('[Outlook] pruneInboxCache failed:', err);
    }
}

// Conversations the sweep failed on — retried next app launch, not every tick.
const sweepSkip = new Set<string>();

/**
 * Classify-and-stamp any inbox cache entries that carry importance but no
 * category yet (classifier failure mid-sync), plus stamp markdown from cached
 * verdicts. The knowledge-graph builder holds unstamped files indefinitely.
 * LLM work is bounded per tick.
 */
async function sweepUnclassifiedSnapshots(llmBudget: number = 15): Promise<void> {
    if (!fs.existsSync(CACHE_DIR)) return;
    let names: string[];
    try {
        names = fs.readdirSync(CACHE_DIR);
    } catch {
        return;
    }
    const userEmail = await getAccountEmail();
    let classified = 0;
    let stamped = 0;
    let deferred = 0;
    // While the provider is paused nothing is classified, and nothing is added to sweepSkip: a pause
    // is temporary, so these threads stay eligible and are picked up on the first sweep after it ends.
    let pausedUntil = await classifierPausedUntil();
    for (const name of names) {
        if (classified >= llmBudget) break;
        if (!name.endsWith('.json')) continue;
        const threadId = decodeURIComponent(name.replace(/\.json$/, ''));
        if (sweepSkip.has(threadId)) continue;
        const entry = readCachedSnapshot(threadId);
        if (!entry || entry.provider !== 'outlook') continue;

        if (entry.snapshot.category && entry.snapshot.knowledge) {
            stampClassificationFrontmatter(threadId, entry.snapshot);
            stamped += 1;
            continue;
        }
        if (!entry.snapshot.importance || entry.snapshot.category) continue;

        if (pausedUntil) { deferred += 1; continue; }
        classified += 1;
        try {
            const classification = await classifyThread(entry.snapshot, userEmail, { skipDraft: true });
            if (classification.deferredUntilMs) {
                pausedUntil = classification.deferredUntilMs;
                if (shouldStopRetryingDeferred(threadId, classification.armedPause)) sweepSkip.add(threadId);
                continue;
            }
            if (!classification.category || !classification.knowledge) {
                sweepSkip.add(threadId);
                continue;
            }
            entry.snapshot.category = classification.category;
            entry.snapshot.knowledge = classification.knowledge;
            writeCachedSnapshot(threadId, entry.historyId, entry.snapshot, 'outlook');
            stampClassificationFrontmatter(threadId, entry.snapshot);
        } catch (err) {
            console.warn(`[Outlook] classification sweep failed for ${threadId}:`, err);
            sweepSkip.add(threadId);
        }
    }
    if (classified > 0 || stamped > 0) {
        console.log(`[Outlook] classification sweep: ${classified} classified, ${stamped} stamped from cache`);
    }
    if (deferred > 0) {
        console.log(`[Outlook] classification sweep: ${deferred} thread(s) deferred until the AI provider pause ends (${new Date(pausedUntil ?? 0).toISOString()})`);
    }
}

// One Sync Activity notice per rate-limit episode, deduped on the lockout
// deadline — without it the cooldown silences the feed mid-lockout, which
// reads as sync having given up.
let lastCooldownNoticeUntil = 0;
async function logRateLimitCooldownNotice(cooldownMs: number): Promise<void> {
    const until = Date.now() + cooldownMs;
    if (Math.abs(until - lastCooldownNoticeUntil) < 5_000) return;
    lastCooldownNoticeUntil = until;
    const at = new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const info = outlookCooldownInfo();
    try {
        await serviceLogger.log({
            type: 'progress',
            service: 'outlook',
            runId: 'outlook_rate_limit_notice',
            level: 'warn',
            message: `Rate limited by Microsoft Graph — next sync attempt at ${at}`,
            details: { source: info?.source ?? 'default', until: new Date(until).toISOString() },
        });
    } catch {
        // Best-effort: the caller's console log still records the skip.
    }
}

export function resetCooldownNoticeForTests(): void {
    lastCooldownNoticeUntil = 0;
}

/**
 * Inbox too large for an incremental cursor: keep recent mail flowing with the
 * ordinary bounded newest-N refresh (at most every 15 min) instead of looping on
 * initialization, and say so once per process where the sync activity feed shows it.
 */
let blockedNoticeLogged = false;
async function degradedRecentRefresh(blocked: NonNullable<DeltaInitState['blocked']>): Promise<void> {
    if (!blockedNoticeLogged) {
        blockedNoticeLogged = true;
        console.warn(`[Outlook] Incremental sync unavailable: inbox exceeds the ${DELTA_MAX_PAGES}-page initialization limit. Showing the newest messages only; retrying initialization after ${blocked.until}.`);
        try {
            await serviceLogger.log({
                type: 'progress',
                service: 'outlook',
                runId: 'outlook_init_blocked',
                level: 'warn',
                message: 'Outlook sync is incomplete: the inbox is too large for incremental sync. Only the newest messages are kept up to date.',
                details: { reason: blocked.reason, pagesWalked: blocked.pages, retryAfter: blocked.until },
            });
        } catch { /* best-effort: the console warning above already records it */ }
    }
    const last = Date.parse(blocked.last_refresh ?? '');
    if (Number.isFinite(last) && Date.now() - last < RECENT_BACKFILL_INTERVAL_MS) return;
    // Stamp the ATTEMPT first: a refresh that keeps failing must not retry every cycle.
    const fresh = loadState();
    if (fresh.delta_init?.blocked) {
        saveState({ ...fresh, delta_init: { ...fresh.delta_init, blocked: { ...fresh.delta_init.blocked, last_refresh: new Date().toISOString() } } });
    }
    await fullSync({ degraded: true });
}

export async function performSync(): Promise<void> {
    if (!fs.existsSync(SYNC_DIR)) fs.mkdirSync(SYNC_DIR, { recursive: true });
    if (!fs.existsSync(ATTACHMENTS_DIR)) fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });

    const cooldownMs = outlookRateLimitCooldownMs();
    if (cooldownMs > 0) {
        console.log(`[Outlook] rate-limit cooldown active — skipping sync for another ${Math.ceil(cooldownMs / 1000)}s`);
        await logRateLimitCooldownNotice(cooldownMs);
        return;
    }

    try {
      try {
        const state = loadState();
        const cacheMissing = !fs.existsSync(CACHE_DIR) || fs.readdirSync(CACHE_DIR).length === 0;
        const gapMs = state.last_sync ? Date.now() - new Date(state.last_sync).getTime() : 0;
        const gapTooLarge = gapMs > LOOKBACK_DAYS * 24 * 60 * 60 * 1000;

        // A persisted cursor must be a Graph URL; anything else is discarded.
        if (state.deltaLink && !isGraphCursorUrl(state.deltaLink)) {
            console.warn('[Outlook] Persisted delta link is not a Graph URL — discarding it.');
            saveState({ ...state, deltaLink: undefined });
            state.deltaLink = undefined;
        }

        const blocked = state.deltaLink ? undefined : state.delta_init?.blocked;
        if (blocked && Date.parse(blocked.until) > Date.now()) {
            await degradedRecentRefresh(blocked);
        } else if (!state.deltaLink) {
            if (blocked) saveState({ ...loadState(), delta_init: undefined }); // the wait is over: one fresh attempt
            const backoffMs = initBackoffRemainingMs(blocked ? loadState() : state);
            if (backoffMs > 0) {
                console.log(`[Outlook] Delta initialization backing off for another ${Math.ceil(backoffMs / 1000)}s.`);
                return;
            }
            console.log(state.delta_init
                ? '[Outlook] Resuming delta initialization...'
                : '[Outlook] No delta link found, initializing delta sync...');
            await fullSync();
        } else if (cacheMissing) {
            console.log('[Outlook] Delta link present but inbox cache empty — running full sync to backfill snapshots...');
            await fullSync();
        } else if (gapTooLarge) {
            console.log(`[Outlook] Last sync older than ${LOOKBACK_DAYS} days — running count-bounded full sync instead of delta replay...`);
            saveState({ ...loadState(), deltaLink: undefined, delta_init: undefined });
            await fullSync();
        } else {
            await deltaSync(state.deltaLink);
        }
      } finally {
        // Recorded conversations (and the operator's requeue request) are serviced even in cycles where
        // initialization / full sync throws or is backing off; a failure here must not mask the original.
        // (Not while Graph is throttled: the shared PR #1156 cooldown may have just been armed.)
        if (outlookRateLimitCooldownMs() === 0) {
          try { await retryPendingConversations(); } catch (retryError) { console.error('[Outlook] Retrying recorded conversations failed:', retryError); }
        }
      }

        // Quota-tight: keep heavy maintenance passes paused during a cooldown
        // or the 60s grace right after one.
        // pruneInboxCache lists the ENTIRE inbox (500 per page): never while a huge inbox is still
        // being initialized or is blocked from incremental sync (2026-12-09).
        if (!outlookQuotaTight()) {
            if (!loadState().delta_init) await pruneInboxCache();
            await sweepUnclassifiedSnapshots();
        }

        console.log('[Outlook] Sync completed.');
    } catch (error) {
        console.error('[Outlook] Error during sync:', error);
    }
}

// --- Thread actions ---

interface ConversationMessageRef {
    id: string;
    parentFolderId?: string;
    isRead?: boolean;
    isDraft?: boolean;
}

async function fetchConversationMessageRefs(conversationId: string): Promise<ConversationMessageRef[]> {
    const filter = encodeURIComponent(`conversationId eq '${filterLiteral(conversationId)}'`);
    const messages = await graphGetAllPages<GraphMessage>(
        `/me/messages?$filter=${filter}&$top=100&$select=id,parentFolderId,isRead,isDraft`,
    );
    return messages.filter((m): m is GraphMessage & { id: string } => !!m.id);
}

export async function archiveThread(threadId: string): Promise<ThreadActionResult> {
    try {
        const folders = await getFolderIds();
        const refs = await fetchConversationMessageRefs(threadId);
        const inInbox = refs.filter((m) => folders.inbox && m.parentFolderId === folders.inbox);
        for (const msg of inInbox) {
            await OutlookClientFactory.graphFetch(`/me/messages/${encodeURIComponent(msg.id)}/move`, {
                method: 'POST',
                body: JSON.stringify({ destinationId: 'archive' }),
            });
        }
        deleteCachedSnapshot(threadId);
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function trashThread(threadId: string): Promise<ThreadActionResult> {
    try {
        const folders = await getFolderIds();
        const refs = await fetchConversationMessageRefs(threadId);
        const targets = refs.filter((m) => !folders.deleteditems || m.parentFolderId !== folders.deleteditems);
        for (const msg of targets) {
            await OutlookClientFactory.graphFetch(`/me/messages/${encodeURIComponent(msg.id)}/move`, {
                method: 'POST',
                body: JSON.stringify({ destinationId: 'deleteditems' }),
            });
        }
        deleteCachedSnapshot(threadId);
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function markThreadRead(threadId: string, read: boolean = true): Promise<ThreadActionResult> {
    try {
        const refs = await fetchConversationMessageRefs(threadId);
        const targets = refs.filter((m) => !m.isDraft && (m.isRead ?? false) !== read);
        for (const msg of targets) {
            await OutlookClientFactory.graphFetch(`/me/messages/${encodeURIComponent(msg.id)}`, {
                method: 'PATCH',
                body: JSON.stringify({ isRead: read }),
            });
        }
        mirrorThreadReadState(threadId, read);
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

/**
 * Ensure an attachment referenced by a snapshot exists on disk, downloading it
 * on demand. Tries the stored attachment id first, falling back to matching by
 * the derived filename — ids on a cached snapshot can go stale, the name is
 * stable. (A name shared with another attachment of the message carries a hash of
 * the attachment id, see attachmentDiskNames: with a stale id that attachment is
 * reported as not found, never served another attachment's file.)
 */
export async function downloadAttachment(args: {
    messageId: string;
    savedPath: string;
    attachmentId?: string;
}): Promise<DownloadAttachmentResult> {
    try {
        const { messageId, savedPath, attachmentId } = args;
        if (!messageId || !savedPath) return { ok: false, error: 'Missing attachment reference.' };

        const absPath = path.join(WorkDir, savedPath);
        if (fs.existsSync(absPath)) return { ok: true };

        const dir = path.dirname(absPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        let data: string | null = null;
        if (attachmentId) {
            try {
                data = await fetchAttachmentBytes(messageId, attachmentId);
            } catch (err) {
                console.warn(`[Outlook] attachment fetch by id failed for ${messageId}, retrying by filename:`, err);
            }
        }

        if (!data) {
            const wanted = path.basename(savedPath);
            const metadata = await listAttachmentMetadata(messageId);
            const diskNames = attachmentDiskNames(messageId, metadata);
            const match = metadata.find((att) => att.id && diskNames.get(att.id) === wanted);
            if (!match?.id) return { ok: false, error: 'Attachment not found in message.' };
            data = await fetchAttachmentBytes(messageId, match.id);
        }

        const bytes = decodeAttachment(data);
        if (!bytes) return { ok: false, error: 'Attachment had no usable data.' };
        writeAttachmentFile(absPath, bytes);
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

/**
 * Full-text search across the ENTIRE mailbox via Graph $search (KQL: from:,
 * subject:, received>=, hasattachment:true, quoted phrases). $search cannot be
 * combined with $orderby/$filter and caps at 250 results — sorted client-side.
 * Matching conversations are parsed into snapshots and written to the local
 * search index so repeat searches and opens are instant.
 */
export async function searchThreads(query: string, opts: { limit?: number } = {}): Promise<SearchResult> {
    const q = query.trim();
    if (!q) return { threads: [] };
    try {
        if (!(await OutlookClientFactory.getAccessToken())) {
            return { threads: [], error: 'Outlook is not connected.' };
        }
        const limit = Math.max(1, Math.min(200, opts.limit ?? 100));
        const search = encodeURIComponent(`"${q.replace(/"/g, '\\"')}"`);
        const res = await OutlookClientFactory.graphFetch<GraphListResponse<GraphMessage>>(
            `/me/messages?$search=${search}&$top=${Math.min(limit, 250)}&$select=id,conversationId,receivedDateTime`,
        );

        const conversationIds: string[] = [];
        const seen = new Set<string>();
        for (const msg of res.value ?? []) {
            const cid = msg.conversationId;
            if (!cid || seen.has(cid)) continue;
            seen.add(cid);
            conversationIds.push(cid);
        }

        const built = await Promise.all(conversationIds.map(async (conversationId) => {
            // Prefer the inbox snapshot (kept fresh by sync), then the search index.
            const inboxCached = readCachedSnapshot(conversationId);
            if (inboxCached?.snapshot && inboxCached.provider === 'outlook') return inboxCached.snapshot;
            const indexed = readSearchSnapshot(conversationId);
            if (indexed?.snapshot && indexed.provider === 'outlook') return indexed.snapshot;
            try {
                const messages = await fetchConversationMessages(conversationId);
                const parsed = await parseConversationSnapshot(conversationId, messages);
                if (parsed) writeSearchSnapshot(conversationId, parsed.fingerprint, parsed.snapshot, 'outlook');
                return parsed?.snapshot ?? null;
            } catch (err) {
                console.warn(`[Outlook search] fetch failed for ${conversationId}:`, err);
                return null;
            }
        }));

        const threads = built.filter((s): s is EmailThreadSnapshot => s !== null);
        threads.sort((a, b) => {
            const da = a.date ? Date.parse(a.date) : 0;
            const db = b.date ? Date.parse(b.date) : 0;
            return (Number.isFinite(db) ? db : 0) - (Number.isFinite(da) ? da : 0);
        });
        return { threads: threads.slice(0, limit) };
    } catch (err) {
        return { threads: [], error: err instanceof Error ? err.message : String(err) };
    }
}

// --- Compose: drafts + send ---

interface DraftBody {
    subject: string;
    bodyHtml: string;
    bodyText: string;
    to?: string;
    cc?: string;
    bcc?: string;
    isEmpty: boolean;
}

function buildDraftBody(opts: SaveDraftOptions): DraftBody {
    const replyBody = opts.threadId
        ? sanitizeReplyBody(opts.bodyHtml, opts.bodyText)
        : { bodyHtml: opts.bodyHtml.trim(), bodyText: opts.bodyText.trim() };
    return {
        subject: opts.subject,
        bodyHtml: replyBody.bodyHtml,
        bodyText: replyBody.bodyText,
        to: opts.to,
        cc: opts.cc,
        bcc: opts.bcc,
        isEmpty: !replyBody.bodyText.trim(),
    };
}

function draftPatchPayload(body: DraftBody): Record<string, unknown> {
    return {
        subject: body.subject,
        // textToHtml escapes — raw bodyText interpolated into markup would let
        // a literal "<" or "&" in the user's text ship as live HTML.
        body: { contentType: 'html', content: body.bodyHtml || textToHtml(body.bodyText) },
        toRecipients: toGraphRecipients(body.to),
        ccRecipients: toGraphRecipients(body.cc),
        bccRecipients: toGraphRecipients(body.bcc),
    };
}

async function uploadLargeAttachment(
    draftId: string,
    att: { filename: string; mimeType: string; contentBase64: string },
    bytes: Buffer,
): Promise<void> {
    const session = await OutlookClientFactory.graphFetch<{ uploadUrl?: string }>(
        `/me/messages/${encodeURIComponent(draftId)}/attachments/createUploadSession`,
        {
            method: 'POST',
            body: JSON.stringify({
                AttachmentItem: {
                    attachmentType: 'file',
                    name: att.filename,
                    contentType: att.mimeType || 'application/octet-stream',
                    size: bytes.length,
                },
            }),
        },
    );
    if (!session?.uploadUrl) throw new Error('Failed to create attachment upload session.');

    // Upload-session PUTs go to a pre-authenticated URL — no Authorization
    // header, plain fetch.
    for (let offset = 0; offset < bytes.length; offset += UPLOAD_CHUNK_BYTES) {
        const chunk = bytes.subarray(offset, Math.min(offset + UPLOAD_CHUNK_BYTES, bytes.length));
        const res = await fetch(session.uploadUrl, {
            method: 'PUT',
            headers: {
                'Content-Length': String(chunk.length),
                'Content-Range': `bytes ${offset}-${offset + chunk.length - 1}/${bytes.length}`,
            },
            body: new Uint8Array(chunk),
        });
        if (!res.ok && res.status !== 201 && res.status !== 200) {
            throw new Error(`Attachment upload failed (${res.status}).`);
        }
    }
}

async function addAttachmentsToDraft(
    draftId: string,
    attachments: Array<{ filename: string; mimeType: string; contentBase64: string }>,
): Promise<void> {
    for (const att of attachments) {
        if (!att.contentBase64) continue;
        const bytes = Buffer.from(att.contentBase64.replace(/\s+/g, ''), 'base64');
        if (bytes.length > SIMPLE_ATTACHMENT_MAX_BYTES) {
            await uploadLargeAttachment(draftId, att, bytes);
        } else {
            await OutlookClientFactory.graphFetch(`/me/messages/${encodeURIComponent(draftId)}/attachments`, {
                method: 'POST',
                body: JSON.stringify({
                    '@odata.type': '#microsoft.graph.fileAttachment',
                    name: att.filename || 'attachment',
                    contentType: att.mimeType || 'application/octet-stream',
                    contentBytes: att.contentBase64.replace(/\s+/g, ''),
                }),
            });
        }
    }
}

/** Latest non-draft message id of a conversation — the reply target. */
async function resolveReplyTargetId(threadId: string): Promise<string | null> {
    const cached = readCachedSnapshot(threadId);
    if (cached?.provider === 'outlook') {
        const last = [...cached.snapshot.messages].reverse().find((m) => m.id);
        if (last?.id) return last.id;
    }
    const refs = await fetchConversationMessageRefs(threadId);
    const nonDrafts = refs.filter((m) => !m.isDraft);
    return nonDrafts.length > 0 ? nonDrafts[nonDrafts.length - 1]!.id : null;
}

/**
 * Create a reply draft on the conversation's latest message. Exchange builds
 * the threading headers (In-Reply-To/References/conversationIndex) server-side
 * — never hand-build them. Recipients/subject/body are PATCHed over the
 * server-seeded draft, so reply vs reply-all makes no difference here.
 */
async function createConversationDraft(threadId: string): Promise<string | null> {
    const targetId = await resolveReplyTargetId(threadId);
    if (!targetId) return null;
    try {
        const draft = await OutlookClientFactory.graphFetch<GraphMessage>(
            `/me/messages/${encodeURIComponent(targetId)}/createReply`,
            { method: 'POST' },
        );
        return draft?.id ?? null;
    } catch (err) {
        console.warn(`[Outlook] createReply failed for ${threadId}:`, err);
        return null;
    }
}

async function findExistingConversationDraftId(threadId: string): Promise<string | null> {
    try {
        const filter = encodeURIComponent(`conversationId eq '${filterLiteral(threadId)}'`);
        const drafts = await OutlookClientFactory.graphFetch<GraphListResponse<GraphMessage>>(
            `/me/mailFolders/drafts/messages?$filter=${filter}&$select=id`,
        );
        return drafts.value?.[0]?.id ?? null;
    } catch {
        return null;
    }
}

async function deleteConversationDrafts(threadId: string): Promise<void> {
    try {
        const filter = encodeURIComponent(`conversationId eq '${filterLiteral(threadId)}'`);
        const drafts = await OutlookClientFactory.graphFetch<GraphListResponse<GraphMessage>>(
            `/me/mailFolders/drafts/messages?$filter=${filter}&$select=id`,
        );
        for (const draft of drafts.value ?? []) {
            if (!draft.id) continue;
            try {
                await OutlookClientFactory.graphFetch(`/me/messages/${encodeURIComponent(draft.id)}`, { method: 'DELETE' });
            } catch (err) {
                console.warn('[Outlook] Draft cleanup after send failed:', err);
            }
        }
    } catch (err) {
        console.warn('[Outlook] Draft cleanup after send failed:', err);
    }
}

export async function sendThreadReply(opts: SendReplyOptions): Promise<SendReplyResult> {
    try {
        if (!(await OutlookClientFactory.getAccessToken())) return { error: 'Outlook is not connected.' };
        if (!opts.to?.trim()) return { error: 'Add at least one recipient.' };

        const body = buildDraftBody(opts);
        if (body.isEmpty) return { error: 'Draft is empty.' };

        // One code path for replies and new mail: create a draft, PATCH the
        // content, attach files (upload sessions above 3 MB), then send.
        let draftId: string | null = null;
        if (opts.threadId) {
            draftId = await findExistingConversationDraftId(opts.threadId)
                ?? await createConversationDraft(opts.threadId);
        }
        if (!draftId) {
            const created = await OutlookClientFactory.graphFetch<GraphMessage>('/me/messages', {
                method: 'POST',
                body: JSON.stringify(draftPatchPayload(body)),
            });
            draftId = created?.id ?? null;
            if (!draftId) return { error: 'Failed to create outgoing message.' };
        } else {
            await OutlookClientFactory.graphFetch(`/me/messages/${encodeURIComponent(draftId)}`, {
                method: 'PATCH',
                body: JSON.stringify(draftPatchPayload(body)),
            });
        }

        const attachments = (opts.attachments ?? []).filter((a) => a.contentBase64);
        if (attachments.length > 0) {
            await syncDraftAttachments(draftId, attachments);
        }

        await OutlookClientFactory.graphFetch(`/me/messages/${encodeURIComponent(draftId)}/send`, { method: 'POST' });

        if (opts.threadId) {
            await deleteConversationDrafts(opts.threadId);
        }

        // Wake the sync loop so the cache picks up the new message.
        triggerSync();

        // /send returns 202 with no body; the draft id is the best stable
        // reference we have (callers only check truthiness).
        return { messageId: draftId };
    } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
    }
}

/**
 * Make the draft's attachments match the composer's set. Compares by
 * (name, size) and only deletes+re-adds when they differ — an unchanged set
 * (the common autosave case) costs one metadata GET, not a re-upload.
 */
async function syncDraftAttachments(
    draftId: string,
    attachments: Array<{ filename: string; mimeType: string; contentBase64: string }>,
): Promise<void> {
    const existing = await graphGetAllPages<GraphAttachment>(
        `/me/messages/${encodeURIComponent(draftId)}/attachments?$select=id,name,size`,
    );
    const wanted = attachments.map((a) => {
        const bytes = Buffer.from(a.contentBase64.replace(/\s+/g, ''), 'base64');
        return `${a.filename}|${bytes.length}`;
    }).sort();
    const have = existing.map((a) => `${a.name}|${a.size ?? 0}`).sort();
    if (wanted.length === have.length && wanted.every((w, i) => w === have[i])) return;

    for (const att of existing) {
        if (!att.id) continue;
        try {
            await OutlookClientFactory.graphFetch(
                `/me/messages/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(att.id)}`,
                { method: 'DELETE' },
            );
        } catch (err) {
            console.warn('[Outlook] stale draft attachment delete failed:', err);
        }
    }
    await addAttachmentsToDraft(draftId, attachments);
}

/**
 * Save the composer's contents as an Outlook draft. Drafts live in the user's
 * real mailbox, so they show up in every Outlook client. Passing `draftId`
 * updates in place; a stale id (deleted/sent elsewhere) falls back to
 * creating a fresh draft; a missing id with a `threadId` reuses that
 * conversation's existing draft so autosaves don't pile up duplicates.
 */
export async function saveThreadDraft(opts: SaveDraftOptions): Promise<SaveDraftResult> {
    try {
        if (!(await OutlookClientFactory.getAccessToken())) return { error: 'Outlook is not connected.' };

        const body = buildDraftBody(opts);
        if (body.isEmpty) return { error: 'Draft is empty.' };

        let draftId = opts.draftId ?? null;
        const payload = draftPatchPayload(body);

        if (draftId) {
            try {
                await OutlookClientFactory.graphFetch(`/me/messages/${encodeURIComponent(draftId)}`, {
                    method: 'PATCH',
                    body: JSON.stringify(payload),
                });
            } catch (err) {
                // Recreate only when the draft is actually gone. A transient
                // failure must NOT fall back to create — that would silently
                // pile up duplicates.
                const status = err instanceof GraphError ? err.status : undefined;
                if (status !== 404 && status !== 410) throw err;
                draftId = null;
            }
        }

        if (!draftId) {
            if (opts.threadId) {
                draftId = await findExistingConversationDraftId(opts.threadId);
                if (draftId) {
                    await OutlookClientFactory.graphFetch(`/me/messages/${encodeURIComponent(draftId)}`, {
                        method: 'PATCH',
                        body: JSON.stringify(payload),
                    });
                } else {
                    draftId = await createConversationDraft(opts.threadId);
                    if (draftId) {
                        await OutlookClientFactory.graphFetch(`/me/messages/${encodeURIComponent(draftId)}`, {
                            method: 'PATCH',
                            body: JSON.stringify(payload),
                        });
                    }
                }
            }
            if (!draftId) {
                const created = await OutlookClientFactory.graphFetch<GraphMessage>('/me/messages', {
                    method: 'POST',
                    body: JSON.stringify(payload),
                });
                draftId = created?.id ?? null;
            }
        }
        if (!draftId) return { error: 'Failed to save draft.' };

        await syncDraftAttachments(draftId, (opts.attachments ?? []).filter((a) => a.contentBase64));

        if (opts.threadId) {
            mirrorThreadDraft(opts.threadId, opts.bodyText);
        }

        return { draftId };
    } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
    }
}

/** Delete an Outlook draft by id. A missing draft is treated as success. */
export async function deleteThreadDraft(draftId: string): Promise<{ ok: boolean; error?: string }> {
    try {
        if (!(await OutlookClientFactory.getAccessToken())) return { ok: false, error: 'Outlook is not connected.' };
        await OutlookClientFactory.graphFetch(`/me/messages/${encodeURIComponent(draftId)}`, { method: 'DELETE' });
        triggerSync();
        return { ok: true };
    } catch (err) {
        const status = err instanceof GraphError ? err.status : undefined;
        if (status === 404 || status === 410) return { ok: true };
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

// In-memory cache of built draft snapshots, keyed by draft id and validated by
// lastModifiedDateTime — unchanged drafts skip the body parse.
interface DraftCacheEntry {
    lastModified: string;
    snapshot: EmailThreadSnapshot;
}
const draftListCache = new Map<string, DraftCacheEntry>();

/**
 * List the account's drafts as lightweight thread snapshots for the Drafts
 * view. `inReplyToHeader`/`referencesHeader` stay unset — the Outlook send
 * path threads server-side via createReply and never needs them.
 */
export async function listDraftThreads(): Promise<{ threads: EmailThreadSnapshot[]; error?: string }> {
    try {
        if (!(await OutlookClientFactory.getAccessToken())) {
            draftListCache.clear();
            return { threads: [], error: 'Outlook is not connected.' };
        }

        const drafts = await OutlookClientFactory.graphFetch<GraphListResponse<GraphMessage>>(
            `/me/mailFolders/drafts/messages?$top=50&$select=${MESSAGE_SELECT}`,
            { headers: { Prefer: HTML_BODY_PREFER } },
        );

        const seen = new Set<string>();
        const threads: EmailThreadSnapshot[] = [];
        for (const msg of drafts.value ?? []) {
            if (!msg.id) continue;
            seen.add(msg.id);
            const lastModified = msg.lastModifiedDateTime ?? '';
            const cached = draftListCache.get(msg.id);
            if (cached && lastModified && cached.lastModified === lastModified) {
                threads.push(cached.snapshot);
                continue;
            }

            const isHtml = msg.body?.contentType !== 'text';
            const rawContent = msg.body?.content ?? '';
            const body = stripQuotedReplyText(normalizeBody(isHtml ? htmlToMarkdownBody(rawContent) : plainTextBody(rawContent)));
            const snapshot: EmailThreadSnapshot = {
                threadId: msg.conversationId || msg.id,
                threadUrl: msg.webLink || 'https://outlook.office.com/mail/drafts',
                subject: msg.subject || '',
                from: formatAddress(msg.from) || '',
                to: formatAddressList(msg.toRecipients) || '',
                date: msg.lastModifiedDateTime || msg.receivedDateTime || '',
                latest_email: body,
                gmail_draft: body || undefined,
                draftId: msg.id,
                unread: false,
                messages: [{
                    id: msg.id,
                    from: formatAddress(msg.from) || '',
                    to: formatAddressList(msg.toRecipients) || '',
                    cc: formatAddressList(msg.ccRecipients),
                    date: msg.lastModifiedDateTime || msg.receivedDateTime || '',
                    subject: msg.subject || '',
                    body,
                    bodyHtml: isHtml && rawContent ? rawContent : undefined,
                    messageIdHeader: msg.internetMessageId ?? undefined,
                    isDraft: true,
                }],
            };
            if (lastModified) draftListCache.set(msg.id, { lastModified, snapshot });
            threads.push(snapshot);
        }

        for (const key of draftListCache.keys()) {
            if (!seen.has(key)) draftListCache.delete(key);
        }

        threads.sort((a, b) => {
            const da = a.date ? Date.parse(a.date) : 0;
            const db = b.date ? Date.parse(b.date) : 0;
            return (Number.isFinite(db) ? db : 0) - (Number.isFinite(da) ? da : 0);
        });
        return { threads };
    } catch (err) {
        return { threads: [], error: err instanceof Error ? err.message : String(err) };
    }
}

export async function init() {
    console.log('Starting Outlook Sync (TS)...');
    console.log(`Will sync every ${SYNC_INTERVAL_MS / 1000} seconds.`);

    while (true) {
        try {
            const hasCredentials = await OutlookClientFactory.hasValidCredentials(REQUIRED_SCOPE);
            if (!hasCredentials) {
                console.log('Microsoft OAuth credentials not available or missing required Mail scope. Sleeping...');
            } else {
                await performSync();
            }
        } catch (error) {
            console.error('[Outlook] Error in main loop:', error);
        }

        // An active rate-limit cooldown stretches the sleep to Microsoft Graph's
        // own deadline (or our ladder wait) — without it the loop wakes every 30s
        // mid-lockout, repeatedly slamming Graph and prolonging the lockout.
        const cooldownMs = outlookRateLimitCooldownMs();
        if (cooldownMs > 0) await logRateLimitCooldownNotice(cooldownMs);
        const sleepMs = Math.max(SYNC_INTERVAL_MS, cooldownMs > 0 ? cooldownMs + 1_000 : 0);
        await interruptibleSleep(sleepMs);
    }
}

/** The Outlook implementation of the provider-agnostic email interface. */
export const outlookEmailProvider: EmailProvider = {
    id: 'microsoft',
    triggerSync,
    sendThreadReply,
    saveThreadDraft,
    deleteThreadDraft,
    listDraftThreads,
    searchThreads,
    archiveThread,
    trashThread,
    markThreadRead,
    downloadAttachment,
    getAccountEmail,
    getAccountName,
    getConnectionStatus,
    searchSentContacts,
    warmSentContacts,
};
