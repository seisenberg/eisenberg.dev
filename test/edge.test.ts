// What CloudFront does in front of the site (infra/app.yml) lives in the template, not in the
// server, so it is checked here: the edge function as code, and the headers against the server's.
import './env.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const template = fs.readFileSync(new URL('../infra/app.yml', import.meta.url), 'utf8');

/** The SiteRouter function as CloudFront runs it, for the domain eisenberg.example. */
function siteRouter(): (event: unknown) => Record<string, unknown> {
  const lines = template.split('\n');
  const start = lines.findIndex((l) => l.trim() === 'FunctionCode: !Sub |') + 1;
  assert.ok(start > 0, 'SiteRouter FunctionCode not found');
  const body: string[] = [];
  for (const line of lines.slice(start)) {
    if (line.trim() !== '' && !line.startsWith('        ')) break;
    body.push(line.slice(8));
  }
  const code = body.join('\n').replaceAll('${DomainName}', 'eisenberg.example');
  assert.ok(!code.includes('${'), 'only ${DomainName} is substituted');
  return new Function(`${code}\nreturn handler;`)();
}

const event = (uri: string, opts: { host?: string; method?: string; query?: Record<string, unknown>; headers?: Record<string, { value: string }> } = {}) => ({
  viewer: { ip: '203.0.113.9' },
  request: {
    method: opts.method ?? 'GET',
    uri,
    querystring: opts.query ?? {},
    headers: { host: { value: opts.host ?? 'eisenberg.example' }, ...(opts.headers ?? {}) },
  },
});

test('edge: "/" is the rendered page, file names are files, every other path is the web app', () => {
  const handler = siteRouter();
  const uri = (path: string) => (handler(event(path)) as { uri: string }).uri;
  assert.equal(uri('/'), '/index.html');
  for (const page of ['/login', '/mail', '/mail/', '/mail/drafts', '/people', '/people/12', '/files', '/codes', '/mail/a.b'])
    assert.equal(uri(page), '/app.html', page);
  for (const file of ['/assets/index-AbC123.js', '/assets/x/y.css', '/icons/apple-touch-icon.png', '/favicon.svg', '/sw.js', '/theme.js', '/manifest.webmanifest', '/robots.txt', '/index.html', '/app.html'])
    assert.equal(uri(file), file, file);
});

test('edge: the API and public downloads go on, with the visitor address CloudFront saw', () => {
  const handler = siteRouter();
  for (const path of ['/api/auth/me', '/public/report.pdf']) {
    // whatever the visitor sends in that header is replaced
    const out = handler(event(path, { headers: { 'x-eisenmail-viewer-ip': { value: '6.6.6.6' } } })) as { uri: string; headers: Record<string, { value: string }> };
    assert.equal(out.uri, path);
    assert.equal(out.headers['x-eisenmail-viewer-ip'].value, '203.0.113.9');
  }
  // the header name is the one the server reads
  const config = fs.readFileSync(new URL('../src/server/config.ts', import.meta.url), 'utf8');
  assert.match(config, /EDGE_VIEWER_IP_HEADER = 'x-eisenmail-viewer-ip'/);
  assert.match(config, /EDGE_SECRET_HEADER = 'x-eisenmail-edge'/);
  assert.match(template, /HeaderName: x-eisenmail-edge/);
});

test('edge: www redirects to the site, keeping path and query; other methods keep theirs', () => {
  const handler = siteRouter();
  const get = handler(event('/mail/drafts', { host: 'www.eisenberg.example', query: { a: { value: '1' }, b: { value: '', multiValue: [{ value: 'x' }, { value: 'y' }] }, c: { value: '' } } })) as {
    statusCode: number;
    headers: Record<string, { value: string }>;
  };
  assert.equal(get.statusCode, 301);
  assert.equal(get.headers.location.value, 'https://eisenberg.example/mail/drafts?a=1&b=x&b=y&c');
  const post = handler(event('/api/auth/login', { host: 'WWW.eisenberg.example', method: 'POST' })) as { statusCode: number; headers: Record<string, { value: string }> };
  assert.equal(post.statusCode, 308);
  assert.equal(post.headers.location.value, 'https://eisenberg.example/api/auth/login');
});

test('edge: CloudFront sends the same security headers as the web function', async () => {
  const { contentSecurityPolicy } = await import('../src/server/app.js');
  const line = template.split('\n').find((l) => l.includes(`"default-src 'self'; script-src`));
  assert.ok(line, 'the CloudFront Content-Security-Policy');
  const edge = JSON.parse(line.trim().replace(/^- /, '')).replaceAll('${FilesBucket}', 'files-bucket-x').replaceAll('${AWS::Region}', 'us-east-1');
  const server = contentSecurityPolicy(false, { driver: 's3', privateBucket: 'files-bucket-x', region: 'us-east-1' } as never);
  assert.equal(edge, server);
  const app = fs.readFileSync(new URL('../src/server/app.ts', import.meta.url), 'utf8');
  for (const [name, value] of [
    ['Cross-Origin-Opener-Policy', 'same-origin'],
    ['Cross-Origin-Resource-Policy', 'same-origin'],
    ['Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()'],
  ]) {
    assert.ok(app.includes(`ctx.set('${name}', '${value}')`), `server: ${name}`);
    assert.ok(template.includes(`Header: ${name}, Value: ${value.includes('(') ? `"${value}"` : value}`), `edge: ${name}`);
  }
  assert.ok(app.includes("'max-age=63072000; includeSubDomains'") && template.includes('AccessControlMaxAgeSec: 63072000, IncludeSubdomains: true'));
});
