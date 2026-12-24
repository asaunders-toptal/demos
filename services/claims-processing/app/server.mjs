// Reference implementation of the Claims Processing spec, with real state,
// authentication and business rules. It is not the customer's service: it exists
// so the Postman collections have a running API to test. No dependencies.
//
//   API_KEY=secret PORT=8080 node server.mjs
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const { API_KEY, PORT = '8080' } = process.env;
if (!API_KEY) { console.error('API_KEY is required'); process.exit(1); }

const BASE = '/v3';
const DAY = 86_400_000;
const FILING_WINDOW_DAYS = 90;
const LINES = ['auto', 'property', 'liability', 'workers_comp'];
const DECISIONS = ['approved', 'denied', 'partial_approval'];
const METHODS = ['ach', 'check', 'wire'];

const policies = new Map([
  ['pol_auto_12345', { active: true }],
  ['pol_home_67890', { active: true }],
  ['pol_auto_lapsed', { active: false }]
]);
const claims = new Map();

class HttpError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}
const now = () => new Date().toISOString();
const invalid = (message, details) => new HttpError(400, 'INVALID_REQUEST', message, details);
const isAmount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function findClaim(id) {
  const claim = claims.get(id);
  if (!claim) throw new HttpError(404, 'CLAIM_NOT_FOUND', `No claim ${id}`);
  return claim;
}

function fileClaim(body) {
  const missing = ['policyId', 'lineOfBusiness', 'incidentDate', 'description'].filter((k) => typeof body[k] !== 'string' || !body[k]);
  if (missing.length) throw invalid('Missing or invalid fields', { fields: missing });
  if (!LINES.includes(body.lineOfBusiness)) throw invalid('Unknown lineOfBusiness');
  if (body.description.length > 2000) throw invalid('description is longer than 2000 characters');
  if (body.estimatedDamage !== undefined && !isAmount(body.estimatedDamage)) throw invalid('estimatedDamage must be a positive number');
  const incident = Date.parse(`${body.incidentDate}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(body.incidentDate) || Number.isNaN(incident)) throw invalid('incidentDate must be YYYY-MM-DD');
  const age = (Date.now() - incident) / DAY;
  if (age < 0) throw invalid('incidentDate is in the future');
  if (age > FILING_WINDOW_DAYS + 1) throw invalid(`Claims must be filed within ${FILING_WINDOW_DAYS} days of the incident`);
  if (!policies.get(body.policyId)?.active) throw invalid('Policy is not active');
  for (const c of claims.values()) {
    if (c.policyId === body.policyId && c.incidentDate === body.incidentDate) {
      throw new HttpError(409, 'DUPLICATE_CLAIM', 'A claim already exists for this incident', { claimId: c.id });
    }
  }
  const { policyId, lineOfBusiness, incidentDate, description, estimatedDamage } = body;
  const claim = {
    id: `clm_${randomUUID()}`, policyId, lineOfBusiness, status: 'filed', incidentDate,
    description, estimatedDamage, filedAt: now(), updatedAt: now()
  };
  claims.set(claim.id, claim);
  return [201, claim];
}

function listClaims(query) {
  const page = (name, fallback, max) => {
    const n = Number(query.get(name) ?? fallback);
    if (!Number.isInteger(n) || n < 0 || n > max) throw invalid(`${name} is out of range`);
    return n;
  };
  const limit = page('limit', 25, 100);
  const offset = page('offset', 0, Number.MAX_SAFE_INTEGER);
  const rows = [...claims.values()].filter((c) =>
    (!query.get('status') || c.status === query.get('status')) &&
    (!query.get('lineOfBusiness') || c.lineOfBusiness === query.get('lineOfBusiness')) &&
    (!query.get('filedAfter') || c.filedAt.slice(0, 10) >= query.get('filedAfter')) &&
    (!query.get('filedBefore') || c.filedAt.slice(0, 10) <= query.get('filedBefore')));
  return [200, { data: rows.slice(offset, offset + limit), total: rows.length, limit, offset }];
}

function adjudicate(claim, body) {
  if (!DECISIONS.includes(body.decision)) throw invalid('Unknown decision');
  if (!isAmount(body.approvedAmount)) throw invalid('approvedAmount must be a positive number');
  if (claim.adjudication) throw new HttpError(409, 'ALREADY_ADJUDICATED', 'Claim already adjudicated');
  claim.adjudication = {
    claimId: claim.id, decision: body.decision, approvedAmount: body.approvedAmount,
    adjudicatedAt: now(), adjusterNotes: body.adjusterNotes
  };
  claim.status = body.decision === 'denied' ? 'denied' : 'adjudicated';
  claim.updatedAt = now();
  return [200, claim.adjudication];
}

function settle(claim, body) {
  if (!METHODS.includes(body.paymentMethod)) throw invalid('Unknown paymentMethod');
  if (!isAmount(body.amount)) throw invalid('amount must be a positive number');
  if (claim.status !== 'adjudicated') throw new HttpError(400, 'NOT_ELIGIBLE', `Claim is ${claim.status}, not approved`);
  if (body.amount > claim.adjudication.approvedAmount) {
    throw new HttpError(400, 'NOT_ELIGIBLE', 'Settlement is more than the approved amount');
  }
  claim.settlement = {
    claimId: claim.id, amount: body.amount, paymentMethod: body.paymentMethod,
    status: 'initiated', initiatedAt: now(), referenceNumber: `stl_${randomUUID()}`
  };
  claim.status = 'settled';
  claim.updatedAt = now();
  return [201, claim.settlement];
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw invalid('Body is too large');
  }
  let body;
  try { body = JSON.parse(raw); } catch { throw invalid('Body is not valid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('Body must be a JSON object');
  return body;
}

async function route(req) {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith(`${BASE}/`)) throw new HttpError(404, 'NOT_FOUND', 'No such path');
  const [resource, id, action, extra] = url.pathname.slice(BASE.length + 1).split('/');
  const key = `${req.method} ${resource}`;
  if (key === 'GET health' && !id) {
    return [200, { status: 'healthy', version: '3.0.1', uptime: `${Math.floor(process.uptime())}s` }];
  }
  if (req.headers['x-api-key'] !== API_KEY) throw new HttpError(401, 'UNAUTHORIZED', 'Missing or invalid X-API-Key');
  if (extra === undefined) {
    if (key === 'POST claims' && !id) return fileClaim(await readJson(req));
    if (key === 'GET claims' && !id) return listClaims(url.searchParams);
    if (key === 'GET claims' && !action) return [200, findClaim(id)];
    if (key === 'POST claims' && action === 'adjudicate') return adjudicate(findClaim(id), await readJson(req));
    if (key === 'POST claims' && action === 'settlement') return settle(findClaim(id), await readJson(req));
    if (key === 'GET claims' && action === 'settlement') {
      const { settlement } = findClaim(id);
      if (!settlement) throw new HttpError(404, 'SETTLEMENT_NOT_FOUND', 'No settlement for this claim');
      return [200, settlement];
    }
  }
  throw new HttpError(404, 'NOT_FOUND', 'No such path');
}

createServer(async (req, res) => {
  let status, body;
  try {
    [status, body] = await route(req);
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    status = e.status ?? 500;
    body = { code: e.code ?? 'INTERNAL', message: e.status ? e.message : 'Internal error', details: e.details ?? {} };
  }
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}).listen(Number(PORT), '127.0.0.1', () => console.log(`claims-processing listening on ${PORT}`));
