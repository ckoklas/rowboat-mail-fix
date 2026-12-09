import fs from 'fs';

/** Drop a leading YAML frontmatter block, returning just the document body. */
export function stripLeadingFrontmatter(content: string): string {
    if (!content.startsWith('---\n')) return content;
    const end = content.indexOf('\n---', 4);
    if (end === -1) return content;
    const afterClose = content.indexOf('\n', end + 4);
    if (afterClose === -1) return '';
    return content.slice(afterClose + 1).replace(/^\n+/, '');
}

/**
 * Rewrite an email markdown mirror only when its rendered body changed.
 * Classification frontmatter is not part of the provider-rendered body.
 *
 * Why: every sync cycle used to overwrite the mirror with the bare body, and
 * the follow-up classification stamp then wrote a fresh `classified_at`. The
 * graph builder hashes the whole file, so every unchanged thread looked
 * changed and was re-sent to note_creation each cycle (upstream #1480, #1239).
 * Leaving an unchanged mirror untouched keeps its bytes, mtime and stamp, so
 * the stamp's "already stamped" check holds and the graph state stays valid.
 * A changed body is still written bare so the graph builder holds it until the
 * new verdict is stamped.
 *
 * Only a missing file (first sync) is tolerated; any other read error is
 * surfaced rather than hidden behind a blind overwrite.
 *
 * Returns true when the file was written.
 *
 * Adapted from rowboatlabs/rowboat#1509 (NginxL) and #1313.
 */
export function writeEmailMarkdownIfChanged(mdPath: string, body: string): boolean {
    try {
        const existing = fs.readFileSync(mdPath, 'utf-8');
        if (stripLeadingFrontmatter(existing) === body) return false;
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    // Write-then-rename: the graph builder reads these files concurrently and
    // must never see a truncated body (the old in-place write could expose one).
    const tmp = `${mdPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, mdPath);
    return true;
}
