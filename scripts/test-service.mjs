// Runs a service's Postman collections against a running API.
//
//   node scripts/test-service.mjs <service> [--no-report]
//
// Everything service-specific comes from the "test" block in service.json.
// If "start" is set, each collection gets its own fresh copy of the API, on its
// own port and with a random credential. Otherwise baseUrl must point at a deployed environment and
// TEST_CREDENTIAL must hold its credential.
// Needs: Node 20+, yq v4, Postman CLI.
import { spawn, execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { checkService } from './check-service.mjs';

const service = process.argv[2];
const report = !process.argv.includes('--no-report');
if (!/^[a-z0-9][a-z0-9-]*$/.test(service ?? '')) throw new Error('usage: test-service.mjs <service> [--no-report]');

const mistakes = checkService(service);
if (mistakes.length) {
  console.error(mistakes.map((m) => `${service}: ${m}`).join('\n'));
  process.exit(1);
}

const root = resolve('services', service);
const config = JSON.parse(readFileSync(join(root, 'service.json'), 'utf8'));
const { test, projectName } = config;
if (!test) throw new Error(`services/${service}/service.json has no "test" block, so there is no API to test`);

const yaml = (file) => JSON.parse(execFileSync('yq', ['-o=json', '.', file], { encoding: 'utf8', maxBuffer: 64e6 }));
const spec = yaml(join(root, config.specPath));
const configuredBase = test.baseUrl.replace(/\/$/, '');
const results = resolve(process.env.RESULTS_DIR ?? join(tmpdir(), `results-${service}`));
mkdirSync(results, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'postman-tests-'));

// --- request data -----------------------------------------------------------
// "@today-10" becomes a date ten days ago, so the data never goes stale.
const fill = (v) => typeof v === 'string'
  ? v.replace(/^@today-(\d+)$/, (_, d) => new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10))
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v;

const shape = (path) => path.split('?')[0].replace(/\{\{[^}]+\}\}|\{[^}]+\}|:[^/]+/g, '{}');
const operations = new Map();
for (const [path, item] of Object.entries(spec.paths)) {
  for (const [method, op] of Object.entries(item)) {
    if (op?.operationId) operations.set(`${method.toUpperCase()} ${shape(path)}`, { ...op, path, method: method.toUpperCase() });
  }
}

// --- credentials --------------------------------------------------------------
const [schemeName] = Object.keys(spec.security?.[0] ?? {});
const scheme = spec.components?.securitySchemes?.[schemeName];
const jwt = (secret) => {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: 'postman-ci', exp: Math.floor(Date.now() / 1000) + 600 })}`;
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
};
function credentials() {
  const secret = test.start ? randomBytes(24).toString('hex') : process.env.TEST_CREDENTIAL;
  if (!secret) throw new Error('TEST_CREDENTIAL is not set');
  if (scheme?.type === 'apiKey' && scheme.in === 'header') {
    return { secret, name: 'apiKey', value: secret, header: { [scheme.name]: secret }, env: { API_KEY: secret } };
  }
  if (scheme?.type === 'http' && scheme.scheme === 'bearer') {
    const token = test.start ? jwt(secret) : secret;
    return { secret, name: 'bearerToken', value: token, header: { Authorization: `Bearer ${token}` }, env: { JWT_SECRET: secret } };
  }
  throw new Error(`Unsupported first security scheme: ${schemeName}`);
}

// --- the API ------------------------------------------------------------------
async function ready(base) {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + (test.healthPath ?? '/health'))).ok) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}
async function withApi(index, run) {
  const cred = credentials();
  if (!test.start) return run(cred, configuredBase);
  const url = new URL(configuredBase);
  url.port = String(Number(url.port) + index);
  const base = url.href.replace(/\/$/, '');
  if (await fetch(base).then(() => true, () => false)) throw new Error(`Something is already listening at ${base}`);
  const child = spawn(test.start, { cwd: root, shell: true, detached: true, stdio: 'inherit', env: { ...process.env, ...cred.env, PORT: url.port } });
  running.add(child);
  const stopped = new Promise((r) => child.once('exit', r));
  try {
    if (!(await ready(base)) || child.exitCode !== null) throw new Error(`The API did not become ready at ${base}`);
    return await run(cred, base);
  } finally {
    stop(child);
    await stopped;
    running.delete(child);
  }
}

// --- collections ----------------------------------------------------------------
// Generated requests carry example values that a real service rejects (old dates,
// a settlement above the approved amount). Known-good values from service.json go
// into a temporary copy; the collections in Postman are untouched.
//
// When reporting, the prepared files briefly replace the exported ones: the API
// Catalog recognises a run by its place in the repo, next to .postman/. The
// originals are put back at the end. With --no-report the repo is never modified.
const RUN_LIMIT_MS = 5 * 60_000;
const originals = [];
function restore() {
  for (const { source, backup } of originals.splice(0)) {
    rmSync(source, { recursive: true, force: true });
    cpSync(backup, source, { recursive: true });
  }
}
// The API runs in its own process group, so Ctrl-C does not reach it by itself.
const running = new Set();
const stop = (child) => { try { process.kill(-child.pid); } catch { /* already gone */ } };
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { running.forEach(stop); restore(); process.exit(1); });
}
function prepare(source, name, pathVariables = {}) {
  const target = join(work, name);
  cpSync(source, target, { recursive: true });
  let replaced = 0;
  for (const entry of readdirSync(target, { recursive: true })) {
    if (!entry.endsWith('.request.yaml')) continue;
    const file = join(target, entry);
    const request = yaml(file);
    const op = operations.get(`${request.method} ${shape(request.url.replace('{{baseUrl}}', ''))}`);
    if (!op) throw new Error(`${entry} does not match an operation in the spec`);
    const data = test.requestData?.[op.operationId];
    if (data) request.body.content = JSON.stringify({ ...JSON.parse(request.body.content), ...fill(data) }, null, 2);
    // Generated upload requests have no file attached, so nothing would be sent.
    const upload = test.uploads?.[op.operationId];
    if (upload) {
      for (const field of request.body.content) {
        if (field.type === 'file' && upload[field.key]) field.src = join(root, upload[field.key]);
      }
    }
    for (const [key, value] of Object.entries(pathVariables)) {
      if (request.pathVariables?.[key] !== undefined) { request.pathVariables[key] = value; replaced++; }
    }
    writeFileSync(file, JSON.stringify(request)); // JSON is valid YAML
  }
  if (Object.keys(pathVariables).length && !replaced) throw new Error(`No request uses ${Object.keys(pathVariables)}`);
  if (!report) return target;
  const backup = join(work, `${name}-original`);
  cpSync(source, backup, { recursive: true });
  originals.push({ source, backup });
  cpSync(target, source, { recursive: true });
  return source;
}

// The contract collection asks for a record called "string". Create a real one, so
// the checks see success responses and not only 404s.
async function createRecord(cred, base) {
  const setup = test.contractRecord;
  if (!setup) return {};
  const op = [...operations.values()].find((o) => o.operationId === setup.operationId);
  const res = await fetch(base + op.path, {
    method: op.method, headers: { 'Content-Type': 'application/json', ...cred.header }, body: JSON.stringify(fill(setup.body))
  });
  if (!res.ok) throw new Error(`Contract setup failed: HTTP ${res.status} ${await res.text()}`);
  const id = (await res.json())[setup.idField];
  if (typeof id !== 'string' && typeof id !== 'number') throw new Error(`Contract setup: the response has no ${setup.idField}`);
  return { [setup.pathVariable]: String(id) };
}

// A run is filed under a system environment in the API Catalog through the
// Postman environment passed with -e, so prefer the cloud ID when reporting.
function environment() {
  const name = `${projectName} - ${test.environment ?? 'dev'}.environment.yaml`;
  const local = join(root, 'postman/environments', name);
  const state = join(root, '.postman/resources.yaml');
  const id = existsSync(state) && yaml(state).canonical?.environments?.[`../postman/environments/${name}`];
  return report && id ? id : local;
}

async function runCollection(label, folder, cred, base) {
  const args = ['collection', 'run', relative(root, folder).startsWith('..') ? folder : relative(root, folder), '-e', environment(), '--env-var', `baseUrl=${base}`,
    '--env-var', `${cred.name}=${cred.value}`, '--reporters', 'cli'];
  if (!report) args.push('--no-report-events');
  const child = spawn('postman', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let raw = '';
  child.stdout.on('data', (d) => { raw += d; });
  child.stderr.on('data', (d) => { raw += d; });
  const status = await new Promise((done) => {
    const timer = setTimeout(() => { raw += `\nStopped after ${RUN_LIMIT_MS / 60_000} minutes`; child.kill('SIGKILL'); }, RUN_LIMIT_MS);
    child.once('error', (e) => { clearTimeout(timer); raw += e; done(1); });
    child.once('close', (code) => { clearTimeout(timer); done(code); });
  });
  const text = raw.replaceAll(cred.value, '***').replaceAll(cred.secret, '***');
  writeFileSync(join(results, `${label}.txt`), text);
  console.log(text);
  const [, total = '0', failed = '?'] = text.match(/assertions\s*[│|]\s*(\d+)\s*[│|]\s*(\d+)/) ?? [];
  // Contract checks accept any documented response, so a run full of 404s is
  // green. Smoke and contract send valid requests: each must get a 2xx.
  const unsuccessful = label === 'rules' ? [] : [...text.matchAll(/^\s*([A-Z]+) (https?:\S+) \[([013-9]\d\d) /gm)].map((m) => `${m[1]} ${new URL(m[2]).pathname} returned ${m[3]}`);
  if (unsuccessful.length) console.error(`${label}: these requests should have succeeded:\n  ${unsuccessful.join('\n  ')}`);
  // A run that checked nothing is a failure, not a pass.
  return { label, total, failed, ok: status === 0 && Number(total) > 0 && Number(failed) === 0 && !unsuccessful.length };
}

const collections = join(root, 'postman/collections');
const suites = [
  ['smoke', join(collections, `[Smoke] ${projectName}`), async (dir) => prepare(dir, 'smoke')],
  ['contract', join(collections, `[Contract] ${projectName}`), async (dir, cred, base) => prepare(dir, 'contract', await createRecord(cred, base))]
];
if (test.rules) suites.push(['rules', join(root, test.rules), async (dir) => dir]);

for (const [, dir] of suites) if (!existsSync(dir)) throw new Error(`Missing collection: ${dir}`);
const rows = await Promise.all(suites.map(([label, dir, getFolder], i) =>
  withApi(i, async (cred, base) => runCollection(label, await getFolder(dir, cred, base), cred, base))
    .catch((e) => {
      console.error(`${label}: ${e.message}`);
      return { label, total: 0, failed: '?', ok: false };
    })));
restore();
rmSync(work, { recursive: true, force: true });
const table = [`### ${service}: tests against ${configuredBase}`, '| Collection | Checks | Failed | Result |', '| --- | --- | --- | --- |',
  ...rows.map((r) => `| ${r.label} | ${r.total} | ${r.failed} | ${r.ok ? 'passed' : '**failed**'} |`)].join('\n');
writeFileSync(join(results, 'summary.md'), `${table}\n`);
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`, { flag: 'a' });
process.exit(rows.every((r) => r.ok) ? 0 : 1);
