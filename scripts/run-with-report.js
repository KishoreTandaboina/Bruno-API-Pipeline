#!/usr/bin/env node
"use strict";

const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseArgs } = require("node:util");

const COLLECTION_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const REPORT_DIRECTORY = path.join(COLLECTION_ROOT, "reports");
const ENVIRONMENT_DIRECTORY = path.join(COLLECTION_ROOT, "environments");
const DEFAULT_REQUEST = path.join("JSON-PlaceHolder-Tests", "Get-Users.yml");
const DEFAULT_ENVIRONMENT = "QA";
const DEFAULT_TIMEOUT_SECONDS = 300;
const DEFAULT_MAX_BODY_CHARS = 100000;
const MAX_CAPTURED_OUTPUT_CHARS = 1000000;
const REQUEST_FILE_EXTENSIONS = new Set([".yml", ".bru"]);
const NON_REQUEST_DIRECTORIES = new Set([".git", ".github", "environments", "node_modules", "reports", "scripts"]);
const SENSITIVE_HEADERS = [
  "Authorization",
  "Proxy-Authorization",
  "Cookie",
  "Set-Cookie",
  "X-API-Key",
  "API-Key",
  "X-Auth-Token",
  "X-Access-Token",
  "X-CSRF-Token",
];
const SENSITIVE_HEADER_NAMES = new Set(SENSITIVE_HEADERS.map((name) => name.toLowerCase()));
const SENSITIVE_QUERY_PARAMETER = /(key|token|secret|password|passwd|signature|sig|auth|credential)/i;
const REDACTED = "[REDACTED]";
const REDACTED_URL_VALUE = "REDACTED";
const EXIT_USAGE = 2;
const EXIT_TIMEOUT = 124;

const HELP = `Run Bruno requests and append the results to reports/YYYY-MM-DD.txt.

Usage:
  node scripts/run-with-report.js [options] [request-file-or-folder ...]

With no paths, runs ${DEFAULT_REQUEST.split(path.sep).join("/")}.

Options:
  -e, --env <name>            Bruno environment from environments/ (default: $BRUNO_ENV or ${DEFAULT_ENVIRONMENT})
  -a, --all                   Run every request folder in the collection
  -t, --timeout <seconds>     Stop the run after this many seconds; 0 disables (default: ${DEFAULT_TIMEOUT_SECONDS})
      --max-body-chars <n>    Truncate each response body in the report; 0 disables (default: ${DEFAULT_MAX_BODY_CHARS})
  -h, --help                  Show this help

Environment variables:
  BRUNO_ENV        Default environment name
  BRUNO_CLI_PATH   Path to the Bruno CLI entry point (bin/bru.js), if it is not installed locally or globally

Examples:
  npm run report
  npm run report -- JSON-PlaceHolder-Tests/User.yml
  npm run report:all -- --env QA
`;

class UsageError extends Error {}

function parseNonNegativeInteger(value, optionName) {
  if (!/^\d+$/.test(value)) {
    throw new UsageError(`${optionName} must be a non-negative integer, got "${value}".`);
  }
  return Number(value);
}

function parseOptions(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        env: { type: "string", short: "e" },
        all: { type: "boolean", short: "a" },
        timeout: { type: "string", short: "t" },
        "max-body-chars": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }

  const { values, positionals } = parsed;
  if (values.all && positionals.length > 0) {
    throw new UsageError("--all cannot be combined with request paths.");
  }

  return {
    help: Boolean(values.help),
    environment: values.env ?? process.env.BRUNO_ENV ?? DEFAULT_ENVIRONMENT,
    all: Boolean(values.all),
    paths: positionals,
    timeoutSeconds: values.timeout === undefined ? DEFAULT_TIMEOUT_SECONDS : parseNonNegativeInteger(values.timeout, "--timeout"),
    maxBodyChars:
      values["max-body-chars"] === undefined
        ? DEFAULT_MAX_BODY_CHARS
        : parseNonNegativeInteger(values["max-body-chars"], "--max-body-chars"),
  };
}

function listEnvironments() {
  if (!fs.existsSync(ENVIRONMENT_DIRECTORY)) {
    return [];
  }
  return fs
    .readdirSync(ENVIRONMENT_DIRECTORY)
    .filter((file) => REQUEST_FILE_EXTENSIONS.has(path.extname(file).toLowerCase()))
    .map((file) => path.parse(file).name)
    .sort();
}

function validateEnvironment(environment) {
  const environments = listEnvironments();
  if (!environments.includes(environment)) {
    const available = environments.length > 0 ? environments.join(", ") : "(none)";
    throw new UsageError(`Unknown environment "${environment}". Available environments: ${available}.`);
  }
}

function isInsideCollection(absolutePath) {
  const relativePath = path.relative(COLLECTION_ROOT, absolutePath);
  return relativePath !== "" && !relativePath.startsWith("..") && !path.isAbsolute(relativePath);
}

function resolveTarget(requestPath) {
  const absolutePath = path.resolve(COLLECTION_ROOT, requestPath);
  if (!fs.existsSync(absolutePath)) {
    throw new UsageError(`Path does not exist: ${requestPath}`);
  }

  // Resolve symlinks so a link inside the collection cannot point outside it.
  const realPath = fs.realpathSync(absolutePath);
  if (!isInsideCollection(realPath)) {
    throw new UsageError(`Path must be inside the collection: ${requestPath}`);
  }

  const relativePath = path.relative(COLLECTION_ROOT, realPath);
  if (NON_REQUEST_DIRECTORIES.has(relativePath.split(path.sep)[0])) {
    throw new UsageError(`Path is not a request file or folder: ${requestPath}`);
  }

  const stats = fs.statSync(realPath);
  if (stats.isDirectory()) {
    return { path: relativePath, isDirectory: true };
  }
  if (!stats.isFile() || !REQUEST_FILE_EXTENSIONS.has(path.extname(realPath).toLowerCase())) {
    throw new UsageError(`Not a Bruno request file (.yml, .yaml, or .bru): ${requestPath}`);
  }
  return { path: relativePath, isDirectory: false };
}

function listRequestFolders() {
  return fs
    .readdirSync(COLLECTION_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !NON_REQUEST_DIRECTORIES.has(entry.name))
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(path.join(COLLECTION_ROOT, name, "folder.yml")))
    .sort();
}

function resolveTargets(options) {
  if (options.all) {
    const folders = listRequestFolders();
    if (folders.length === 0) {
      throw new UsageError("No request folders were found in the collection.");
    }
    return folders.map((folder) => ({ path: folder, isDirectory: true }));
  }
  const paths = options.paths.length > 0 ? options.paths : [DEFAULT_REQUEST];
  return paths.map(resolveTarget);
}

function readCliEntryPoint(packageJsonPath) {
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  const bin = typeof packageJson.bin === "string" ? packageJson.bin : packageJson.bin?.bru;
  return bin ? path.resolve(path.dirname(packageJsonPath), bin) : undefined;
}

function resolveBrunoCli() {
  if (process.env.BRUNO_CLI_PATH) {
    const cliPath = path.resolve(process.env.BRUNO_CLI_PATH);
    if (!fs.existsSync(cliPath)) {
      throw new UsageError(`BRUNO_CLI_PATH does not exist: ${cliPath}`);
    }
    return cliPath;
  }

  const packageJsonCandidates = [];
  try {
    packageJsonCandidates.push(require.resolve("@usebruno/cli/package.json", { paths: [COLLECTION_ROOT] }));
  } catch {
    // Not installed locally; fall back to a global installation on PATH.
  }
  for (const directory of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    packageJsonCandidates.push(
      path.join(directory, "node_modules", "@usebruno", "cli", "package.json"),
      path.join(directory, "..", "lib", "node_modules", "@usebruno", "cli", "package.json")
    );
  }

  for (const candidate of packageJsonCandidates) {
    if (fs.existsSync(candidate)) {
      const entryPoint = readCliEntryPoint(candidate);
      if (entryPoint && fs.existsSync(entryPoint)) {
        return entryPoint;
      }
    }
  }
  throw new UsageError("Bruno CLI was not found. Run `npm install` in the collection folder, or set BRUNO_CLI_PATH.");
}

function formatLocalTimestamp(date) {
  const pad = (value, width = 2) => String(value).padStart(width, "0");
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absoluteOffset = Math.abs(offsetMinutes);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(absoluteOffset / 60))}:${pad(absoluteOffset % 60)}`
  );
}

function appendCapped(buffer, chunk) {
  if (buffer.length >= MAX_CAPTURED_OUTPUT_CHARS) {
    return buffer;
  }
  const combined = buffer + chunk;
  return combined.length > MAX_CAPTURED_OUTPUT_CHARS
    ? `${combined.slice(0, MAX_CAPTURED_OUTPUT_CHARS)}\n... [output truncated]`
    : combined;
}

function runBruno(cliPath, cliArguments, timeoutSeconds) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let interrupted = false;
    let settled = false;

    const child = spawn(process.execPath, [cliPath, ...cliArguments], {
      cwd: COLLECTION_ROOT,
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stopChild = () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
    };
    const onInterrupt = () => {
      interrupted = true;
      stopChild();
    };
    const timer = timeoutSeconds > 0 ? setTimeout(() => {
      timedOut = true;
      stopChild();
    }, timeoutSeconds * 1000) : undefined;

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onInterrupt);
      resolve({ stdout, stderr, timedOut, interrupted, ...result });
    };

    process.on("SIGINT", onInterrupt);
    process.on("SIGTERM", onInterrupt);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      process.stdout.write(chunk);
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
      stderr = appendCapped(stderr, chunk);
    });
    child.on("error", (error) => finish({ exitCode: null, error }));
    child.on("close", (exitCode, signal) => finish({ exitCode, signal }));
  });
}

function redactUrl(value) {
  if (typeof value !== "string") {
    return value;
  }
  try {
    const url = new URL(value);
    if (url.username || url.password) {
      url.username = url.username ? REDACTED_URL_VALUE : "";
      url.password = url.password ? REDACTED_URL_VALUE : "";
    }
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAMETER.test(key)) {
        url.searchParams.set(key, REDACTED_URL_VALUE);
      }
    }
    return url.toString();
  } catch {
    return value;
  }
}

function redactHeaders(headers) {
  if (!headers || typeof headers !== "object") {
    return headers;
  }
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, SENSITIVE_HEADER_NAMES.has(name.toLowerCase()) ? REDACTED : value])
  );
}

function formatValue(value, maxChars) {
  if (value === undefined || value === null || value === "") {
    return "(empty)";
  }
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (maxChars > 0 && text.length > maxChars) {
    return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} characters; use --max-body-chars 0 to include everything]`;
  }
  return text;
}

function indent(text, prefix = "  ") {
  return text
    .split(/\r?\n/)
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

function formatCheckResults(title, results, describe) {
  if (!Array.isArray(results) || results.length === 0) {
    return [];
  }
  const passed = results.filter((result) => result.status === "pass").length;
  const lines = [`${title} (${passed}/${results.length} passed):`];
  for (const result of results) {
    const status = result.status === "pass" ? "PASS" : String(result.status ?? "unknown").toUpperCase();
    lines.push(`  [${status}] ${describe(result)}`);
    if (result.error) {
      lines.push(indent(String(result.error), "         "));
    }
  }
  return lines;
}

function describeAssertion(assertion) {
  const expression = [assertion.lhsExpr, assertion.rhsExpr].filter(Boolean).join(": ");
  return expression || assertion.description || "(assertion)";
}

function describeTest(test) {
  return test.description || test.name || "(test)";
}

const CHECK_RESULT_FIELDS = ["preRequestTestResults", "assertionResults", "testResults", "postResponseTestResults"];

// Bruno reports a request as "pass" when it completes, even if its assertions or tests fail.
function requestPassed(result) {
  if (result.status !== "pass" || result.error) {
    return false;
  }
  return CHECK_RESULT_FIELDS.every(
    (field) => !Array.isArray(result[field]) || result[field].every((check) => check.status === "pass")
  );
}

function formatRequestResult(result, maxBodyChars) {
  const request = result.request ?? {};
  const response = result.response ?? {};
  const status = requestPassed(result) ? "PASS" : "FAIL";
  const lines = [
    "------------------------------------------------------------",
    `[${status}] ${result.name ?? "(unnamed request)"}${result.path ? ` (${result.path})` : ""}`,
    `Request:  ${request.method ?? "?"} ${redactUrl(request.url) ?? "?"}`,
  ];

  if (response.status !== undefined) {
    const details = [
      `${response.status}${response.statusText ? ` ${response.statusText}` : ""}`,
      response.responseTime === undefined ? undefined : `${response.responseTime} ms`,
      response.size === undefined ? undefined : `${response.size} bytes`,
    ].filter(Boolean);
    lines.push(`Response: ${details.join(", ")}`);
  } else {
    lines.push("Response: (none)");
  }
  if (result.error) {
    lines.push(`Error: ${result.error}`);
  }

  lines.push(
    ...formatCheckResults("Pre-request tests", result.preRequestTestResults, describeTest),
    ...formatCheckResults("Assertions", result.assertionResults, describeAssertion),
    ...formatCheckResults("Tests", result.testResults, describeTest),
    ...formatCheckResults("Post-response tests", result.postResponseTestResults, describeTest)
  );

  if (request.headers && Object.keys(request.headers).length > 0) {
    lines.push("Request headers:", indent(formatValue(redactHeaders(request.headers), 0)));
  }
  if (response.headers && Object.keys(response.headers).length > 0) {
    lines.push("Response headers:", indent(formatValue(redactHeaders(response.headers), 0)));
  }
  if (response.status !== undefined) {
    lines.push("Response body:", indent(formatValue(response.data, maxBodyChars)));
  }
  return lines.join("\n");
}

function readJsonReport(jsonReportPath) {
  if (!fs.existsSync(jsonReportPath)) {
    return { results: [], error: "Bruno CLI did not produce a JSON report." };
  }
  try {
    const report = JSON.parse(fs.readFileSync(jsonReportPath, "utf8"));
    const iterations = Array.isArray(report) ? report : [report];
    return { results: iterations.flatMap((iteration) => iteration?.results ?? []) };
  } catch (error) {
    return { results: [], error: `Bruno CLI produced an invalid JSON report: ${error.message}` };
  }
}

function determineOutcome(run, report) {
  if (run.error) {
    return { label: "ERROR", exitCode: 1 };
  }
  if (run.timedOut) {
    return { label: "TIMEOUT", exitCode: EXIT_TIMEOUT };
  }
  if (run.interrupted) {
    return { label: "INTERRUPTED", exitCode: 130 };
  }
  if (run.exitCode !== 0) {
    return { label: "FAIL", exitCode: run.exitCode ?? 1 };
  }
  if (report.error) {
    return { label: "ERROR", exitCode: 1 };
  }
  if (!report.results.every(requestPassed)) {
    return { label: "FAIL", exitCode: 1 };
  }
  return { label: "PASS", exitCode: 0 };
}

function buildReportEntry({ runId, startedAt, durationMs, environment, targets, run, report, outcome, maxBodyChars }) {
  const passed = report.results.filter(requestPassed).length;
  const lines = [
    "============================================================",
    `Timestamp:   ${formatLocalTimestamp(startedAt)}`,
    `Run ID:      ${runId}`,
    `Environment: ${environment}`,
    `Targets:     ${targets.map((target) => target.path).join(", ")}`,
    `Result:      ${outcome.label} (${report.results.length} request(s): ${passed} passed, ${report.results.length - passed} failed)`,
    `Duration:    ${durationMs} ms`,
    `Exit code:   ${outcome.exitCode}`,
  ];

  if (run.timedOut) {
    lines.push("Note:        The run exceeded the timeout and was stopped.");
  }
  if (run.interrupted) {
    lines.push("Note:        The run was interrupted.");
  }
  if (run.error) {
    lines.push(`Runner error: ${run.error.message}`);
  }
  if (report.error) {
    lines.push(`Report error: ${report.error}`);
  }

  for (const result of report.results) {
    lines.push(formatRequestResult(result, maxBodyChars));
  }

  // The per-request section already covers successful runs; include raw CLI output only when it helps diagnose a problem.
  if (outcome.label !== "PASS" || report.results.length === 0) {
    lines.push("------------------------------------------------------------", "Bruno CLI output:", indent(run.stdout.trimEnd() || "(none)"));
  }
  if (run.stderr.trim()) {
    lines.push("Bruno CLI errors:", indent(run.stderr.trimEnd()));
  }
  return `${lines.join("\n")}\n\n`;
}

function writeReport(startedAt, entry) {
  fs.mkdirSync(REPORT_DIRECTORY, { recursive: true, mode: 0o700 });
  const reportPath = path.join(REPORT_DIRECTORY, `${formatLocalTimestamp(startedAt).slice(0, 10)}.txt`);
  // A single append call keeps each entry contiguous even when runs overlap.
  fs.appendFileSync(reportPath, entry, { encoding: "utf8", mode: 0o600 });
  return reportPath;
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }

  validateEnvironment(options.environment);
  const targets = resolveTargets(options);
  const cliPath = resolveBrunoCli();

  const startedAt = new Date();
  const runId = crypto.randomBytes(4).toString("hex");
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "bruno-report-"));
  const jsonReportPath = path.join(temporaryDirectory, "report.json");

  let run;
  let report;
  try {
    const cliArguments = [
      "run",
      ...(targets.some((target) => target.isDirectory) ? ["-r"] : []),
      ...targets.map((target) => target.path),
      "--env",
      options.environment,
      "--reporter-json",
      jsonReportPath,
      // Must stay last: this option takes a variable number of values.
      "--reporter-skip-headers",
      ...SENSITIVE_HEADERS,
    ];
    run = await runBruno(cliPath, cliArguments, options.timeoutSeconds);
    report = readJsonReport(jsonReportPath);
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }

  const outcome = determineOutcome(run, report);
  const entry = buildReportEntry({
    runId,
    startedAt,
    durationMs: Date.now() - startedAt.getTime(),
    environment: options.environment,
    targets,
    run,
    report,
    outcome,
    maxBodyChars: options.maxBodyChars,
  });
  const reportPath = writeReport(startedAt, entry);

  console.log(`\n${outcome.label}: appended run ${runId} to ${path.relative(process.cwd(), reportPath) || reportPath}`);
  return outcome.exitCode;
}

main().then(
  (exitCode) => {
    process.exitCode = exitCode;
  },
  (error) => {
    if (error instanceof UsageError) {
      console.error(`Error: ${error.message}\n\nRun with --help for usage.`);
      process.exitCode = EXIT_USAGE;
    } else {
      console.error(error);
      process.exitCode = 1;
    }
  }
);
