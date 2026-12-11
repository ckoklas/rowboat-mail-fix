// SYNTHETIC data for Harbor tests (2026-12-11): one org, three spaces, two people, threads with session titles, a topic, files, and
// a word ("zebra") that appears in every kind of searchable thing in every space, so a search that reports the wrong space, or leaks a
// space the caller is not in, is visible. Seeded through the real SpacesClient, so the data is exactly what Core would write.
// Nothing here is, or is derived from, production data.
export function clientFor(SpacesClient, baseUrl, host, token) {
  return new SpacesClient({ baseUrl, token, fetchImpl: (url, init) => fetch(url, { ...init, headers: { ...(init?.headers ?? {}), 'x-forwarded-host': host } }) });
}

export async function seedOrg({ SpacesClient, baseUrl, host, mint }) {
  const admin = clientFor(SpacesClient, baseUrl, host, await mint('sub-admin', 'admin@example.test', 'Admin'));
  const eng = await admin.createSpace('Engineering', 'private');   // admin and bob
  const design = await admin.createSpace('Design', 'private');     // admin only: bob must never see anything from it
  const town = await admin.createSpace('Town hall', 'open');       // everyone
  const invite = await admin.createInvite({ spaceIds: [eng.id] });
  const bob = clientFor(SpacesClient, baseUrl, host, await mint('sub-bob', 'bob@example.test', 'Bob'));
  await bob.acceptInvite(invite.token);
  const adminMe = (await admin.me()).member, bobMe = (await bob.me()).member;

  const say = async (c, space, body, threadRoot) => (await c.postMessage(space.id, { body, actingMode: 'direct', ...(threadRoot ? { threadRoot } : {}) })).message;
  const engRoot = await say(admin, eng, 'zebra migration plan for the engineering team');
  await say(bob, eng, 'zebra rollout needs a rollback step', engRoot.id);
  await say(admin, eng, 'second zebra note on the same thread', engRoot.id);
  const engLoose = await say(bob, eng, 'unrelated lunch plans, no animals here');
  await admin.setSession(eng.id, engRoot.id, { title: 'Zebra migration session' });
  const designRoot = await say(admin, design, 'zebra palette for the design review');
  await say(admin, design, 'zebra stripes are a brand risk', designRoot.id);
  await admin.setSession(design.id, designRoot.id, { title: 'Zebra palette session' });
  await admin.joinSpace(town.id); await bob.joinSpace(town.id);   // an open space is joined, not invited to
  const townRoot = await say(admin, town, 'zebra all-hands on Friday');
  await say(bob, town, 'zebra cake in the kitchen', townRoot.id);
  const topic = await admin.createTopic(design.id, { title: 'Zebra design review', body: 'Topic body about the zebra review.', actingMode: 'direct' });
  const engFile = await admin.createAsset(eng.id, { path: 'notes/zebra-plan.md', newContent: '# Zebra plan\nThe zebra migration runs on Friday.', actingMode: 'direct' });
  const designFile = await admin.createAsset(design.id, { path: 'design/zebra-spec.md', newContent: '# Zebra spec\nStripes and palettes.', actingMode: 'direct' });
  const townFile = await admin.createAsset(town.id, { path: 'handbook/zebra-policy.md', newContent: '# Zebra policy\nBe kind to zebras.', actingMode: 'direct' });
  return {
    spaces: { eng: eng.id, design: design.id, town: town.id },
    members: { admin: adminMe.id, bob: bobMe.id },
    messages: { engRoot: engRoot.id, engLoose: engLoose.id, designRoot: designRoot.id, townRoot: townRoot.id, topicRoot: topic.rootMessage.id },
    assets: { eng: engFile.asset.id, design: designFile.asset.id, town: townFile.asset.id },
    host,
  };
}
