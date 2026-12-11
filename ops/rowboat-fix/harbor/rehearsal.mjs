#!/usr/bin/env node
// Harbor migration rehearsal on SYNTHETIC data (2026-12-11). Exits non-zero if any check fails.
//
//   env: OLD_SERVER_DIR  packages/server of the Harbor build that produced the baseline (the release in use; its dist/ is run)
//        NEW_SERVER_DIR  packages/server of the Harbor build being rehearsed (its OFFICIAL migrate() is called; nothing is redefined)
//        NEW_CLIENT_DIST the built @x/spaces-client entry (dist/index.js) of the candidate Core, used to seed
//        PGBASE          postgres://user:pw@host:5432   (a PostgreSQL server that may be written to: scratch databases are created on it)
//        ISSUER          the synthetic authorization server (fake-as.mjs) reachable from here
//        REPORT          where the JSON report is written (default /tmp/harbor-rehearsal-report.json)
//        SCALE           rows per big table for the lock/duration test (default 200000)
//
// What it does, in order (each database is a clone of the baseline, so every case starts from the same state):
//  A  builds the baseline with the OLD build exactly as the release did (its own migrations, one org through the real API, seeded through
//     the candidate Core's client), adds a backfill marker, agent-connection rows with workspace ids, and digests every table;
//  B  applies the nine pending official migrations one stage at a time with the checks the owner asked for, seeding Slack-shaped records
//     between the stages the way the restructuring migrations expect them, and records durations and the table locks each one takes;
//  C  breaks things on purpose: a migration that fails at its first statement, one that fails AFTER earlier statements of the same
//     migration ran, two concurrent migrators, and a backend killed in the middle of an index build; recovery must give the same schema;
//  D  measures index builds on large synthetic tables and how long a concurrent writer is blocked.
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import fs from 'node:fs';
import { buildBaseline } from './baseline.mjs';

const { OLD_SERVER_DIR, NEW_SERVER_DIR, NEW_CLIENT_DIST, PGBASE, ISSUER } = process.env;
const REPORT = process.env.REPORT ?? '/tmp/harbor-rehearsal-report.json';
const SCALE = Number(process.env.SCALE ?? 200000);
for (const [k, v] of Object.entries({ OLD_SERVER_DIR, NEW_SERVER_DIR, NEW_CLIENT_DIST, PGBASE, ISSUER })) if (!v) { console.error(`missing ${k}`); process.exit(2); }
const oldH = await import(`file://${OLD_SERVER_DIR}/dist/index.js`);
const newH = await import(`file://${NEW_SERVER_DIR}/dist/index.js`);
const { SpacesClient } = await import(`file://${NEW_CLIENT_DIST}`);
const pg = createRequire(`${NEW_SERVER_DIR}/package.json`)('pg');

const PENDING = ['067-slack-prepare-org-members', '078-space-agent-wake-ups', '079-org-slack-imports', '080-verified-profile-email', '081-slack-email-links',
  '082-slack-suggestion-review', '083-connection-thread-workspace', '084-memberships-by-member', '085-session-title-search'];
const MARKER = 'backfill:017-mentions:org-synthetic-0001';
const results = []; const report = { checks: results, timings: {}, locks: {}, scale: {} };
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); return !!ok; };
const url = (name) => `${PGBASE}/${name}`;
const admin = new pg.Pool({ connectionString: url('postgres'), max: 2 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function createDb(name, template) {
  await admin.query('select pg_terminate_backend(pid) from pg_stat_activity where datname in ($1, $2) and pid <> pg_backend_pid()', [name, template ?? name]);
  await admin.query(`drop database if exists ${name}`);
  await admin.query(`create database ${name}${template ? ` template ${template}` : ''}`);
}
const withPg = async (name, fn) => { const c = new pg.Client({ connectionString: url(name) }); await c.connect(); try { return await fn(c); } finally { await c.end(); } };
const q = (c, text, params) => c.query(text, params).then((r) => r.rows);

async function digests(c) {
  const out = {};
  for (const { tablename: t } of await q(c, "select tablename from pg_tables where schemaname = 'public' order by 1")) {
    if (t === 'schema_migrations') continue;
    const [r] = await q(c, `select count(*)::int as n, md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as d from public."${t}" t`);
    out[t] = `${r.n}:${r.d}`;
  }
  return out;
}
async function catalog(c) {
  const tables = (await q(c, "select tablename as v from pg_tables where schemaname = 'public' order by 1")).map((r) => r.v);
  const columns = (await q(c, "select table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '') as v from information_schema.columns where table_schema = 'public' order by 1")).map((r) => r.v);
  const indexes = (await q(c, "select tablename || ' ' || indexdef as v from pg_indexes where schemaname = 'public' order by 1")).map((r) => r.v);
  const constraints = (await q(c, "select conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) as v from pg_constraint where connamespace = 'public'::regnamespace order by 1")).map((r) => r.v);
  return { tables, columns, indexes, constraints };
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const added = (before, after) => Object.fromEntries(Object.keys(after).map((k) => [k, after[k].filter((v) => !before[k].includes(v))]));
const ledger = (c) => q(c, 'select id, applied_at from schema_migrations order by id');

// a SqlDb that records, for every migration that actually applied, the table locks its transaction held at the end
function recording(db, sink) {
  return {
    query: (t, p) => db.query(t, p), exec: (t) => db.exec(t), close: () => db.close(),
    withTransaction: (fn) => db.withTransaction(async (tx) => {
      const [{ c: before }] = await tx.query('select count(*)::int as c from schema_migrations');
      const r = await fn(tx);
      const [{ c: after }] = await tx.query('select count(*)::int as c from schema_migrations');
      if (after > before) {
        const [{ id }] = await tx.query('select id from schema_migrations order by applied_at desc, id desc limit 1');
        sink[id] = (await tx.query("select c.relname as t, l.mode as m from pg_locks l join pg_class c on c.oid = l.relation where l.pid = pg_backend_pid() and c.relnamespace = 'public'::regnamespace and c.relkind in ('r','i') order by 1, 2")).map((x) => `${x.t}:${x.m}`);
      }
      return r;
    }),
  };
}
const timed = async (label, fn) => { const t = performance.now(); try { return await fn(); } finally { report.timings[label] = Math.round(performance.now() - t); } };

// ------------------------------------------------------------------------------------------------------------------------------------
console.log('== 0. the server');
const ver = (await q(admin, 'show server_version'))[0].server_version;
check('the database server is PostgreSQL 17.12', ver.startsWith('17.12'), ver);
report.postgres = ver;

console.log('== A. the baseline: what the release in use created, built by the release\'s own build');
const mint = async (sub, email, name) => (await fetch(`${ISSUER}/mint?sub=${sub}${email ? `&email=${email}` : ''}${name ? `&name=${encodeURIComponent(name)}` : ''}`)).text();
check('the synthetic authorization server answers', (await fetch(`${ISSUER}/jwks`)).ok);
await createDb('h_base');
const HOST = 'org1.spaces.test';
const { ids, orgId } = await buildBaseline({ oldH, SpacesClient, dbUrl: url('h_base'), issuer: ISSUER, host: HOST, mint, marker: MARKER });
const base = await withPg('h_base', async (c) => ({ digests: await digests(c), catalog: await catalog(c), ledger: await ledger(c),
  tables: (await q(c, "select count(*)::int as n from pg_tables where schemaname = 'public'"))[0].n,
  counts: Object.fromEntries(await Promise.all(['members', 'spaces', 'memberships', 'messages', 'events'].map(async (t) => [t, (await q(c, `select count(*)::int as n from ${t}`))[0].n]))) }));
const official = base.ledger.filter((r) => !r.id.startsWith('backfill:'));
check('the baseline ledger holds the release\'s official migrations through 077 and no 025', official.length === oldH.MIGRATIONS.length && official.at(-1).id.startsWith('077-') && !official.some((r) => r.id.startsWith('025')), `${official.length} migrations, last ${official.at(-1).id}`);
check('none of the nine pending migrations is in the baseline ledger', PENDING.every((id) => !base.ledger.some((r) => r.id === id)));
check('the synthetic backfill marker is in the ledger', base.ledger.some((r) => r.id === MARKER));
check('the baseline has no slack, wake-up or profile tables and no session-title search index', !base.catalog.tables.some((t) => /slack|wake_up|profile_emails|verified_profile/.test(t)) && !base.catalog.indexes.some((i) => i.includes('messages_session_search')));
check('the baseline has rows in the five core tables (members, spaces, memberships, messages, events)', Object.values(base.counts).every((n) => n > 0), JSON.stringify(base.counts));
console.log(`      (${base.tables} public tables)`);
report.baseline = { tables: base.tables, counts: base.counts, officialMigrations: official.length, last: official.at(-1).id };

console.log('== B. the nine pending official migrations, one stage at a time');
await createDb('h_run', 'h_base');
const runDb = newH.postgresDb(url('h_run'));
const locks = {};
const rdb = recording(runDb, locks);
const step = async (id) => { const t = performance.now(); await newH.migrate(rdb, { upTo: id }); report.timings[id] = Math.round(performance.now() - t); };
const probe = (fn) => withPg('h_run', fn);

// 067
const insertSlack = async (c) => {
  const job = { updatedAt: '2026-12-10T10:00:00.000Z', channels: [{ spaceId: ids.spaces.eng, status: 'imported', source: { memberIds: [ids.members.admin, ids.members.bob] } }, { spaceId: ids.spaces.town, status: 'failed', source: { memberIds: ['ignored'] } }] };
  await q(c, 'insert into slack_import_jobs (id, owner_id, dedupe_key, job, payload, org_id) values ($1,$2,$3,$4,$5,$6)', ['job-synthetic-1', ids.members.admin, 'dedupe-1', JSON.stringify(job), null, orgId]);
  await q(c, 'insert into slack_import_sources (owner_id, workspace, channel_id, space_id, org_id) values ($1,$2,$3,$4,$5)', [ids.members.admin, 'T-SYNTH', 'C-ENG', ids.spaces.eng, orgId]);
  await q(c, 'insert into slack_import_sources (owner_id, workspace, channel_id, space_id, org_id) values ($1,$2,$3,$4,$5)', [ids.members.admin, 'T-SYNTH', 'C-TOWN', ids.spaces.town, orgId]);
  await q(c, 'insert into slack_profile_links (space_id, workspace, user_id, member_id, org_id) values ($1,$2,$3,$4,$5)', [ids.spaces.eng, 'T-SYNTH', 'U-BOB', ids.members.bob, orgId]);
};
const cat0 = base.catalog;
await step('067-slack-prepare-org-members');
await probe(async (c) => {
  check('067 recorded in the ledger', (await ledger(c)).some((r) => r.id === '067-slack-prepare-org-members'));
  check('067 did nothing to the schema (its conditional operations found nothing to act on)', same(await catalog(c), cat0));
  check('067 changed no row of any table', same(await digests(c), base.digests));
});
// 078
await step('078-space-agent-wake-ups');
await probe(async (c) => {
  const t = (await q(c, "select tablename from pg_tables where schemaname = 'public' and tablename like 'space_agent_wake%' order by 1")).map((r) => r.tablename);
  check('078 created the two wake-up tables, empty', same(t, ['space_agent_wake_runs', 'space_agent_wake_ups']) && (await q(c, 'select (select count(*) from space_agent_wake_ups) + (select count(*) from space_agent_wake_runs) as n'))[0].n == 0);
});
// 079
await step('079-org-slack-imports');
await probe(async (c) => {
  const t = (await q(c, "select tablename from pg_tables where schemaname = 'public' and tablename like 'slack_%' order by 1")).map((r) => r.tablename);
  check('079 created the three Slack tables', same(t, ['slack_import_jobs', 'slack_import_sources', 'slack_profile_links']), t.join(','));
  await insertSlack(c);
  check('synthetic Slack import records inserted between 079 and 080', (await q(c, 'select count(*)::int as n from slack_import_sources'))[0].n === 2);
  let dup = false; try { await q(c, 'insert into slack_import_jobs (id, owner_id, dedupe_key, job, org_id) values ($1,$2,$3,$4,$5)', ['job-dup', ids.members.admin, 'dedupe-1', '{}', orgId]); } catch { dup = true; }
  check('079\'s unique index on (org_id, dedupe_key) rejects a duplicate import', dup);
});
// 080, 081
await step('080-verified-profile-email');
await probe(async (c) => {
  await q(c, 'insert into verified_profile_emails (org_id, member_id, email, issued_at) values ($1,$2,$3,$4)', [orgId, ids.members.bob, 'bob@example.test', 1765000000000]);
  check('080 created verified_profile_emails; a synthetic row inserted', (await q(c, 'select count(*)::int as n from verified_profile_emails'))[0].n === 1);
});
await step('081-slack-email-links');
await probe(async (c) => {
  await q(c, 'insert into slack_email_links (org_id, space_id, workspace, user_id, approved_by, email_hash, notify_on_match, notice_id) values ($1,$2,$3,$4,$5,$6,$7,$8)', [orgId, ids.spaces.eng, 'T-SYNTH', 'U-BOB', ids.members.admin, 'hash-bob', true, 'notice-1']);
  await q(c, 'insert into slack_email_links (org_id, space_id, workspace, user_id, approved_by, email_hash, notify_on_match, notice_id) values ($1,$2,$3,$4,$5,$6,$7,$8)', [orgId, ids.spaces.town, 'T-SYNTH', 'U-CAROL', ids.members.admin, null, false, null]);
  check('081 created slack_email_links; two synthetic suggestion rows inserted', (await q(c, 'select count(*)::int as n from slack_email_links'))[0].n === 2);
});
// 082
await step('082-slack-suggestion-review');
await probe(async (c) => {
  const tables = (await q(c, "select tablename from pg_tables where schemaname = 'public' order by 1")).map((r) => r.tablename);
  check('082 renamed verified_profile_emails to profile_emails and slack_email_links to slack_suggestions', tables.includes('profile_emails') && tables.includes('slack_suggestions') && !tables.includes('verified_profile_emails') && !tables.includes('slack_email_links'));
  const pe = await q(c, 'select * from profile_emails');
  check('082 kept the profile email row and dropped only issued_at', pe.length === 1 && pe[0].email === 'bob@example.test' && !('issued_at' in pe[0]));
  const ss = await q(c, 'select * from slack_suggestions order by user_id');
  check('082 kept both suggestion rows with their keys and email hash, and dropped approved_by, notify_on_match and notice_id', ss.length === 2 && ss[0].user_id === 'U-BOB' && ss[0].email_hash === 'hash-bob' && ss[1].user_id === 'U-CAROL' && ss[1].email_hash === null && ['approved_by', 'notify_on_match', 'notice_id'].every((k) => !(k in ss[0])) && ['name', 'deactivated', 'dismissed_match'].every((k) => k in ss[0]));
  const src = await q(c, 'select channel_id, member_ids from slack_import_sources order by channel_id');
  check('082 backfilled member_ids from the latest IMPORTED job for the space, and [] for the space whose job failed', JSON.stringify(src[0].member_ids) === JSON.stringify([ids.members.admin, ids.members.bob]) && JSON.stringify(src[1].member_ids) === '[]', JSON.stringify(src.map((r) => r.member_ids)));
  check('082 left the Slack job and profile-link rows as they were', (await q(c, 'select count(*)::int as n from slack_import_jobs'))[0].n === 1 && (await q(c, 'select count(*)::int as n from slack_profile_links'))[0].n === 1);
});
// 083, 084, 085
await step('083-connection-thread-workspace');
await step('084-memberships-by-member');
await step('085-session-title-search');
const finalRun = await probe(async (c) => {
  const idx = await q(c, "select indexname, indexdef, i.indisvalid as valid, i.indisready as ready from pg_indexes x join pg_class k on k.relname = x.indexname join pg_index i on i.indexrelid = k.oid where schemaname = 'public' and indexname in ('agent_connection_threads_workspace','memberships_member','messages_session_search','messages_session_idx') order by 1");
  const by = Object.fromEntries(idx.map((r) => [r.indexname, r]));
  check('083 built agent_connection_threads_workspace on the workspace-id expression, partial on data ? workspaceId, valid', by.agent_connection_threads_workspace?.valid && /workspaceId/.test(by.agent_connection_threads_workspace.indexdef) && /\?/.test(by.agent_connection_threads_workspace.indexdef));
  check('084 built memberships_member on (member_id, space_id), valid', by.memberships_member?.valid && /member_id, space_id/.test(by.memberships_member.indexdef));
  check('085 built messages_session_search as a GIN expression index on to_tsvector(session_title), partial, valid', by.messages_session_search?.valid && /USING gin/i.test(by.messages_session_search.indexdef) && /to_tsvector/.test(by.messages_session_search.indexdef) && /session_title IS NOT NULL/i.test(by.messages_session_search.indexdef));
  check('the existing B-tree messages_session_idx is still there (it is not replaced)', !!by.messages_session_idx?.valid);
  await q(c, 'set enable_seqscan = off');
  const plan = (await q(c, "explain select id from messages where session_title is not null and to_tsvector('simple', session_title) @@ plainto_tsquery('simple', 'zebra')")).map((r) => r['QUERY PLAN']).join('\n');
  check('the planner can use the new GIN index for a session-title search', /messages_session_search/.test(plan));
  const hits = await q(c, "select count(*)::int as n from messages where session_title is not null and to_tsvector('simple', session_title) @@ plainto_tsquery('simple', 'zebra')");
  check('the title search finds the synthetic session titles (2 spaces\' roots)', hits[0].n === 2, `${hits[0].n}`);
  return { digests: await digests(c), catalog: await catalog(c), ledger: await ledger(c) };
});
const removed = Object.fromEntries(Object.keys(base.catalog).map((k) => [k, base.catalog[k].filter((v) => !finalRun.catalog[k].includes(v))]));
check('nothing of the baseline schema was removed or altered: every baseline table, column (type, nullability, default), index and constraint is still there, unchanged', Object.values(removed).every((a) => a.length === 0), JSON.stringify(removed).slice(0, 200));
const dg = finalRun.digests;
const changedTables = Object.keys(base.digests).filter((t) => dg[t] !== base.digests[t]);
check('every original synthetic row of every one of the baseline tables is intact (count and content digest per table)', changedTables.length === 0, changedTables.join(',') || `${Object.keys(base.digests).length} tables compared`);
const newLedger = finalRun.ledger;
check('every original ledger row is unchanged (id and timestamp), including the backfill marker', base.ledger.every((r) => newLedger.some((n) => n.id === r.id && n.applied_at === r.applied_at)));
const addedLedger = newLedger.filter((n) => !base.ledger.some((r) => r.id === n.id));
check('exactly the nine pending migrations were recorded, once each, with valid timestamps in application order', same(addedLedger.map((r) => r.id).sort(), [...PENDING].sort()) && addedLedger.every((r) => !Number.isNaN(Date.parse(r.applied_at))) && same([...addedLedger].sort((a, b) => a.applied_at.localeCompare(b.applied_at)).map((r) => r.id), PENDING));
await newH.migrate(runDb);
const again = await probe((c) => ledger(c));
check('running the migration ladder again applies nothing (the ledger is identical)', same(again, newLedger));
report.newObjects = added(base.catalog, finalRun.catalog);
report.locks = locks;
for (const id of PENDING) console.log(`      ${id}: ${report.timings[id] ?? '?'} ms; table locks held at commit: ${(locks[id] ?? []).join(', ') || '(none on public tables)'}`);
const refCatalog = finalRun.catalog;
await runDb.close();

console.log('== C. failure and recovery (each case starts from a clone of the baseline)');
// C1: fails at the first statement of 081 after 078-080 committed
await createDb('h_f1', 'h_base');
{
  const db = newH.postgresDb(url('h_f1'));
  await newH.migrate(db, { upTo: '080-verified-profile-email' });
  await withPg('h_f1', (c) => q(c, 'create table slack_email_links (blocker int)'));
  let err = null; try { await newH.migrate(db); } catch (e) { err = e; }
  await withPg('h_f1', async (c) => {
    const l = (await ledger(c)).map((r) => r.id);
    check('C1: a migration that cannot run (081) fails the whole run', !!err, err && String(err.message).slice(0, 80));
    check('C1: the migrations before it stay committed (067, 078, 079, 080) and 081 and everything after are absent from the ledger', ['067-slack-prepare-org-members', '078-space-agent-wake-ups', '079-org-slack-imports', '080-verified-profile-email'].every((x) => l.includes(x)) && ['081-slack-email-links', '082-slack-suggestion-review', '083-connection-thread-workspace', '084-memberships-by-member', '085-session-title-search'].every((x) => !l.includes(x)));
    check('C1: the failed migration left none of its own objects behind', (await q(c, "select count(*)::int as n from pg_indexes where indexname = 'slack_email_links_pending'"))[0].n === 0);
    await q(c, 'drop table slack_email_links');
  });
  await newH.migrate(db);
  const rec = await withPg('h_f1', async (c) => ({ catalog: await catalog(c), digests: await digests(c), ledger: await ledger(c) }));
  check('C1: after the cause is removed, re-running completes and the schema equals the uninterrupted run', same(rec.catalog, refCatalog) && PENDING.every((id) => rec.ledger.some((r) => r.id === id)));
  check('C1: recovery changed no original row', Object.keys(base.digests).every((t) => rec.digests[t] === base.digests[t]));
  await db.close();
}
// C2: fails in the MIDDLE of 082, after its first statements already ran inside the same transaction
await createDb('h_f2', 'h_base');
{
  const db = newH.postgresDb(url('h_f2'));
  await newH.migrate(db, { upTo: '081-slack-email-links' });
  await withPg('h_f2', (c) => q(c, "alter table slack_import_sources add column member_ids int"));
  let err = null; try { await newH.migrate(db); } catch (e) { err = e; }
  await withPg('h_f2', async (c) => {
    const tables = (await q(c, "select tablename from pg_tables where schemaname = 'public'")).map((r) => r.tablename);
    const cols = (await q(c, "select column_name from information_schema.columns where table_name = 'verified_profile_emails'")).map((r) => r.column_name);
    check('C2: a migration that fails after earlier statements of its own ran fails the run', !!err, err && String(err.message).slice(0, 80));
    check('C2: its earlier statements were rolled back with it (the rename and the dropped column are undone)', tables.includes('verified_profile_emails') && !tables.includes('profile_emails') && cols.includes('issued_at'));
    check('C2: 082 is not in the ledger and 083-085 did not run', !(await ledger(c)).some((r) => /^08[2-5]/.test(r.id)));
    await q(c, 'alter table slack_import_sources drop column member_ids');
  });
  await newH.migrate(db);
  const rec = await withPg('h_f2', async (c) => ({ catalog: await catalog(c), ledger: await ledger(c) }));
  check('C2: after removing the cause, re-running completes and the schema equals the uninterrupted run', same(rec.catalog, refCatalog) && PENDING.every((id) => rec.ledger.some((r) => r.id === id)));
  await db.close();
}
// C2b: fails AFTER 082's UPDATE already ran (its fifth statement: the rename target already exists); real Slack rows are present so the UPDATE did work
await createDb('h_f2b', 'h_base');
{
  const db = newH.postgresDb(url('h_f2b'));
  await newH.migrate(db, { upTo: '081-slack-email-links' });
  await withPg('h_f2b', async (c) => { await insertSlack(c); await q(c, 'create table slack_suggestions (blocker int)'); });
  const before = await withPg('h_f2b', (c) => q(c, 'select * from slack_import_sources order by channel_id'));
  let err = null; try { await newH.migrate(db); } catch (e) { err = e; }
  await withPg('h_f2b', async (c) => {
    check('C2b: a migration that fails after its UPDATE ran fails the run', !!err, err && String(err.message).slice(0, 80));
    const cols = (await q(c, "select column_name from information_schema.columns where table_name = 'slack_import_sources'")).map((r) => r.column_name);
    check('C2b: the UPDATE, the added column and every earlier statement were rolled back (no member_ids, rows byte-identical, the first rename undone)', !cols.includes('member_ids') && same(await q(c, 'select * from slack_import_sources order by channel_id'), before) && (await q(c, "select count(*)::int as n from pg_tables where tablename = 'verified_profile_emails'"))[0].n === 1);
    await q(c, 'drop table slack_suggestions');
  });
  await newH.migrate(db);
  await withPg('h_f2b', async (c) => {
    const rec = await catalog(c);
    check('C2b: after removing the cause the run completes, equals the uninterrupted schema, and the UPDATE backfilled member_ids', same(rec, refCatalog) && JSON.stringify((await q(c, 'select member_ids from slack_import_sources order by channel_id'))[1].member_ids) === '[]' && (await q(c, 'select member_ids from slack_import_sources order by channel_id'))[0].member_ids.length === 2);
  });
  await db.close();
}
// C3: two migrators at once
await createDb('h_f3', 'h_base');
{
  const a = newH.postgresDb(url('h_f3')), b = newH.postgresDb(url('h_f3'));
  const out = await Promise.allSettled([newH.migrate(a), newH.migrate(b)]);
  const rec = await withPg('h_f3', async (c) => ({ catalog: await catalog(c), ledger: await ledger(c) }));
  check('C3: two Harbors migrating at the same moment both finish (the advisory lock serializes them)', out.every((o) => o.status === 'fulfilled'), out.map((o) => o.status).join(','));
  check('C3: every migration is in the ledger exactly once and the schema equals the uninterrupted run', PENDING.every((id) => rec.ledger.filter((r) => r.id === id).length === 1) && same(rec.catalog, refCatalog));
  await a.close(); await b.close();
}

console.log(`== D. index builds on large synthetic tables (${SCALE} rows each; a scratch clone) and writers blocked meanwhile`);
await createDb('h_scale', 'h_base');
const scaleDb = newH.postgresDb(url('h_scale'));
await newH.migrate(scaleDb, { upTo: '082-slack-suggestion-review' });
async function bulk(c, table, mutate) {
  const cols = await q(c, "select column_name as n, data_type as t from information_schema.columns where table_schema = 'public' and table_name = $1 and is_generated = 'NEVER' order by ordinal_position", [table]);
  const uniq = new Set((await q(c, "select a.attname as n from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey) where i.indrelid = ('public.' || $1)::regclass and i.indisunique", [table])).map((r) => r.n));
  const sel = cols.map(({ n, t }) => mutate[n] ?? (uniq.has(n) && n !== 'space_id' && n !== 'org_id' ? (/char|text/.test(t) ? `t."${n}" || '-b' || g` : `t."${n}" + 1000 + g`) : `t."${n}"`));
  await q(c, `insert into ${table} (${cols.map((x) => `"${x.n}"`).join(',')}) select ${sel.join(',')} from ${table} t cross join generate_series(1, ${SCALE}) g where t.ctid = (select min(x.ctid) from ${table} x)`);
}
await withPg('h_scale', async (c) => {
  await q(c, "set session_replication_role = replica");   // synthetic bulk rows only: skip foreign-key checks for speed
  const t0 = performance.now();
  await bulk(c, 'messages', { session_title: "case when g % 10 = 0 then 'bulk session title ' || g else null end" });
  await bulk(c, 'agent_connection_threads', {});
  await bulk(c, 'memberships', {});
  report.scale.loadMs = Math.round(performance.now() - t0);
  for (const t of ['messages', 'agent_connection_threads', 'memberships']) await q(c, `analyze ${t}`);
  report.scale.rows = Object.fromEntries(await Promise.all(['messages', 'agent_connection_threads', 'memberships'].map(async (t) => [t, (await q(c, `select count(*)::int as n from ${t}`))[0].n])));
});
const readTable = { '083-connection-thread-workspace': 'agent_connection_threads', '084-memberships-by-member': 'memberships', '085-session-title-search': 'messages' };
const writerSql = { '083-connection-thread-workspace': ["update agent_connection_threads set updated_at = updated_at where ctid = (select min(x.ctid) from agent_connection_threads x)"],
  '084-memberships-by-member': ["update memberships set member_id = member_id where ctid = (select min(x.ctid) from memberships x)"],
  '085-session-title-search': ["update messages set session_title = session_title where ctid = (select min(x.ctid) from messages x)"] };
for (const id of ['083-connection-thread-workspace', '084-memberships-by-member', '085-session-title-search']) {
  const w = new pg.Client({ connectionString: url('h_scale') }); await w.connect(); await w.query('set session_replication_role = replica');
  const r = new pg.Client({ connectionString: url('h_scale') }); await r.connect();
  let stop = false; const wl = [], rl = [];
  const writer = (async () => { while (!stop) { const t = performance.now(); await w.query(writerSql[id][0]); wl.push(performance.now() - t); await sleep(2); } })();
  const reader = (async () => { while (!stop) { const t = performance.now(); await r.query(`select 1 from ${readTable[id]} limit 1`); rl.push(performance.now() - t); await sleep(2); } })();
  await sleep(150);
  const t = performance.now(); await newH.migrate(scaleDb, { upTo: id }); const dt = performance.now() - t;
  await sleep(150); stop = true; await Promise.all([writer, reader]); await w.end(); await r.end();
  const max = (a) => Math.round(Math.max(0, ...a));
  report.scale[id] = { buildMs: Math.round(dt), writerMaxMs: max(wl), readerMaxMs: max(rl), writerSamples: wl.length };
  console.log(`      ${id}: built in ${Math.round(dt)} ms; the concurrent single-row writer on that table waited up to ${max(wl)} ms; a concurrent reader up to ${max(rl)} ms`);
}
check('D: the three index builds completed on the large tables', ['083-connection-thread-workspace', '084-memberships-by-member', '085-session-title-search'].every((id) => report.scale[id].buildMs > 0));
const holds = (id, table, mode) => (locks[id] ?? []).includes(`${table}:${mode}`);
check('D: each of 083, 084, 085 takes a SHARE lock on its table for the whole build (blocks writers, not readers): the table locks recorded at commit', holds('083-connection-thread-workspace', 'agent_connection_threads', 'ShareLock') && holds('084-memberships-by-member', 'memberships', 'ShareLock') && holds('085-session-title-search', 'messages', 'ShareLock'));
for (const id of ['083-connection-thread-workspace', '084-memberships-by-member', '085-session-title-search']) {
  const m = report.scale[id];
  check(`D: ${id}: the build is long enough to measure (>= 100 ms on ${SCALE} rows)`, m.buildMs >= 100, `${m.buildMs} ms`);
  check(`D: ${id}: a reader of the table being indexed was never blocked (max ${m.readerMaxMs} ms)`, m.readerMaxMs < Math.max(50, m.buildMs * 0.25));
  check(`D: ${id}: a writer to that table WAS blocked for most of the build (max ${m.writerMaxMs} ms of ${m.buildMs} ms)`, m.writerMaxMs >= m.buildMs * 0.4);
}
await scaleDb.close();
// C4: a backend killed in the middle of the 085 index build
await createDb('h_f4', 'h_scale');
{
  await withPg('h_f4', async (c) => { await q(c, "delete from schema_migrations where id = '085-session-title-search'"); await q(c, 'drop index messages_session_search'); });
  const db = newH.postgresDb(url('h_f4'));
  // a killed backend makes the pg client emit an 'error' no one listens to; in Harbor that ends the process (it is restarted), here we note it
  let unhandled = 0; const onUncaught = (e) => { if (/terminat|Connection/.test(String(e?.message))) unhandled++; else throw e; };
  process.on('uncaughtException', onUncaught);
  const run = newH.migrate(db).then(() => null, (e) => e);
  let killed = 0;
  for (let i = 0; i < 80 && !killed; i++) { await sleep(25); killed = (await q(admin, "select count(*)::int as n from (select pg_terminate_backend(pid) from pg_stat_activity where datname = 'h_f4' and query like 'create index if not exists messages_session_search%') x"))[0].n; }
  const err = await run;
  await sleep(300); process.off('uncaughtException', onUncaught);
  report.killedBackendUnhandledClientError = unhandled;
  await withPg('h_f4', async (c) => {
    check('C4: a backend killed during the 085 index build fails the run', killed > 0 && !!err, `terminated ${killed}`);
    check('C4: no partial 085 remains: it is not in the ledger and no (invalid) index is left', !(await ledger(c)).some((r) => r.id === '085-session-title-search') && (await q(c, "select count(*)::int as n from pg_class where relname = 'messages_session_search'"))[0].n === 0);
  });
  await newH.migrate(db);
  await withPg('h_f4', async (c) => check('C4: re-running builds a valid index and records 085', (await q(c, "select i.indisvalid as v from pg_index i join pg_class k on k.oid = i.indexrelid where k.relname = 'messages_session_search'"))[0]?.v === true && (await ledger(c)).some((r) => r.id === '085-session-title-search')));
  await db.close();
}

console.log('== summary');
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length} passed, ${failed.length} failed`);
report.summary = { passed: results.length - failed.length, failed: failed.length };
fs.writeFileSync(REPORT, JSON.stringify(report, null, 1));
await admin.end();
process.exit(failed.length ? 1 : 0);
