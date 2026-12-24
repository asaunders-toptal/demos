# Adapting the workflow for Loan Origination

**Short version:** onboarding against a mock needs no workflow changes, only a new repo and service folder. Testing the real service needs changes to the test step. The real work is network access and mutual TLS, both of which depend on the platform team.

This is an analysis. Loan Origination has not been onboarded. The generator results below come from running the pinned upstream release offline on the provided spec.

## How the two services differ

| | Claims (onboarded) | Loan Origination |
| --- | --- | --- |
| Infrastructure | Mixed Lambda and ECS | ECS behind an ALB |
| CI/CD | GitLab CI | GitHub Actions |
| Auth in the spec | API key or OAuth2 | JWT bearer token |
| Auth in the description | Same as the spec | JWT **and mutual TLS** |
| File upload | None | `POST /applications/{id}/documents` |
| Asynchronous work | None declared | Underwriting returns `202` and finishes later |
| Operations / generator warnings | 7 / 25 | 7 / 15 |

## What stays the same

The stages, pinned versions, three collections, mock, saved state, breaking-change check, and the rule against a `prod` environment. Loan smoke also writes: it submits an application and triggers underwriting.

The generator accepts the spec as it is, with one request for each of the 7 operations.

## What changes

### 1. Repo and configuration

Use a separate repo, because Postman links each repo to one workspace. Add `services/loan-origination/` with the spec and a `service.json`:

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
        { "key": "RESPONSE_TIME_THRESHOLD", "value": "2000" }
      ]
    }
  ]
}
```

The credential is `bearerToken` instead of `apiKey`, because that is the variable the generated collections use for this spec. Add `staging` the same way.

### 2. Mutual TLS

The spec's description requires mTLS for service-to-service calls, but its `securitySchemes` lists only JWT. The generator reads only `securitySchemes`, so nothing it produces mentions certificates. Against the real service, calls that need mTLS would fail at connection time, before any check runs.

- **First, ask the lending team** which callers need mTLS: every client, or only direct service-to-service traffic.
- **If tests need it,** the test step must write the certificate and key to disk and pass `--ssl-client-cert` and `--ssl-client-key` to the Postman CLI. A private CA also needs `--ssl-extra-ca-certs`.
- The onboarding action has certificate inputs, but they configure the CI workflow it generates, which this repo turns off.

### 3. A short-lived token

JWTs expire, so the test step needs a token minted just before the run, not a stored secret. The contract checks also verify that the token is shaped like a JWT, so the test step sends a JWT-shaped placeholder to the mock. We need to know who issues real tokens and how a pipeline can request one.

### 4. Network access

An ALB on internal subnets is not reachable from GitHub-hosted runners or from Postman's cloud monitors. Tests against the real service need a self-hosted runner inside the VPC. Onboarding and mock tests can still use GitHub-hosted runners.

### 5. The smoke journey

It needs its own `flow.yaml`. The auto-derived one repeats the claims mistake: it reads the application ID from `$.underwritingResult.applicationId`, which may not exist until underwriting has run. The correct source is `$.id`. In addition:

- **Upload:** the generated request has an empty file field. It needs a small test document, and any virus scanning or file-type rules must accept it.
- **Underwriting:** `202` proves the job was queued, not finished. Confirming the result means polling `GET /applications/{id}`, which the flow format does not cover. Start by checking the `202` only.
- **Duplicates:** one active application is allowed per applicant and product. The fixed example applicant would get a `409` on the second run, so tests need fresh applicants or a cleanup step.

## What the generated checks would prove

The limits are the same as for claims. No response schema has `required` fields, so an empty `{}` response would satisfy the schema checks. Six secured operations do not document a `401`, so an expired token appears as a contract failure. Three error responses have no documented body.

## What we need from the platform team

| Need | Blocks |
| --- | --- |
| Self-hosted runner in the lending VPC, allowed through the ALB's security group | Any test against the real service |
| Client certificate, key and CA for a test identity, with a rotation owner | mTLS calls |
| A way for the pipeline to obtain a JWT | All authenticated calls |
| Confirmed dev and staging URLs | Environments |
| Test applicants, and approval to trigger underwriting in dev | Smoke; `HealthResponse` lists a credit bureau dependency, so confirm that dev does not call a live one |

None of these block onboarding itself. The workspace, spec, collections and mock can be delivered on day one while the access requests are in progress.

## Suggested order

1. Add the folder and onboard against the mock.
2. Ask the lending team to add mTLS, `401` responses and `required` fields to the spec.
3. Get the runner, certificate and token in place, then point the test step at dev.
4. Add the upload and underwriting steps once test data is agreed.
