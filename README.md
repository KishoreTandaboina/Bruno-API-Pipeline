# Bruno API Pipeline

A [Bruno](https://www.usebruno.com/) API collection that tests the public [JSONPlaceholder](https://jsonplaceholder.typicode.com/) REST API and the [Trevor Blades Countries](https://countries.trevorblades.com/) GraphQL API. Every run can be recorded in a daily, human-readable report.

## Quick start

Requires [Node.js](https://nodejs.org/) 20 or later.

```sh
npm install          # installs the pinned Bruno CLI locally
npm run report       # runs Get-Users and appends the result to today's report
npm run report:all   # runs every request in the collection
```

Results are printed to the terminal and appended to `reports/YYYY-MM-DD.txt`.

## Collection contents

| Path | Description |
| --- | --- |
| `opencollection.yml` | Collection metadata. |
| `environments/QA.yml` | `baseURL` (JSONPlaceholder) and `graphqlURL` (Countries API). |
| `JSON-PlaceHolder-Tests/` | REST requests: `Get-Users`, `Get-Users-List`, `Get-User-Posts`, and `User` (creates a post). |
| `Trevor-Blades-Tests/` | GraphQL request that looks up Brazil. |
| `scripts/run-with-report.js` | Runs requests with Bruno CLI and writes the daily report. |
| `.github/workflows/bruno-tests.yaml` | Runs the whole collection in GitHub Actions. |

Every request has assertions, so a run fails when an API returns unexpected data, not only when it is unreachable.

## Running requests with a report

```sh
# Default request (JSON-PlaceHolder-Tests/Get-Users.yml)
npm run report

# Specific request files or folders
npm run report -- JSON-PlaceHolder-Tests/User.yml
npm run report -- JSON-PlaceHolder-Tests Trevor-Blades-Tests/GraphQL.yml

# Everything, against a chosen environment
npm run report:all -- --env QA

# All options
npm run report -- --help
```

| Option | Default | Description |
| --- | --- | --- |
| `-e`, `--env <name>` | `$BRUNO_ENV` or `QA` | Environment from `environments/`. |
| `-a`, `--all` | off | Run every request folder. |
| `-t`, `--timeout <seconds>` | `300` | Stop the run if it takes longer; `0` disables. |
| `--max-body-chars <n>` | `100000` | Truncate each response body in the report; `0` disables. |

Use these commands whenever an AI agent or a person runs requests so that every execution is recorded. Sending a request from the Bruno desktop app does not create a report.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | All requests, assertions, and tests passed. |
| `1` | A request, assertion, or test failed, or the CLI could not run. |
| `2` | Invalid arguments (unknown environment, bad path, and so on). Nothing is run. |
| `124` | The run exceeded `--timeout`. |
| `130` | The run was interrupted (for example, Ctrl+C). |

### Report format

Each run appends one entry to `reports/YYYY-MM-DD.txt`, named by the machine's local date. An entry contains:

- Local timestamp with UTC offset, a run ID, the environment, targets, overall result, duration, and exit code.
- For each request: name, file, method and URL, status code, response time, size, every assertion and test with its result, request and response headers, and the response body.
- Raw Bruno CLI output, when the run did not pass.

## Security

- **Reports stay local.** `reports/` is excluded from Git. On macOS and Linux, report files are readable only by their owner.
- **Credentials are redacted.** `Authorization`, `Cookie`, `Set-Cookie`, API-key and token headers are removed from reports. Query parameters whose names look like secrets (`api_key`, `token`, `password`, `signature`, and so on) and credentials embedded in URLs are replaced with `REDACTED`. Response bodies are recorded as returned, so avoid running requests whose responses contain secrets.
- **No shell is involved.** The script runs the Bruno CLI directly with Node.js and only accepts request files or folders inside this collection.
- **Credentials stay on the original host.** `forwardAuthorizationHeader` is disabled, so `Authorization` headers are not sent to a different host after a redirect.
- **Scripts run in Bruno's safe sandbox** (the CLI default), which blocks filesystem access and external npm packages.
- **Keep secrets out of the repository.** Put them in a `.env` file in the collection root, which is excluded from Git, and reference them as `{{process.env.MY_SECRET}}`. In CI, provide them as GitHub Actions secrets.

## Continuous integration

[`.github/workflows/bruno-tests.yaml`](.github/workflows/bruno-tests.yaml) runs `npm run report:all` on every push and pull request, and on demand with a chosen environment. The daily report is uploaded as a build artifact for 14 days. The workflow has read-only repository permissions and pins every action to a commit SHA.

## Running in the Bruno app

1. Open this folder as a collection in Bruno.
2. Select the **QA** environment.
3. Open a request, such as **JSON-PlaceHolder-Tests > Get-Users**, and send it.

## Troubleshooting

- **`Bruno CLI was not found`**: run `npm install`. To use a different installation, set `BRUNO_CLI_PATH` to its `bin/bru.js`.
- **`Unknown environment`**: the name must match a file in `environments/`, such as `QA` for `environments/QA.yml`.
- **`Invalid item: missing type`**: Bruno CLI treats every `.yml` file in the collection as a request, whatever folder it is in. Use the `.yaml` extension for any other YAML files, as the GitHub workflow does.
- **`npm audit` warnings**: these come from Bruno CLI's dependencies and are resolved by upgrading `@usebruno/cli` in `package.json` when a fixed release is available.
