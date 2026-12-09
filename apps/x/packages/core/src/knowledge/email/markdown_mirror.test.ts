import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { stripLeadingFrontmatter, writeEmailMarkdownIfChanged } from './markdown_mirror.js';

const BODY = '# Subject\n\n**Thread ID:** t1\n';
const STAMP = '---\nimportance: important\ncategory: correspondence\nknowledge: extract\nclassified_at: "sentinel"\n---\n\n';

function tmpMirror(name: string): { dir: string; mdPath: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `email-mirror-${name}-`));
    return { dir, mdPath: path.join(dir, 't1.md') };
}

describe('writeEmailMarkdownIfChanged', () => {
    it('writes a new mirror when none exists', () => {
        const { mdPath } = tmpMirror('new');
        expect(writeEmailMarkdownIfChanged(mdPath, BODY)).toBe(true);
        expect(fs.readFileSync(mdPath, 'utf-8')).toBe(BODY);
    });

    it('preserves bytes, frontmatter, classified_at and mtime when the body is unchanged', () => {
        const { mdPath } = tmpMirror('same');
        fs.writeFileSync(mdPath, STAMP + BODY);
        const old = new Date('2026-01-01T00:00:00Z');
        fs.utimesSync(mdPath, old, old);

        expect(writeEmailMarkdownIfChanged(mdPath, BODY)).toBe(false);
        expect(fs.readFileSync(mdPath, 'utf-8')).toBe(STAMP + BODY);
        expect(fs.statSync(mdPath).mtime).toEqual(old);
    });

    it('preserves an unstamped, unchanged mirror too', () => {
        const { mdPath } = tmpMirror('bare');
        fs.writeFileSync(mdPath, BODY);
        const old = new Date('2026-01-01T00:00:00Z');
        fs.utimesSync(mdPath, old, old);
        expect(writeEmailMarkdownIfChanged(mdPath, BODY)).toBe(false);
        expect(fs.statSync(mdPath).mtime).toEqual(old);
    });

    it('rewrites a changed body bare, so the graph builder holds it until re-stamped', () => {
        const { mdPath } = tmpMirror('changed');
        fs.writeFileSync(mdPath, STAMP + BODY);
        const next = `${BODY}\n### From: Sarah\n\nNew reply\n`;
        expect(writeEmailMarkdownIfChanged(mdPath, next)).toBe(true);
        expect(fs.readFileSync(mdPath, 'utf-8')).toBe(next);
    });

    it('surfaces unexpected filesystem errors instead of overwriting blindly', () => {
        const { dir } = tmpMirror('eisdir');
        // A directory at the mirror path: readFileSync throws EISDIR, not ENOENT.
        const asDir = path.join(dir, 'conv.md');
        fs.mkdirSync(asDir);
        expect(() => writeEmailMarkdownIfChanged(asDir, BODY)).toThrow(/EISDIR/);
        expect(fs.statSync(asDir).isDirectory()).toBe(true);
    });

    it('does not strip body content that merely resembles frontmatter', () => {
        const { mdPath } = tmpMirror('lookalike');
        // Body begins with a thematic break then text; only a *leading* closed
        // frontmatter block is metadata.
        const lookalike = '# Subject\n\n---\nnot: frontmatter\n---\n\ntext\n';
        expect(writeEmailMarkdownIfChanged(mdPath, lookalike)).toBe(true);
        expect(writeEmailMarkdownIfChanged(mdPath, lookalike)).toBe(false);
        expect(fs.readFileSync(mdPath, 'utf-8')).toBe(lookalike);
    });
});

describe('writeEmailMarkdownIfChanged atomicity', () => {
    it('leaves no temp files behind and replaces the file in one step', () => {
        const { dir, mdPath } = tmpMirror('atomic');
        writeEmailMarkdownIfChanged(mdPath, BODY);
        writeEmailMarkdownIfChanged(mdPath, `${BODY}more\n`);
        expect(fs.readdirSync(dir)).toEqual(['t1.md']);
        expect(fs.readFileSync(mdPath, 'utf-8')).toBe(`${BODY}more\n`);
    });
});

describe('stripLeadingFrontmatter', () => {
    it('drops only a leading, closed block', () => {
        expect(stripLeadingFrontmatter(STAMP + BODY)).toBe(BODY);
        expect(stripLeadingFrontmatter(BODY)).toBe(BODY);
        expect(stripLeadingFrontmatter('---\nunclosed\n' + BODY)).toBe('---\nunclosed\n' + BODY);
    });
});
