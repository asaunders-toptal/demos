# Onboarding a service into Postman from GitHub Actions

This repo takes an OpenAPI spec and produces a working Postman setup for the service: a workspace, the spec in Spec Hub, three collections (baseline, smoke, contract), environments, a mock server, and a copy of the collections committed back here.

- **Onboarded service:** Claims Processing ([`services/claims-processing`](services/claims-processing))
- **Second service, analysis only:** Loan Origination ([adaptation analysis and manual steps](#adaptation-analysis-onboarding-a-second-spec))

> **Status:** onboarding runs end to end against a real Postman workspace, with a real API key. [Latest passing run](https://github.com/asaunders-toptal/demos/actions/runs/51679803554).
>
> **What is and is not real:** every Postman asset is created by live Postman API calls. The claims service itself does not exist (the spec uses `example.com`), so the generated tests run against a Postman mock server that returns examples built from the spec. Those results check the wiring. They are not evidence about a claims API.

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

**To add another service,** follow [the step-by-step guide](#adaptation-analysis-onboarding-a-second-spec).

## How it works

```text
service.json + openapi.yaml
  -> bootstrap    workspace, Spec Hub upload, baseline / smoke / contract collections
  -> smoke flow   reorders the smoke collection into a real journey, from flow.yaml
  -> repo sync    environments, mock, monitor; commits postman/ and .postman/
  -> test step    runs smoke and contract against the mock; fails the job on failure
```

The first three stages are one upstream action, `postman-api-onboarding-action`, which passes each stage's IDs to the next.

**On a rerun,** the committed `services/<name>/.postman/resources.yaml` tells the actions which workspace, spec and collections already exist, so they are updated rather than duplicated. If its commit fails to push, fix that before rerunning, or the next run will not have the saved IDs.

## Decisions

| Decision | Why |
| --- | --- |
| Call the upstream action directly, not the starter asset | The starter passes `spec-path` as `spec-url`, which must be an HTTPS URL. It also uses `@v0`, while the current release is v4.3.1. |
| Pin actions to commit SHAs | Tags can move. The upstream docs still show `@v3`; v4 changed exported environments from JSON to YAML. |
| Read the spec from the checkout, not a raw GitHub URL | It works in private repos and always matches the commit being run. |
| Service details in a folder, not in the workflow | The same workflow file works for every service; only data changes. |
| One repo per service | Postman allows one workspace per linked repo. |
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
| Our [`flow.yaml`](services/claims-processing/postman/flow.yaml) | All 22 pass: it uses `$.id` and approves the claim before settling it. See the note on amounts below. |

**Amounts are random.** Postman generates new request amounts on every onboarding run, and the settlement can come out higher than the approved amount. The mock accepts that; a real service, like my stub, may reject it. Adding example amounts to the spec should make them stable.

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

## Adaptation analysis: onboarding a second spec

The second service is **Loan Origination** ([provided spec](https://github.com/postman-cs/cse-case-study-exercise/blob/main/specs/loan-origination-api-openapi.yaml)). I chose it because it differs from claims in auth, infrastructure, file upload and asynchronous work.

**Result:** against a mock, the workflow file does not change at all. You write two small files, `service.json` and `flow.yaml`. Testing the *real* loan service is a bigger step, because it needs certificates, tokens and network access from the platform team.

> Loan Origination has not been onboarded live yet. The files below were tested offline with the pinned generator, this workflow's test step and the Postman CLI: 19 of 19 smoke and 242 of 242 contract checks passed against a local server returning the spec's examples.

### How the two specs differ

| | Claims (onboarded) | Loan Origination | Effect on onboarding |
| --- | --- | --- | --- |
| Auth in `securitySchemes` | API key or OAuth2 | JWT bearer | Different credential name in `service.json` |
| Auth in the description | Same | JWT **and mutual TLS** | The generator cannot see mTLS |
| Infrastructure | Lambda and ECS | ECS behind an ALB | Different network access |
| CI/CD | GitLab CI | GitHub Actions | This workflow fits loan's real pipeline better |
| Base path | `/v3` | `/v1` | Handled automatically |
| File upload | None | `POST /applications/{applicationId}/documents` | Left out of smoke |
| Asynchronous work | None declared | Underwriting returns `202` | Smoke confirms it was queued, not finished |
| Operations | 7 | 7 | None |
| Generator warnings | 25 | 15 | None; warnings do not stop a run |

### What stays the same and what changes

| Stays the same | Changes |
| --- | --- |
| `onboard-service.yml`, copied without edits | The repo: Postman links each repo to one workspace |
| Order: bootstrap, smoke flow, repo sync, tests | `openapi.yaml` |
| Three collections, mock, monitor, saved IDs | `service.json`: name, domain, URLs, credential name |
| Breaking-change check, and no `prod` environment | `flow.yaml`: the smoke journey |

### Where each value comes from

Use this table to work out the two files for any spec.

| Value | Where to look in the spec | Claims | Loan |
| --- | --- | --- | --- |
| `projectName` | Your choice; match the folder name | `claims-processing` | `loan-origination` |
| `domainCode` | Your choice; prefixes the workspace name | `INS` | `LND` |
| `baseUrl` | `servers`, leaving out production | `claims-api-dev.example.com/v3` | `lending-api-dev.example.com/v1` |
| Credential name | First entry in `security`, then its type in `securitySchemes` | `apiKey` | `bearerToken` |
| Create step | The `POST` that returns a new record | `fileClaim` | `createApplication` |
| ID to extract | That operation's success response | `$.id` | `$.id` |
| `fieldKey` | The `{name}` in later paths | `claimId` | `applicationId` |
| Step order | Descriptions, and the service team | adjudicate, then settle | create, then underwrite |

### Onboard it manually

**Step 1. Create the repo and copy the workflow.** Run this from the folder that contains `demos`:

```bash
gh repo create loan-origination-demo --public --clone
cd loan-origination-demo
git config user.name "<your name>"
git config user.email "<your GitHub noreply address>"
mkdir -p .github/workflows services/loan-origination/postman
cp ../demos/.github/workflows/onboard-service.yml .github/workflows/
curl -fsSL -o services/loan-origination/openapi.yaml \
  https://raw.githubusercontent.com/postman-cs/cse-case-study-exercise/main/specs/loan-origination-api-openapi.yaml
```

**Step 2. Create `services/loan-origination/service.json`.** Leave `bearerToken` empty; real values are supplied at run time, never saved here.

```json
{
  "projectName": "loan-origination",
  "domain": "lending",
  "domainCode": "LND",
  "specPath": "openapi.yaml",
  "flowPath": "postman/flow.yaml",
  "environments": [
    {
      "slug": "dev",
      "values": [
        { "key": "baseUrl", "value": "https://lending-api-dev.example.com/v1" },
        { "key": "bearerToken", "value": "", "type": "secret" },
        { "key": "CI", "value": "false" },
        { "key": "RESPONSE_TIME_THRESHOLD", "value": "2000" }
      ]
    },
    {
      "slug": "staging",
      "values": [
        { "key": "baseUrl", "value": "https://lending-api-staging.example.com/v1" },
        { "key": "bearerToken", "value": "", "type": "secret" },
        { "key": "CI", "value": "false" },
        { "key": "RESPONSE_TIME_THRESHOLD", "value": "2000" }
      ]
    }
  ]
}
```

**Step 3. Create `services/loan-origination/postman/flow.yaml`.** Each step names an `operationId` from the spec. `extract` saves a value from a response, and `bindings` passes it to a later step.

```yaml
spec:
  fileName: openapi.yaml
  title: Lending Platform API - Loan Origination Service
  version: 1.4.0
flows:
  - name: loan-origination
    type: smoke
    steps:
      - stepKey: health-check-1
        operationId: healthCheck
        bindings: []
        extract: []
      - stepKey: create-application-2
        operationId: createApplication
        bindings: []
        extract:
          # $.id, not $.underwritingResult.applicationId, which may not exist yet
          - variable: createApplication.id
            jsonPath: $.id
      - stepKey: get-application-3
        operationId: getApplication
        bindings:
          - fieldKey: applicationId
            source: prior_output
            sourceStepKey: create-application-2
            variable: createApplication.id
        extract: []
      - stepKey: list-applications-4
        operationId: listApplications
        bindings: []
        extract: []
      - stepKey: trigger-underwriting-5
        operationId: triggerUnderwriting
        bindings:
          - fieldKey: applicationId
            source: prior_output
            sourceStepKey: create-application-2
            variable: createApplication.id
        extract: []
      - stepKey: list-documents-6
        operationId: listDocuments
        bindings:
          - fieldKey: applicationId
            source: prior_output
            sourceStepKey: create-application-2
            variable: createApplication.id
        extract: []
```

The ID line needs a person. The auto-derived flow reads `$.underwritingResult.applicationId`, which may not exist until underwriting has run. On a stub loan service it failed 8 of 26 checks; this version passed all 19.

**Step 4. Add the secrets.** Log in first, because the access token expires. The API key is prompted for, so it stays out of your shell history.

```bash
postman login
gh secret set POSTMAN_API_KEY
jq -r '.login._profiles[0].accessToken' ~/.postman/postmanrc | gh secret set POSTMAN_ACCESS_TOKEN
```

**Step 5. Push and run.**

```bash
git add .
git commit -m "Onboard loan origination"
git branch -M main
git push -u origin main
gh workflow run onboard-service.yml -f service=loan-origination
gh run watch
```

If `gh workflow run` says the workflow was not found, wait a few seconds and repeat it. GitHub needs a moment to register a new workflow.

**Step 6. Check the result in Postman,** not just the job status:

- [ ] A new workspace named `[LND] loan-origination`
- [ ] The spec in Spec Hub
- [ ] Three collections: baseline, `[Smoke]` and `[Contract]`
- [ ] `dev` and `staging` environments, each with an empty `bearerToken`
- [ ] A commit from "Postman" in the repo adding `postman/` and `.postman/`
- [ ] 19 smoke and 242 contract checks in the run log

**Step 7. Run it again.** The workspace and collection IDs should stay the same.

### If a run fails

| Symptom | Likely cause and fix |
| --- | --- |
| Preflight rejects the API key | The secret is wrong or missing. Set it again. |
| The onboard step fails on credentials | The access token expired. Repeat step 4. |
| Assets appear in the claims workspace | It was run from the `demos` repo. Use a separate one. |
| Tests return 401 | The API key belongs to a different Postman team than the access token. |
| Tests return 404 | The `dev` `baseUrl` changed after the mock was created. |
| The breaking-change check stops the run | If the change is intended, add `-f allow_breaking_changes=true`. |
| The monitor fails in Postman | Expected: `example.com` addresses do not exist. |

### What changes for the real loan service

Everything above runs against a mock. Pointing the tests at a real environment means changing the workflow's test step and solving these:

1. **Mutual TLS.** The spec requires it only in its description, so no generated check covers it. Calls would fail while connecting, before any test ran. The test step would need a client certificate, passed with `--ssl-client-cert` and `--ssl-client-key`, plus `--ssl-extra-ca-certs` for a private CA. First ask the lending team which callers need it.
2. **Tokens.** JWTs expire, so the pipeline must request one just before the tests. The mock run sends a JWT-shaped placeholder, because the contract checks verify the token's format.
3. **Network.** If the ALB is internal, GitHub-hosted runners and Postman's cloud monitors cannot reach it. That needs a self-hosted runner inside the network.
4. **File upload.** The generated request has no file attached. It needs a small test document that the service will accept.
5. **Underwriting.** A `202` means queued. Confirming the decision means checking the application repeatedly, which `flow.yaml` cannot do.
6. **Test data.** Only one active application is allowed per applicant and product, and the example applicant is fixed. A second run would probably get a `409`, so tests need new applicants or a cleanup step.

The generated checks have the same blind spots as for claims: no response schema marks fields as `required`, and six secured operations do not document a `401`.

### What the platform team must provide for loans

| Need | Blocks |
| --- | --- |
| Self-hosted runner that can reach the ALB | Any test against the real service |
| Client certificate, key and CA for a test identity, and someone to rotate them | mTLS calls |
| A way for the pipeline to get a JWT | Every authenticated call |
| Confirmed dev and staging URLs | Real environments |
| Test applicants, and approval to trigger underwriting in dev | Smoke. The health response lists a credit bureau dependency, so confirm dev does not call a live one. |

None of these block onboarding against a mock, so that can happen while access requests are in progress.

### Using a different spec

Follow the same steps, after checking that:

- [ ] It is OpenAPI 3.0 or 3.1, and every operation has an `operationId`
- [ ] The first `security` entry is an API key or bearer token
- [ ] Its examples match its own schemas
- [ ] A create operation returns the new record's ID

**Payment Refund,** the third provided spec, fails the second and third checks. Offline, 7 of its 208 contract checks failed. Six were missing credentials, because its first auth option needs a person to log in. One was an invalid example, where `full_refund` sets `amount` to `null`. Fix both before onboarding it.

## Validation

**Confirmed by live runs:**

- The workspace, spec, three collections, `dev` and `staging` environments, mock and monitor were created, and the repo was linked.
- `postman/` and `.postman/` were committed to this repo by the workflow.
- Five runs used the same workspace, spec and collection IDs. Reruns also found and reused the mock and monitor.

**Wiring check, against the Postman mock:** smoke passes 22 of 22 checks and contract 243 of 243. This shows that the collections run, credentials are sent, IDs pass from step to step, and a failure fails the job. The smoke run asks the mock for success examples, so a pass there is expected and says nothing about a real service.

**Confirmed offline:** the stub-server results above, and that the pinned generator accepts all three provided specs.

**Not tested:** any real claims service, the GitLab path, and a rerun with a breaking spec change.

**The monitor's run is expected to fail**, because it targets `claims-api-dev.example.com`, which does not exist.

### Problems hit while building it

Onboarding worked on the first run. Getting the tests to pass against the mock took four fixes:

| Symptom | Cause | Fix |
| --- | --- | --- |
| Every call returned 401 | Private mocks authenticate with `x-api-key`, the same header the claims API uses, so the collection's own auth overwrote the mock's key | Send the mock key as the service key when the names match |
| Every call returned 404 | The mock serves paths under `/v3`, but the generated mock environment leaves that out | Add the base path in the test step |
| Filing a claim returned 409 | The mock can answer with any saved example, including errors | Ask for the success example with `x-mock-response-code`, on a temporary copy |
| Smoke did not start | The Postman CLI has no JUnit output for collections run from a folder | Save smoke output as text |

The first two also affect anyone using the generated "Mock" environment by hand in Postman.

## Trade-offs

- **A mock is not the service.** Passing against it proves the pipeline and collections work, and nothing about the claims API.
- **Reruns create small commits,** because of the random amounts and a content hash.
- **Direct commits to the branch** keep the demo simple. A customer would more likely want a pull request.
- **Manual trigger only.** Running on spec changes is the obvious next step,.
- **The monitor cannot be turned off** through the onboarding action. Avoiding it means calling the lower-level actions separately.
- **The workflow exports collections as YAML** (Postman's v3 format), which runs with the Postman CLI, not Newman. JSON copies are in [`services/claims-processing/exports`](services/claims-processing/exports). They were taken by hand with `postman collection get <id> --json`, so reruns do not update them.
- **The smoke flow adds `claimId` to request bodies** as well as the URL, an upstream quirk. A service that rejects unknown fields would return an error.

## Use of AI

Claude Code read the upstream actions and specs, wrote the workflow, `flow.yaml` and these documents, ran the offline tests, and started and debugged the live runs.
