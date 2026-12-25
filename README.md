# Onboarding a service into Postman from GitHub Actions

This repo takes an OpenAPI spec and produces a working Postman setup for the service: a workspace, the spec in Spec Hub, three collections (baseline, smoke, contract), environments, a mock server, and a copy of the collections committed back here.

- **Onboarded service:** Claims Processing ([`services/claims-processing`](services/claims-processing))
- **Second service, analysis only:** Loan Origination ([adaptation analysis and manual steps](#adaptation-analysis-onboarding-a-second-spec))

> **Status:** the whole workflow runs live against a real Postman workspace with a real API key, then tests a running API over HTTP. [Latest full run](https://github.com/asaunders-toptal/demos/actions/runs/51864897343).
>
> **What is real, and what is not:**
> - **Real:** every Postman asset, every API response the tests check, and every result. No test runs against a mock.
> - **Stand-in:** the customer's claims service is not available (its spec uses `example.com`), so [`app/server.mjs`](services/claims-processing/app/server.mjs) is my own implementation of the spec, with state, authentication and business rules. It shows that the tests work. It says nothing about the customer's code.
> - **In the API Catalog:** the service is listed with its CI results. It shows as `critical`, because the upstream monitor calls an `example.com` address. See [API Catalog](#api-catalog-and-automated-coverage).

## Run it

You need a Postman account (Enterprise plan or trial for the API Catalog), and two repository secrets:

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

To run only the tests, on your machine (needs Node 20+, [yq](https://github.com/mikefarah/yq) v4 and the Postman CLI):

```bash
node scripts/test-service.mjs claims-processing --no-report
```

**To add another service,** follow [the step-by-step guide](#adaptation-analysis-onboarding-a-second-spec).

## How it works

```text
service.json + openapi.yaml
  -> bootstrap    workspace, Spec Hub upload, baseline / smoke / contract collections
  -> smoke flow   reorders the smoke collection into a real journey, from flow.yaml
  -> repo sync    environments, mock, monitor; commits postman/ and .postman/
  -> test job     starts the API, runs smoke, contract and rules over HTTP; fails the run on failure
```

Before bootstrap, the workflow also looks up the API Catalog's system environments. The first three stages are one upstream action, `postman-api-onboarding-action`, which passes each stage's IDs to the next.

**On a rerun,** the committed `services/<name>/.postman/resources.yaml` tells the actions which workspace, spec and collections already exist, so they are updated rather than duplicated. If its commit fails to push, fix that before rerunning, or the next run will not have the saved IDs.

## Decisions

| Decision | Why |
| --- | --- |
| Call the upstream action directly, not the starter asset | The starter passes `spec-path` as `spec-url`, which must be an HTTPS URL. It also uses `@v0`, while the current release is v4.3.1. |
| Pin actions to commit SHAs | Tags can move. The upstream docs still show `@v3`; v4 changed exported environments from JSON to YAML. |
| Read the spec from the checkout, not a raw GitHub URL | It works in private repos and always matches the commit being run. |
| Service details in a folder, not in the workflow | The same workflow file works for every service; only data changes. |
| One repo per service | Postman allows one workspace per linked repo. |
| Run our own test job | The built-in one only warns, so a job can be green while its tests fail. |
| Test a running service, not a mock | A mock returns the spec's own examples, so its tests cannot fail in a useful way. |
| Fresh service and random credential for each collection | No leftover data, and authentication is really checked. |
| Keep the mock private | Onboarding creates one for API consumers. Upstream defaults to public, which is a poor default for insurance data shapes. Our tests do not use it. |
| No production targets | See the warning below. |
| Check `service.json` before anything runs | A typo or a broken file used to be skipped quietly, leaving a green run that tested less than it seemed to. |
| Block breaking spec changes on reruns | The run stops before anything in Postman changes. Override with `allow_breaking_changes`. |

**Why production is excluded.** The upstream action creates a monitor that runs the smoke collection once per onboarding, even with no schedule set. It uses the `prod` environment, then `dev`, then whichever comes first. For this service, smoke files a claim and pays a settlement, so against production that would create real records. The workflow refuses environments with production-style names, such as `prod` or `production`, and any address the spec describes as production. It cannot recognise a production address that the spec does not label. Allow production once there is a read-only smoke flow.

## What is universal, and what changes per service

| Universal | Changes per service |
| --- | --- |
| The workflow, the order of stages, pinned versions | Name, domain, spec |
| Three collections with the same roles | Environments and base URLs |
| Rerun behaviour and saved state | Auth type and where the credential comes from |
| Spec-derived contract checks | Smoke journey (`flow.yaml`), test data and business-rule checks |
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

### Building what the generator cannot

I planted faults in the claims service, one at a time, and counted how many each collection noticed. An unbroken copy passes everything.

| Faults planted | Generated smoke and contract | With the hand-written rules |
| --- | --- | --- |
| 35 faults, first version of the rules (14 requests) | 2 caught | 9 caught |
| The same 35, after I extended the rules (34 requests) | 2 caught | 35 caught |
| **20 new faults, written before I extended the rules** | **1 caught** | **13 caught** |

**The last row is the fair score.** The rules were extended to cover the first 35, so catching those proves little. The generated checks missed faults such as authentication not being enforced, denied claims being payable, and paying more than was approved.

**Known gaps.** The seven faults that still get through:

- an unknown policy, a missing approved amount, or an amount sent as text is accepted
- a partial approval is refused
- the line-of-business and filed-before filters are ignored
- a malformed body returns a 500

The [rules collection](services/claims-processing/tests) covers what the spec states only in prose. The loan example has had less of this work: its 10 rule requests have not been tested with planted faults.

**A contract run can pass on errors alone.** Its checks accept any documented response, so 243 of 243 passed when five of its seven requests got a 400 or 404. The test runner now fails smoke and contract runs unless every request succeeds.

**Generated requests also need real test data.** A working service rejects the spec's example claim (its incident date is now more than 90 days old), and random amounts can settle for more than was approved. The `test` block in [`service.json`](services/claims-processing/service.json) supplies valid values, with dates relative to today. The collections in Postman are unchanged.

Still needed from the claims team:

- **Test data** that is valid in their environment: policies, dates and amounts.
- **Credentials and permissions.** The checks confirm a credential was sent, not that the right people are allowed or refused.
- **Business rules and side effects,** such as whether a settlement actually pays out, and how to clean up test claims.

**Why this matters in operation.** A failing contract check usually means the service and spec disagree, so it can go to the API's owners. A failing smoke check may instead be expired credentials, stale test data, or a network problem. And a green result means "matches the spec", not "works". Teams that treat it as the latter will stop trusting it after the first incident it misses.

### Problems found in the claims spec

- No `required` fields in any response schema.
- Six operations need auth but do not document a 401, so an expired key shows up as a contract failure.
- Seven error responses have no documented body.
- It mentions a file-upload rate limit, but there is no upload endpoint.
- Adjudication does not document a 400, so a service that validates the decision breaks its own contract.

## API Catalog and automated coverage

### How a service gets into the catalog

| Step | Done by | Status |
| --- | --- | --- |
| Workspace linked to its Git repo, which is what the catalog lists | Upstream action | Live |
| Spec, collections and environments in that workspace | Upstream action | Live |
| Postman environments linked to system environments (Development, Staging) | Lookup built here, link made by the upstream action | Live: 2 of 2 matched |
| CI results reported with the matching environment | Postman CLI, run by the test runner built here | Live: smoke, contract and rules listed as passed |

I confirmed this through the [API Catalog API](https://learning.postman.com/docs/api-catalog/explore), not only from the workflow's own log. Each CI run is listed with its commit, branch and environment.

**Set up once per Postman team:** an Enterprise plan or trial, and system environments named **Development** and **Staging**. Without them, onboarding still works, but the run shows a warning and the service is not filed under an environment.

**Why the service shows as `critical`:** its CI runs pass, but the catalog also counts the upstream monitor. That runs once per onboarding against `claims-api-dev.example.com`, which does not exist. With a real dev address that Postman's cloud can reach, it would have something to test. The spec has not been linted, so that signal is empty.

### What runs automatically

| When | What runs |
| --- | --- |
| After every onboarding | Smoke, contract and rules, on the collections just exported |
| Push to `main` or a pull request touching a service | The same, for every service with a `test` block |
| Weekdays at 06:17 UTC | The same. This catches drift only once `test.baseUrl` points at a deployed service, because the stand-in changes only with this repo. |

[`test-service.yml`](.github/workflows/test-service.yml) finds services by itself, so adding one needs no workflow change. A run that checks nothing counts as a failure, and so does a service with a broken `service.json`.

### Pre-built or built here

**Pre-built, used as is:** workspace, spec upload, collection generation, environments, repo link and export.

**Built here, because:**

- **Test runner:** the built-in tests only warn, and have no way to supply valid data.
- **Business-rule checks:** the generator cannot read prose.
- **System environment lookup:** upstream expects the IDs to be typed in by hand.
- **[Config check](scripts/check-service.mjs):** stops on production targets, committed secret values, broken files, and settings that do not match the spec.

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

**Result:** no workflow changes. You write `service.json`, `flow.yaml` and a few business-rule checks. Testing the customer's *deployed* loan service is a bigger step, because it needs certificates, tokens and network access from the platform team.

> Loan Origination has not been onboarded live yet. Offline, its collections passed against [a running loan service](examples/loan-origination/app/server.mjs) I wrote from the spec: 19 smoke, 242 contract and 19 rule checks. The collections came from the pinned generator.

### How the two specs differ

| | Claims (onboarded) | Loan Origination | Effect on onboarding |
| --- | --- | --- | --- |
| Auth in `securitySchemes` | API key or OAuth2 | JWT bearer | Different credential name in `service.json` |
| Auth in the description | Same | JWT **and mutual TLS** | The generator cannot see mTLS |
| Infrastructure | Lambda and ECS | ECS behind an ALB | Different network access |
| CI/CD | GitLab CI | GitHub Actions | This workflow fits loan's real pipeline better |
| Base path | `/v3` | `/v1` | Handled automatically |
| File upload | None | `POST /applications/{applicationId}/documents` | Left out of smoke; the contract run uploads a small sample file |
| Asynchronous work | None declared | Underwriting returns `202` | Smoke confirms it started; a rule check waits for the decision |
| Operations | 7 | 7 | None |
| Generator warnings | 25 | 15 | None; warnings do not stop a run |

### What stays the same and what changes

| Stays the same | Changes |
| --- | --- |
| Both workflows and the test runner, copied without edits | The repo: Postman links each repo to one workspace |
| Order: bootstrap, smoke flow, repo sync, tests | `openapi.yaml` |
| Three generated collections, mock, monitor, saved IDs | `service.json`: name, domain, URLs, credential name, test data |
| Breaking-change check, and no production targets | `flow.yaml` (the smoke journey) and the business-rule checks |

### Where each value comes from

Use this table to work out `service.json` and `flow.yaml` for any spec.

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

**Step 1. Create the repo and copy the shared files.** The last command copies the running service and its business-rule checks; for a real customer service, those come from its team. Run this from the folder that contains `demos`:

```bash
gh repo create loan-origination-demo --public --clone
cd loan-origination-demo
git config user.name "<your name>"
git config user.email "<your GitHub noreply address>"
mkdir -p .github services/loan-origination/postman
cp -r ../demos/.github/workflows .github/
cp -r ../demos/scripts .
curl -fsSL -o services/loan-origination/openapi.yaml \
  https://raw.githubusercontent.com/postman-cs/cse-case-study-exercise/main/specs/loan-origination-api-openapi.yaml
cp -r ../demos/examples/loan-origination/{app,tests} services/loan-origination/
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
  ],
  "test": {
    "start": "exec node app/server.mjs",
    "baseUrl": "http://127.0.0.1:18080/v1",
    "environment": "dev",
    "rules": "tests/[Rules] loan-origination",
    "uploads": {
      "uploadDocument": { "file": "tests/fixtures/income.txt" }
    },
    "contractRecord": {
      "operationId": "createApplication",
      "pathVariable": "applicationId",
      "idField": "id",
      "body": {
        "applicantId": "app_1111111111",
        "productType": "auto_loan",
        "requestedAmount": 18000,
        "termMonths": 48,
        "annualIncome": 60000,
        "employmentStatus": "full_time"
      }
    }
  }
}
```

The `test` block is what makes the service testable: how to start it, where it listens, a file to upload, and a record for the contract checks to read. For a deployed environment, drop `start`, set `baseUrl` to its address and supply the credential as `TEST_CREDENTIAL`.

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
- [ ] A green `test` job: 19 smoke, 242 contract and 19 rule checks

**Step 7. Run it again.** The workspace and collection IDs should stay the same.

### If a run fails

| Symptom | Likely cause and fix |
| --- | --- |
| Preflight rejects the API key | The secret is wrong or missing. Set it again. |
| The onboard step fails on credentials | The access token expired. Repeat step 4. |
| Assets appear in the claims workspace | It was run from the `demos` repo. Use a separate one. |
| The `test` job is skipped, with a warning | `service.json` has no `test` block, or the collections were not exported. |
| "Something is already listening" (on your machine) | Another program uses that port. Change it in `test.baseUrl`. |
| API Catalog warning | No Enterprise plan, or no system environment with a matching name. Onboarding still works. A network failure during this lookup stops the run: start it again. |
| The breaking-change check stops the run | If the change is intended, add `-f allow_breaking_changes=true`. |
| The monitor fails in Postman | Expected: `example.com` addresses do not exist. |

### What changes for the real loan service

Everything above tests a loan service started inside CI. Pointing the tests at a deployed one means solving these:

1. **Mutual TLS.** The spec requires it only in its description, so no generated check covers it. Calls would fail while connecting, before any test ran. The test runner would need a client certificate, passed with `--ssl-client-cert` and `--ssl-client-key`, plus `--ssl-extra-ca-certs` for a private CA. First ask the lending team which callers need it.
2. **Tokens.** JWTs expire, so the pipeline must request one just before the tests. In CI the runner signs its own token, which only works because it also starts the service.
3. **Network.** If the ALB is internal, GitHub-hosted runners and Postman's cloud monitors cannot reach it. That needs a self-hosted runner inside the network.
4. **File upload.** The generated request has no file attached, and the first test run failed on it. `test.uploads` supplies one; the real service may accept only certain formats.
5. **Underwriting.** A `202` means queued. Confirming the decision means checking the application repeatedly, which `flow.yaml` cannot do. The rules collection waits two seconds; a real service may need polling.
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

None of these block onboarding into Postman, so that can happen while access requests are in progress.

### Using a different spec

Follow the same steps, after checking that:

- [ ] It is OpenAPI 3.0 or 3.1, and every operation has an `operationId`
- [ ] The first `security` entry is an API key or bearer token
- [ ] Its examples match its own schemas
- [ ] A create operation returns the new record's ID

**Payment Refund,** the third provided spec, fails the second and third checks. Offline, 7 of its 208 contract checks failed. Six were missing credentials, because its first auth option needs a person to log in. One was an invalid example, where `full_refund` sets `amount` to `null`. Fix both before onboarding it.

## Scaling to 50 services, then org-wide

The slow part is not the automation. It is specs, access and owners. So the plan sorts services by what blocks them, not by product line.

### Sort services first

| Group | Has | Path |
| --- | --- | --- |
| **A. Ready** | Accurate spec, GitHub Actions, reachable from a runner | Onboard now, in batches |
| **B. Needs a spec** | API Gateway, but no spec or an outdated one | Export the spec, have the owner review it, then as A |
| **C. Needs access** | Internal ALB, Kubernetes or mTLS | Onboard now without tests; test once a runner and certificates exist |
| **D. GitLab** | GitLab CI | Same service folder, run by a GitLab CI template |

The size of each group is the first thing to find out. The scenario says only that "some" services have specs.

### First 60 days: the pilot

| Days | Work | Waits for | Finished when |
| --- | --- | --- | --- |
| 1-10 | Inventory and sort all 50. Request a Postman service account, secrets, runner access and one owner per service. | Platform team | Every service has a group and an owner |
| 5-20 | Onboard 3 with the platform team: one payments, one lending, one claims on GitLab | Service account | The platform team has onboarded one without help |
| 15-40 | Group A in weekly batches. At the same time: specs for B, runner for C, template for D. | Each item's own blocker only | Group A in the catalog, tests running |
| 35-60 | B, C and D as they unblock | Specs, network, certificates | Every service is onboarded or has a named blocker and owner |

The last three rows overlap on purpose: missing mTLS certificates should not delay a Lambda service with a good spec. The exit test is honest reporting, not 50 green ticks. The VP can show the CIO how many are onboarded, how many are tested, and what blocks the rest.

### What has to change in the workflow

| Today | At 50 services |
| --- | --- |
| Shared files copied into each repo | One central repo holding a versioned reusable workflow. Each service repo keeps its folder and a few lines that call it, so a fix ships once. |
| Personal access token that expires | Service-account key; the actions create a fresh token each run |
| Commits straight to `main` | Pull requests, to respect branch protection |
| Manual onboarding | Also run when the spec changes |
| A person reads results | API Catalog view of failing and stale services, reviewed weekly by the platform team |

### Who does what

| Repeatable, no help needed | Needs the service team | Needs the platform team |
| --- | --- | --- |
| Workspace, spec, collections, environments, catalog entry, contract checks | Smoke journey, test data, business rules, acting on failures | Secrets, runner and network access, certificates, GitLab template |

**Spend effort by risk.** Every service gets generated checks. Hand-written rules go first to services that move money or make decisions, like claims and lending.

### After day 60

- **By day 90** the platform team runs this alone. They own the central workflow, version updates and the service account. Service teams own their folders.
- **Org-wide,** teams onboard themselves by adding a folder. Expand to a new product line only when the previous one has an owner for every service.
- **Measure** services in the catalog with an owner, services tested in the last 7 days, and time from finding an API to a first successful call. Record that last one before the pilot, or there is nothing to compare with.

### What will go wrong

| Risk | Response |
| --- | --- |
| Specs drift from the code | Contract checks run on every push and on weekdays, against a deployed service |
| Red tests get ignored | Every service has an owner. Contract failures go to them; access failures go to the platform team. |
| Upstream actions change | The actions this repo calls are pinned. The Postman CLI is not, and the onboarding action loads its own nested actions by tag. Try upgrades on one service first. |
| Tests create real records | Production names and addresses are refused, and tests need an agreed environment and cleanup |

## Validation

**Confirmed by live runs:**

- The workspace, spec, three collections, `dev` and `staging` environments, mock and monitor were created, and the repo was linked.
- `postman/` and `.postman/` were committed to this repo by the workflow.
- Reruns kept the same workspace, spec, collection and environment IDs.

- Tests pass in CI against the running claims service: 22 smoke, 243 contract and 98 rule checks ([run](https://github.com/asaunders-toptal/demos/actions/runs/51864897343)).

**Confirmed on my machine:** the planted faults and the stub-server results above, the loan service's three collections, and that the pinned generator accepts all three provided specs.

**Not tested:** the customer's own services, a live loan onboarding, the GitLab path, and a rerun with a breaking spec change.

**The monitor's run is expected to fail**, because it targets `claims-api-dev.example.com`, which does not exist.

### Problems hit while building it

Onboarding worked on the first run. My first version tested against Postman's mock, which took four fixes:

| Symptom | Cause | Fix |
| --- | --- | --- |
| Every call returned 401 | Private mocks authenticate with `x-api-key`, the same header the claims API uses, so the collection's own auth overwrote the mock's key | Send the mock key as the service key when the names match |
| Every call returned 404 | The mock serves paths under `/v3`, but the generated mock environment leaves that out | Add the base path in the test step |
| Filing a claim returned 409 | The mock can answer with any saved example, including errors | Ask for the success example with `x-mock-response-code`, on a temporary copy |
| Smoke did not start | The Postman CLI has no JUnit output for collections run from a folder | Save smoke output as text |

The first two also affect anyone using the generated "Mock" environment by hand in Postman.

**Then I dropped the mock,** because the third fix gave the problem away: I was asking for success and then checking that I got it. Testing a running service instead brought up new problems:

| Symptom | Cause | Fix |
| --- | --- | --- |
| The spec's own example claim is invalid | It is now more than 90 days old | Dates relative to today |
| Loan contract run failed | The generated upload request has no file | Supply one through `test.uploads` |
| First CI test run failed | I hard-coded the Postman CLI's install path | Call it from `PATH` |

**Moving to an Enterprise team** for the API Catalog brought up three more:

| Symptom | Cause | Fix |
| --- | --- | --- |
| Onboarding failed halfway with a 500 | Postman's server timed out while the smoke collection was being rebuilt. The new IDs had not been saved yet. | Checked what existed, saved those IDs in `.postman/resources.yaml`, and reran. It repaired the same workspace. |
| The next run refused to continue | Environment files exported from the old team had no matching ID | Removed them; onboarding recreates them from `service.json` |
| The catalog listed the service but no CI runs | Tests ran from temporary copies outside the repo | Run the collections from their place in the repo, then restore the files |

To move a service between teams: disconnect the repo from the old workspace, delete `.postman/` and `postman/environments/`, replace both secrets, and rerun. **A failure before repo sync leaves assets whose IDs are not saved,** so check Postman before retrying.

## Trade-offs

- **I wrote both the claims service and its rule checks,** so they share my reading of the spec. The generated contract checks are independent of it.
- **The stand-in is simple.** It keeps data in memory and supports the API key only, not OAuth2.
- **Reruns create small commits,** because of the random amounts and a content hash.
- **Direct commits to the branch** keep the demo simple. A customer would more likely want a pull request.
- **Onboarding is started by hand.** Tests run automatically, but onboarding does not yet run when a spec changes.
- **The monitor cannot be turned off** through the onboarding action. Avoiding it means calling the lower-level actions separately.
- **The workflow exports collections as YAML** (Postman's v3 format), which runs with the Postman CLI, not Newman. JSON copies are in [`services/claims-processing/exports`](services/claims-processing/exports). They were taken by hand with `postman collection get <id> --json`, so reruns do not update them.
- **The smoke flow adds `claimId` to request bodies** as well as the URL, an upstream quirk. A service that rejects unknown fields would return an error.

## Use of AI

Claude Code read the upstream actions and specs, wrote the workflows, test runner, stand-in services, rule checks, `flow.yaml` and these documents, ran the offline tests, and started and debugged the live runs.
