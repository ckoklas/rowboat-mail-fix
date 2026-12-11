// The production-shaped SYNTHETIC baseline (2026-12-11), shared by the migration rehearsal and the image lifecycle test: the RELEASE IN USE's own
// Harbor build (oldH) migrates an empty database through its last migration and serves one org, which is seeded through the candidate Core's
// real client; then the two records a migration rehearsal needs that the API cannot make: the backfill marker, and agent-connection thread
// records (some with a workspace id, one without) for 083's index. Nothing here comes from production.
import { seedOrg } from './seed.mjs';

export async function buildBaseline({ oldH, SpacesClient, dbUrl, issuer, host, mint, marker }) {
  const db = oldH.postgresDb(dbUrl);
  const dep = await oldH.startHarborDeployment({ db, apexDomain: host.split('.').slice(1).join('.'), issuer });
  const org = await dep.createOrg({ name: 'Synthetic Org', domains: [host], issuer, firstAdmin: { iss: issuer, sub: 'sub-admin', displayName: 'Admin' } });
  const ids = await seedOrg({ SpacesClient, baseUrl: dep.url, host, mint });
  await dep.close(); await db.close();
  const db2 = oldH.postgresDb(dbUrl);
  await db2.query('insert into schema_migrations (id, applied_at) values ($1, $2) on conflict (id) do nothing', [marker, '2026-11-24T00:00:00.000Z']);
  for (const [i, ws] of [[1, 'ws-synthetic-1'], [2, 'ws-synthetic-1'], [3, null]]) {
    await db2.query('insert into agent_connection_threads (org_id, agent_id, space_id, thread_root_id, data, updated_at) values ($1,$2,$3,$4,$5,$6)',
      [org.id, ids.members.bob, ids.spaces.eng, `thread-synthetic-${i}`, JSON.stringify(ws ? { workspaceId: ws, note: 'synthetic' } : { note: 'no workspace' }), '2026-12-01T00:00:00.000Z']);
  }
  await db2.close();
  return { ids, orgId: org.id };
}
