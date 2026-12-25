// Checks services/<service>/service.json before anything runs, and stops on
// mistakes that would otherwise be silent: production targets, committed
// secrets, and settings that do not match the spec.
//
//   node scripts/check-service.mjs <service>
//
// Needs: Node 20+, yq v4.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PRODUCTION = /^(prod|production|prd|live)([-_].*)?$|[-_](prod|production|prd|live)$/i;
const SECRET_NAME = /(key|token|secret|password|credential)$/i;
const TEST_KEYS = ['start', 'baseUrl', 'healthPath', 'environment', 'rules', 'requestData', 'uploads', 'contractRecord'];

export function checkService(service) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(service ?? '')) return ['service must be a folder name: lowercase letters, digits and hyphens'];
  const root = resolve('services', service);
  const file = join(root, 'service.json');
  if (!existsSync(file)) return [`services/${service}/service.json does not exist`];
  let config;
  try { config = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { return [`service.json is not valid JSON: ${e.message}`]; }

  const errors = [];
  const inside = (path) => typeof path === 'string' && path !== '' && !/[\r\n]/.test(path) && !relative(root, resolve(root, path)).startsWith('..');
  const fileInside = (name, path) => {
    if (!inside(path)) errors.push(`${name} must be a path inside services/${service}`);
    else if (!existsSync(join(root, path))) errors.push(`${name} does not exist: ${path}`);
    else return true;
    return false;
  };
  for (const name of ['projectName', 'domain', 'domainCode']) {
    const value = config[name];
    if (value === undefined && name !== 'projectName') continue;
    if (typeof value !== 'string' || !/^[\w][\w .-]*$/.test(value)) errors.push(`${name} must be plain text on one line`);
  }
  if (config.flowPath) fileInside('flowPath', config.flowPath);

  let spec;
  if (fileInside('specPath', config.specPath)) {
    try { spec = JSON.parse(execFileSync('yq', ['-o=json', '.', join(root, config.specPath)], { encoding: 'utf8', maxBuffer: 64e6 })); } catch { errors.push('the spec could not be read as YAML or JSON'); }
  }
  // Hosts the spec itself describes as production.
  const host = (url) => { try { return new URL(url).host; } catch { return undefined; } };
  const productionHosts = new Set((spec?.servers ?? []).filter((s) => /\bprod(uction)?\b/i.test(s.description ?? '')).map((s) => host(s.url)).filter(Boolean));
  const checkTarget = (name, url) => {
    if (host(url) === undefined) errors.push(`${name} is not a valid URL`);
    else if (productionHosts.has(host(url))) errors.push(`${name} points at production (${host(url)}). The tests and the monitor write data.`);
  };

  const environments = config.environments;
  if (!Array.isArray(environments) || !environments.length) errors.push('environments must list at least one environment');
  else {
    const seen = new Set();
    for (const { slug, values } of environments) {
      if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
        errors.push(`environment slug ${JSON.stringify(slug)} must be lowercase letters, digits and hyphens`);
      }
      if (PRODUCTION.test(slug)) errors.push(`remove the ${slug} environment: the onboarding monitor would run write requests against it`);
      if (seen.has(slug)) errors.push(`environment ${slug} is listed twice`);
      seen.add(slug);
      const baseUrl = values?.find((v) => v.key === 'baseUrl')?.value;
      if (!baseUrl) errors.push(`environment ${slug} has no baseUrl`);
      else checkTarget(`environment ${slug}: baseUrl`, baseUrl);
      for (const { key, value, type } of values ?? []) {
        if (value && (type === 'secret' || SECRET_NAME.test(key))) {
          errors.push(`environment ${slug}: ${key} has a value. Leave it empty, and replace that credential if it was real.`);
        }
      }
    }
  }

  const { test } = config;
  if (test && spec) {
    const operations = new Map(Object.entries(spec.paths ?? {}).flatMap(([path, item]) =>
      Object.values(item).filter((op) => op?.operationId).map((op) => [op.operationId, path])));
    const known = (name, id) => { if (!operations.has(id)) errors.push(`test.${name}: the spec has no operation called ${id}`); };
    for (const key of Object.keys(test)) if (!TEST_KEYS.includes(key)) errors.push(`test.${key} is not a known setting`);
    checkTarget('test.baseUrl', test.baseUrl);
    if (test.environment && !environments?.some?.((e) => e.slug === test.environment)) errors.push(`test.environment ${test.environment} is not in environments`);
    if (test.rules === undefined) errors.push('test.rules is missing. Point it at the business-rule collection, or set it to false to run without one.');
    else if (test.rules !== false) fileInside('test.rules', test.rules);
    for (const id of Object.keys(test.requestData ?? {})) known('requestData', id);
    for (const [id, files] of Object.entries(test.uploads ?? {})) {
      known('uploads', id);
      for (const [field, path] of Object.entries(files)) fileInside(`test.uploads.${id}.${field}`, path);
    }
    const record = test.contractRecord;
    if (record) {
      known('contractRecord.operationId', record.operationId);
      if (!record.idField) errors.push('test.contractRecord.idField is missing');
      if (![...operations.values()].some((path) => path.includes(`{${record.pathVariable}}`))) {
        errors.push(`test.contractRecord.pathVariable: no path in the spec uses {${record.pathVariable}}`);
      }
    }
  }
  return errors;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const errors = checkService(process.argv[2]);
  // Values can come from a pull request, so keep each message on one line.
  for (const e of errors) console.log(`::error::${process.argv[2]}: ${e.replace(/[\r\n%]/g, ' ')}`);
  if (errors.length) process.exit(1);
  console.log(`${process.argv[2]}: configuration is valid`);
}
