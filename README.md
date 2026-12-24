# Onboarding a service into Postman from GitHub Actions

This repo takes an OpenAPI spec and produces a working Postman setup for the service: a workspace, the spec in Spec Hub, three collections (baseline, smoke, contract), environments, a mock server, and a copy of the collections committed back here.

- **Onboarded service:** Claims Processing ([`services/claims-processing`](services/claims-processing))
- **Second service, analysis only:** Loan Origination ([`docs/adaptation-loan-origination.md`](docs/adaptation-loan-origination.md))

> **Status:** the workflow has been linted and its generated tests exercised offline. The live run against a Postman workspace is **not recorded yet**. See [Validation](#validation) for exactly what has and has not been proven.

## Run it

You need a Postman Enterprise plan or trial, and two repository secrets:

| Secret | Where it comes from |
| --- | --- |
| `POSTMAN_API_KEY` | Postman account settings, or a service account |
| `POSTMAN_ACCESS_TOKEN` | Run `postman login`, then `jq -r '.login._profiles[].accessToken' ~/.postman/postmanrc` |

The access token comes from a login session and expires, so refresh it shortly before a run. With a service-account API key you can delete `POSTMAN_ACCESS_TOKEN` entirely: the actions then create a fresh token on each run. That is the right setup for a customer.

```bash
gh workflow run onboard-service.yml -f service=claims-processing
gh run watch
```

The run summary links the workspace and lists every ID created. Afterwards, `git pull` to get the exported collections.

**To add a service:** create `services/<name>/` with `openapi.yaml` and `service.json`, then run the workflow with that name. The workflow itself does not change.

## How it works

```text
service.json + openapi.yaml
  -> bootstrap    workspace, Spec Hub upload, baseline / smoke / contract collections
  -> smoke flow   reorders the smoke collection into a real journey, from flow.yaml
  -> repo sync    environments, mock, monitor; commits postman/ and .postman/
  -> test step    runs smoke and contract against the mock; fails the job on failure
```

The first three stages are one upstream action, `postman-api-onboarding-action`, which passes each stage's IDs to the next.

**On a rerun,** the committed `services/<name>/.postman/resources.yaml` tells the actions which workspace, spec and collections already exist, so they are updated rather than duplicated. If that file is lost, or its commit fails to push, the next run has no saved IDs to work from. Fix that before rerunning.

## Decisions

| Decision | Why |
| --- | --- |
| Call the upstream action directly, not the starter asset | The starter passes `spec-path` as `spec-url`, which must be an HTTPS URL. It also uses `@v0`, while the current release is v4.3.1. |
| Pin actions to commit SHAs | Tags can move. The upstream docs still show `@v3`; v4 changed exported environments from JSON to YAML. |
| Read the spec from the checkout, not a raw GitHub URL | It works in private repos and always matches the commit being run. |
| One folder per service, one shared workflow | Differences between services are data in `service.json`, not copies of a workflow. |
| Run our own test step | The built-in one only warns, so a job can be green while its tests fail. |
| Test against a mock | The spec's hosts are `example.com` placeholders that do not resolve. |
| Private mock | Upstream's onboarding action defaults to a public one, which is a poor default for insurance data shapes. |
| No `prod` environment | See the warning below. |
| Block breaking spec changes on reruns | The run stops before anything in Postman changes. Override with `allow_breaking_changes`. |

**Why `prod` is excluded.** The upstream action creates a monitor that runs the smoke collection. It prefers an environment named `prod`, and with no schedule set it still runs once per onboarding. For this service, smoke files a claim and pays a settlement, so against a real production URL that would create real records. The workflow refuses to run if `prod` is configured. Add it once there is a read-only smoke flow.

## What is universal, and what changes per service

| Universal | Changes per service |
| --- | --- |
| The workflow, the order of stages, pinned versions | Name, domain, spec |
| Three collections with the same roles | Environments and base URLs |
| Rerun behaviour and saved state | Auth type and where the credential comes from |
| Spec-derived contract checks | Smoke journey (`flow.yaml`) and its test data |
| Breaking-change check | Network access from the runner to the service |
| Failing the job when tests fail | CI system: GitHub Actions or GitLab |

## What the generated checks can and cannot tell you

To find out, I ran the generator from the pinned release on the claims spec and pointed the resulting collections at local stub servers with known behaviour.

| Stub server behaviour | Smoke (21 checks) | Contract (243 checks) |
| --- | --- | --- |
| Correct responses | pass | pass |
| Invalid `status` value | pass | **5 fail** |
| Every call returns 401 | **6 fail** | **6 fail** |
| Every claim lookup returns 404 | **4 fail** | pass |
| Returns a *different* claim than requested | pass | pass |
| Returns `{}` to everything | pass | pass |

**From the spec alone,** the checks catch undeclared status codes, wrong content types, wrong field types, and invalid enum values.

**They miss** what the spec does not say. The `{}` result is the clearest case: no response schema in the claims spec marks any field as `required`, so an empty object is valid. Adding `required` to the spec would strengthen the checks more than any test we could write by hand.

**Service knowledge matters even for basic smoke tests.** I ran three versions of the smoke collection against a stub that stores claims and enforces the workflow:

| Smoke version | Result |
| --- | --- |
| As generated | 4 of 21 checks fail: it looks up a claim with the ID `"string"` |
| Auto-derived flow (`flow-mode: auto`) | 7 of 25 checks fail: it reads the ID from `$.adjudication.claimId`, which a new claim does not have |
| Our [`flow.yaml`](services/claims-processing/postman/flow.yaml) | All 22 pass: it uses `$.id` and approves the claim before settling it |

Still needed from the claims team:

- **Test data.** The spec says claims must be filed within 90 days of the incident and that duplicates are rejected. The spec's example uses a fixed date and policy, so a real service should reject it as too old or as a duplicate.
- **Credentials and permissions.** The checks confirm a credential was sent, not that the right people are allowed or refused.
- **Business rules and side effects,** such as whether a settlement actually pays out, and how to clean up test claims.

**Why this matters in operation.** A failing contract check usually means the service and spec disagree, so it can go to the API's owners. A failing smoke check may instead be expired credentials, stale test data, or a network problem. And a green result means "matches the spec", not "works". Teams that treat it as the latter will stop trusting it after the first incident it misses.

### Problems found in the claims spec

- No `required` fields in any response schema.
- Six operations need auth but do not document a 401, so an expired key shows up as a contract failure.
- Seven error responses have no documented body.
- It mentions a file-upload rate limit, but there is no upload endpoint.

## What the customer's platform team would need to provide

| Need | Why |
| --- | --- |
| Postman service account allowed to create workspaces | Replaces the personal token that expires |
| Secrets for each service's test credentials | Environments hold an empty `apiKey` slot; the value is injected at run time |
| Real base URLs, and a runner that can reach them | Internal services behind an ALB or private API Gateway are not reachable from GitHub-hosted runners |
| Permission for the workflow to commit, or a PR-based variant | Branch protection will block the direct push used here |
| An owner per service | Someone must supply test data and act on failures |
| AWS read access, for services without a spec | Specs can be exported from API Gateway; Lambda or ECS services without one need another source |

**GitLab.** In the scenario, claims deploys from GitLab CI, so this GitHub workflow proves the Postman side, not the customer's pipeline. The same stages ship as npm command-line tools (`@postman-cs/onboarding-bootstrap`, `-smoke-flow`, `-repo-sync`), so `service.json`, `flow.yaml` and the spec carry over. The platform team would need to provide:

- a runner with Node 24
- masked CI variables for the Postman credentials
- a project token that can push commits
- a pipeline job to run the collections, since upstream only generates one for GitHub and Azure DevOps

I have not run the GitLab path.

## Validation

**Done, offline:**

- The workflow passes `actionlint`, and every upstream input and output it uses exists in v4.3.1.
- The config-reading step runs correctly against `service.json`.
- The pinned generator converts all three provided specs. Claims gives 7 operations and 25 warnings.
- `flow.yaml` passes the upstream validator with no warnings.
- The stub-server results above.

**Not done yet, needs the live run:**

- [ ] Workspace, Spec Hub entry, three collections, and `dev` and `staging` environments exist in Postman
- [ ] Smoke and contract pass against the Postman mock
- [ ] `postman/` and `.postman/` are committed to this repo
- [ ] A second run updates the same workspace instead of creating another

Check these in Postman itself, not just the job status. **The monitor's run is expected to fail**, because it targets `claims-api-dev.example.com`, which does not exist.

## Trade-offs

- **A mock is not the service.** Passing against it proves the pipeline and collections work, and nothing about the claims API.
- **Direct commits to the branch** keep the demo simple. A customer would more likely want a pull request.
- **Manual trigger only.** Running on spec changes is the obvious next step, once the first run is proven.
- **The monitor cannot be turned off** through the onboarding action. Avoiding it means calling the lower-level actions separately.
- **Collections are exported as YAML** (Postman's v3 format). They run with the Postman CLI, not Newman. If a reviewer needs JSON, export it from Postman.
- **The smoke flow adds `claimId` to request bodies** as well as the URL, an upstream quirk. A service that rejects unknown fields would return an error.

## Use of AI

Claude Code read the upstream actions and specs, wrote the workflow, `flow.yaml` and these documents, and ran the offline tests.
