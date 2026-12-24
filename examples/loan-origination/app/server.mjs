// Reference implementation of the Loan Origination spec, with real state, JWT
// checks, business rules and asynchronous underwriting. It is not the customer's
// service: it gives the Postman collections a running API to test.
//
//   JWT_SECRET=secret PORT=8080 node server.mjs
import { createServer } from 'node:http';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const { JWT_SECRET, PORT = '8080' } = process.env;
if (!JWT_SECRET) { console.error('JWT_SECRET is required'); process.exit(1); }

const BASE = '/v1';
const EVALUATION_MS = 1000;
const PRODUCTS = ['personal_loan', 'auto_loan', 'home_equity', 'business_loan'];
const EMPLOYMENT = ['full_time', 'part_time', 'self_employed', 'retired', 'unemployed'];
const ACTIVE = ['submitted', 'under_review'];
// The request carries no date of birth, so age comes from the applicant record.
const applicants = new Map([['app_9876543210', { age: 41 }], ['app_1111111111', { age: 29 }], ['app_minor', { age: 17 }]]);
const applications = new Map();

class HttpError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}
const now = () => new Date().toISOString();
const invalid = (message) => new HttpError(400, 'INVALID_REQUEST', message);

function authenticate(header = '') {
  const [h, p, sig] = header.replace(/^Bearer /, '').split('.');
  const expected = createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest();
  const actual = Buffer.from(sig ?? '', 'base64url');
  let claims;
  try { claims = JSON.parse(Buffer.from(p ?? '', 'base64url')); } catch { /* rejected below */ }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected) || !(claims?.exp > Date.now() / 1000)) {
    throw new HttpError(401, 'UNAUTHORIZED', 'Missing, invalid or expired token');
  }
}

function create(body) {
  const { applicantId, productType, requestedAmount, termMonths, annualIncome, employmentStatus } = body;
  if (!PRODUCTS.includes(productType)) throw invalid('Unknown productType');
  if (typeof requestedAmount !== 'number' || requestedAmount < 1000 || requestedAmount > 500_000) {
    throw invalid('requestedAmount must be between 1000 and 500000');
  }
  if (![12, 24, 36, 48, 60].includes(termMonths)) throw invalid('Unsupported termMonths');
  if (typeof annualIncome !== 'number' || annualIncome < 0) throw invalid('annualIncome must be a positive number');
  if (!EMPLOYMENT.includes(employmentStatus)) throw invalid('Unknown employmentStatus');
  const applicant = applicants.get(applicantId);
  if (!applicant) throw invalid('Unknown applicant');
  if (applicant.age < 18) throw invalid('Applicant must be 18 or older');
  for (const a of applications.values()) {
    if (a.applicantId === applicantId && a.productType === productType && ACTIVE.includes(a.status)) {
      throw new HttpError(409, 'DUPLICATE_APPLICATION', 'An active application already exists', { applicationId: a.id });
    }
  }
  const app = { id: `loan_${randomUUID()}`, applicantId, productType, requestedAmount, termMonths, status: 'submitted', createdAt: now(), updatedAt: now() };
  // Kept out of responses: the spec's Application has neither field.
  Object.defineProperty(app, 'annualIncome', { value: annualIncome });
  Object.defineProperty(app, 'documents', { value: [] });
  applications.set(app.id, app);
  return [201, app];
}

function underwrite(app) {
  if (app.underwritingResult?.status === 'in_progress') throw new HttpError(409, 'IN_PROGRESS', 'Underwriting already in progress');
  app.status = 'under_review';
  app.updatedAt = now();
  app.underwritingResult = { applicationId: app.id, status: 'in_progress' };
  setTimeout(() => {
    const ratio = app.requestedAmount / Math.max(app.annualIncome, 1);
    const decision = ratio <= 1 ? 'approved' : 'denied';
    app.underwritingResult = { applicationId: app.id, status: 'completed', decision, riskScore: Math.min(100, Math.round(ratio * 50)), evaluatedAt: now() };
    app.status = decision;
    app.updatedAt = now();
  }, EVALUATION_MS);
  return [202, app.underwritingResult];
}

async function upload(app, req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > 5e6) throw invalid('Document is too large'); chunks.push(c); }
  let form;
  try { form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': req.headers['content-type'] ?? '' } }).formData(); } catch { throw invalid('Expected multipart/form-data'); }
  const file = form.get('file');
  if (typeof file !== 'object' || !file?.size) throw invalid('file is required');
  const documentType = form.get('documentType');
  if (!['income_verification', 'identity', 'bank_statement', 'tax_return', 'employment_letter'].includes(documentType)) throw invalid('Unknown documentType');
  const doc = { id: `doc_${randomUUID()}`, applicationId: app.id, documentType, fileName: file.name, uploadedAt: now(), verificationStatus: 'pending' };
  app.documents.push(doc);
  return [201, doc];
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 100_000) throw invalid('Body is too large'); }
  try { const b = JSON.parse(raw); if (b && typeof b === 'object') return b; } catch { /* rejected below */ }
  throw invalid('Body must be a JSON object');
}

async function route(req) {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith(`${BASE}/`)) throw new HttpError(404, 'NOT_FOUND', 'No such path');
  const [resource, id, action, extra] = url.pathname.slice(BASE.length + 1).split('/');
  const key = `${req.method} ${resource}`;
  if (key === 'GET health' && !id) return [200, { status: 'healthy', version: '1.4.0', uptime: `${Math.floor(process.uptime())}s` }];
  authenticate(req.headers.authorization);
  if (resource !== 'applications' || extra !== undefined) throw new HttpError(404, 'NOT_FOUND', 'No such path');
  if (!id && req.method === 'POST') return create(await readJson(req));
  if (!id && req.method === 'GET') {
    const q = url.searchParams;
    const limit = Number(q.get('limit') ?? 25), offset = Number(q.get('offset') ?? 0);
    if (!Number.isInteger(limit) || limit < 0 || limit > 100 || !Number.isInteger(offset) || offset < 0) throw invalid('Bad limit or offset');
    const rows = [...applications.values()].filter((a) => (!q.get('status') || a.status === q.get('status')) && (!q.get('productType') || a.productType === q.get('productType')));
    return [200, { data: rows.slice(offset, offset + limit), total: rows.length, limit, offset }];
  }
  const app = applications.get(id);
  if (!app) throw new HttpError(404, 'APPLICATION_NOT_FOUND', `No application ${id}`);
  if (!action && req.method === 'GET') return [200, app];
  if (action === 'underwriting' && req.method === 'POST') return underwrite(app);
  if (action === 'documents' && req.method === 'POST') return upload(app, req);
  if (action === 'documents' && req.method === 'GET') return [200, app.documents];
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
}).listen(Number(PORT), '127.0.0.1', () => console.log(`loan-origination listening on ${PORT}`));
