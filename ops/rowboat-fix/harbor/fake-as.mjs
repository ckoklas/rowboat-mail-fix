// A SYNTHETIC OIDC authorization server for isolated Harbor tests (2026-12-11). Not Keycloak, and not a security component: it mints
// tokens for anyone who asks, so it only ever listens on a private test network. It speaks just what Harbor's OidcAuthDriver needs:
// RFC 8414 metadata, a JWKS, and ES256 bearers. Harbor verifies tokens offline against this key, exactly as it does against a real issuer.
//   as a module:  const as = await startFakeAs({ resolveFrom: '<dir with node_modules/jose>', issuer: 'http://oidc:9000', port: 9000 })
//   standalone:   node fake-as.mjs <resolveFrom> <issuer> <port>      (prints "ready"; GET /mint?sub=<sub>&email=<email> returns a token)
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';

export async function startFakeAs({ resolveFrom, issuer, port = 0, host = '0.0.0.0' }) {
  const require = createRequire(path.join(resolveFrom, 'package.json'));
  const { generateKeyPair, exportJWK, SignJWT } = await import(require.resolve('jose'));
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const kid = 'synthetic-key-1';
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'ES256' };
  let iss = issuer ?? '';
  const mint = (claims) => new SignJWT({ ...(claims.email ? { email: claims.email } : {}), ...(claims.name ? { user_metadata: { full_name: claims.name } } : {}) })
    .setProtectedHeader({ alg: 'ES256', kid }).setIssuer(claims.iss ?? iss).setSubject(claims.sub).setIssuedAt().setExpirationTime(claims.exp ?? '30m').sign(privateKey);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (url.pathname === '/.well-known/oauth-authorization-server' || url.pathname === '/.well-known/openid-configuration') return json({ issuer: iss, jwks_uri: `${iss}/jwks` });
    if (url.pathname === '/jwks') return json({ keys: [jwk] });
    if (url.pathname === '/mint' && url.searchParams.get('sub')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end(await mint({ sub: url.searchParams.get('sub'), email: url.searchParams.get('email') ?? undefined, name: url.searchParams.get('name') ?? undefined }));
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  if (!iss) iss = `http://127.0.0.1:${server.address().port}`;
  return { issuer: iss, server, mint, close: () => new Promise((resolve) => server.close(resolve)) };
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1])) && process.argv.length >= 5) {
  const [, , resolveFrom, issuer, port] = process.argv;
  const as = await startFakeAs({ resolveFrom, issuer, port: Number(port) });
  console.log(`ready ${as.issuer}`);
  process.on('SIGTERM', () => as.close().then(() => process.exit(0)));
}
