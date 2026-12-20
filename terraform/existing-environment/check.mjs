#!/usr/bin/env node
// SPDX-License-Identifier: MIT-0

/*
  Checks a Terraform plan for an existing environment, before you apply it. See README.md in this directory.

    terraform plan -out=plan.tfplan
    node check.mjs [--access cases.json] [--allow-distribution-changes] plan.tfplan

  1. The plan may only update handlers in place, and point the distribution to their new versions. Nothing may be
     created, replaced or deleted.
  2. The live and the new version of each changed handler get the same requests, on this computer and without network
     access. That shows errors (such as a setting that the new code misses) and differences in behavior.
     With --access, check-auth also gets the requests in a file that says who visits what, for example:
     [{ "email": "jane@example.com", "groups": ["Finance"], "path": "/banking/" }]

  Exit code 0: fine. 1: there are problems, don't apply before you understand them. 2: wrong usage.
*/

import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// ---------------------------------------------------------------------------------------------------------------------
// 1. The plan
// ---------------------------------------------------------------------------------------------------------------------

/** Leaves out the Lambda ARNs, and gives lists a fixed order where CloudFront doesn't care about it */
function normalize(value, key) {
  if (Array.isArray(value)) {
    const items = value.map((item) => normalize(item));
    return key === "ordered_cache_behavior" ? items : items.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  }
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .filter((k) => k !== "lambda_arn")
      .sort()
      .map((k) => [k, normalize(value[k], k)])
  );
}

function distributionChanges({ before, after, after_unknown: unknown }) {
  return Object.keys({ ...before, ...after })
    .filter((key) => unknown?.[key] !== true && key !== "wait_for_deployment") // That one is for Terraform only
    .filter((key) => JSON.stringify(normalize(before[key], key)) !== JSON.stringify(normalize(after[key], key)));
}

/** Returns what is wrong with the plan, what it does, and the handlers that it updates */
export function evaluatePlan(plan, { allowDistributionChanges = false } = {}) {
  const problems = [];
  const notes = [];
  const packages = {};
  if (plan.errored || plan.complete === false) {
    problems.push('The plan is incomplete, because "terraform plan" failed. Fix the error that it reported first.');
  }
  for (const { mode, type, address, index, change } of plan.resource_changes ?? []) {
    const action = change.actions.join(" and ");
    if (mode !== "managed" || action === "no-op") continue;

    if (type === "aws_lambda_function" && action === "update") {
      packages[index] = change.after.filename;
      notes.push(`${index}: updates function ${change.after.function_name} in place, and publishes a new version`);
    } else if (type === "aws_lambda_function" && action === "delete" && change.before.skip_destroy) {
      notes.push(`${index}: goes back to the version in baseline.json. Function ${change.before.function_name} stays, Terraform only forgets it`);
    } else if (type === "aws_cloudfront_distribution" && action === "update") {
      const changed = distributionChanges(change);
      if (changed.length) {
        const message = `${address}: changes more than the function versions: ${changed.join(", ")}`;
        (allowDistributionChanges ? notes : problems).push(message);
      } else {
        notes.push(`${address}: changes the function versions only`);
      }
    } else if (type === "aws_iam_role_policy" && address.endsWith(".authorization_policy[0]")) {
      notes.push(`${address}: ${action} (permission to read the authorization policy)`);
    } else {
      problems.push(`${address}: would ${action}`);
    }
  }
  return { problems, notes, packages };
}

// ---------------------------------------------------------------------------------------------------------------------
// 2. The handlers
// ---------------------------------------------------------------------------------------------------------------------

const HOST = "check.example.com";

function jwt(config, privateKey, { email, groups, ...claims }) {
  const [, , , region, , pool] = config.userPoolArn.split(":");
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: `https://cognito-idp.${region}.amazonaws.com/${pool.split("/")[1]}`,
    aud: config.clientId,
    token_use: "id",
    iat: now,
    exp: now + 3600,
    sub: "00000000-0000-0000-0000-000000000000",
    "cognito:username": "check",
    email,
    email_verified: true,
    ...(groups?.length ? { "cognito:groups": groups } : {}),
    ...claims,
  };
  const encode = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const content = `${encode({ alg: "RS256", kid: "check" })}.${encode(payload)}`;
  return `${content}.${sign("RSA-SHA256", Buffer.from(content), privateKey).toString("base64url")}`;
}

function viewerRequest(path, cookies = {}) {
  const [uri, querystring = ""] = path.split("?");
  const cookie = Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join("; ");
  const headers = { host: [{ key: "Host", value: HOST }], ...(cookie ? { cookie: [{ key: "Cookie", value: cookie }] } : {}) };
  return { Records: [{ cf: { config: {}, request: { method: "GET", clientIp: "192.0.2.1", uri, querystring, headers } } }] };
}

/** The requests for each handler: description => event */
function requestsFor(handler, config, privateKey, accessCases) {
  const signedIn = (claims) => {
    const idToken = jwt(config, privateKey, claims);
    const prefix = `CognitoIdentityServiceProvider.${config.clientId}`;
    return config.cookieCompatibility === "elasticsearch"
      ? { "ID-TOKEN": idToken, "ACCESS-TOKEN": "a", "REFRESH-TOKEN": "r" }
      : {
          [`${prefix}.LastAuthUser`]: "check",
          [`${prefix}.check.idToken`]: idToken,
          [`${prefix}.check.accessToken`]: "a",
          [`${prefix}.check.refreshToken`]: "r",
        };
  };
  const visitor = { email: "check@example.com", groups: config.requiredGroup ? [config.requiredGroup] : [] };
  switch (handler) {
    case "check_auth":
      return {
        "visitor who isn't signed in": viewerRequest("/"),
        "signed-in visitor": viewerRequest("/", signedIn(visitor)),
        ...Object.fromEntries(
          accessCases.map(({ path, ...claims }) => [
            `${claims.email}${claims.groups?.length ? ` (${claims.groups.join(", ")})` : ""} visits ${path}`,
            viewerRequest(path, signedIn(claims)),
          ])
        ),
      };
    case "parse_auth":
      return { "sign-in refused by Cognito": viewerRequest(`${config.redirectPathSignIn}?error=access_denied&error_description=test`) };
    case "refresh_auth":
      return { "refresh without cookies": viewerRequest(`${config.redirectPathAuthRefresh}?requestedUri=%2F&nonce=1`) };
    case "sign_out":
      return { "signed-in visitor signs out": viewerRequest(config.signOutUrl ?? "/signout", signedIn(visitor)) };
    case "http_headers":
      return { "response from the origin": { Records: [{ cf: { response: { status: "200", statusDescription: "OK", headers: {} } } }] } };
    case "trailing_slash":
      return { "folder URL": viewerRequest("/folder/"), "file URL": viewerRequest("/folder/page.html") };
    default:
      return {};
  }
}

/** Runs in a child process: loads the handler in this directory, and gives it the events */
async function runHandler(dir) {
  const { events, jwks, policy } = JSON.parse(readFileSync(0, "utf8"));
  const require = createRequire(join(dir, "/"));
  // The only things on the network are the signing keys of the test tokens, and the authorization policy
  require("https").request = (...args) => {
    const url = String(args[0]?.href ?? (typeof args[0] === "string" ? args[0] : args[0]?.hostname ?? args[0]?.host));
    const callback = args.find((arg) => typeof arg === "function");
    const request = new EventEmitter();
    const body = url.includes("cognito-idp") ? JSON.stringify(jwks) : /[/.]s3\./.test(url) ? policy : undefined;
    const respond = () => {
      if (body === undefined) return request.emit("error", new Error(`No network access in this check (${url})`));
      const response = Object.assign(Readable.from([Buffer.from(body)]), {
        statusCode: 200,
        headers: { "content-type": "application/json", etag: '"check"' },
      });
      callback?.(response);
      request.emit("response", response);
    };
    return Object.assign(request, {
      end: () => (setImmediate(respond), request),
      write: () => true,
      setTimeout: () => request,
      destroy: () => request,
    });
  };
  const { handler } = require("./bundle.js");
  const results = {};
  for (const [description, event] of Object.entries(events)) {
    results[description] = await handler(event);
  }
  process.stdout.write("\n" + JSON.stringify(results), () => process.exit(0));
}

function run(dir, input) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^AWS_/i.test(name)));
  Object.assign(env, { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "none", AWS_SECRET_ACCESS_KEY: "none" });
  try {
    const output = execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--run", dir], {
      env,
      input: JSON.stringify(input),
      encoding: "utf8",
      timeout: 20_000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { results: JSON.parse(output.slice(output.lastIndexOf("\n") + 1)) };
  } catch (err) {
    const message = `${err.stderr ?? ""}`.match(/^\s*(?:Uncaught )?\w*Error.*$/m)?.[0].trim();
    return { error: message ?? err.message };
  }
}

/** Describes a response in comparable terms. Leaves out random values such as the nonce. */
export function describe(result) {
  const description = {};
  const { location, "set-cookie": cookies, ...headers } = result.headers ?? {};
  if (result.uri !== undefined) {
    return { result: "allowed", "requested from the origin": result.uri };
  }
  description.result = `HTTP ${result.status}`;
  if (location) {
    const url = new URL(location[0].value);
    description.result += ` to ${url.origin}${url.pathname}`;
    for (const [name, value] of url.searchParams) {
      if (!["state", "nonce", "code_challenge"].includes(name)) description[`parameter ${name}`] = value;
    }
  }
  const title = result.body?.match(/<title>([^<]*)/)?.[1].trim();
  if (title) description.page = title;
  for (const [name, [{ value }]] of Object.entries(headers)) description[`header ${name}`] = value;
  for (const { value } of cookies ?? []) {
    const [pair, ...attributes] = value.split(";").map((part) => part.trim());
    description[`cookie ${pair.split("=")[0]}`] = attributes.filter(Boolean).sort().join("; ");
  }
  return description;
}

export function compare(live, next) {
  const [before, after] = [describe(live), describe(next)];
  // With another result, everything else is different too, which is only noise
  const keys = before.result === after.result ? Object.keys({ ...before, ...after }) : ["result"];
  return keys
    .filter((key) => before[key] !== after[key])
    .map((key) => ({ key, before: before[key] ?? "(none)", after: after[key] ?? "(none)" }));
}

async function checkHandler(handler, zipPath, { environmentDir, accessCases, policy }) {
  const { default: AdmZip } = await import("adm-zip");
  const workDir = mkdtempSync(join(tmpdir(), "auth-at-edge-check-"));
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "check", alg: "RS256", use: "sig" }] };
  try {
    const dirs = { live: join(workDir, "live"), next: join(workDir, "next") };
    cpSync(join(environmentDir, "live", handler), dirs.live, { recursive: true });
    new AdmZip(zipPath).extractAllTo(dirs.next);
    const configs = {};
    for (const [version, dir] of Object.entries(dirs)) {
      configs[version] = JSON.parse(readFileSync(join(dir, "configuration.json"), "utf8"));
      // Trust the test tokens
      const config = configs[version].jwks ? { ...configs[version], jwks } : configs[version];
      writeFileSync(join(dir, "configuration.json"), JSON.stringify(config));
    }
    const input = (config) => ({ events: requestsFor(handler, config, privateKey, accessCases), jwks, policy });
    return { live: run(dirs.live, input(configs.live)), next: run(dirs.next, input(configs.next)) };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------------

function findPolicy(plan) {
  const modules = plan.prior_state?.values?.root_module?.child_modules ?? [];
  const object = modules.flatMap((m) => m.resources ?? []).find((r) => r.type === "aws_s3_object" && r.name === "authorization_policy");
  return object && Buffer.from(object.values.body_base64, "base64").toString();
}

async function main() {
  let options, positionals;
  try {
    ({ values: options, positionals } = parseArgs({
      allowPositionals: true,
      options: { access: { type: "string" }, "allow-distribution-changes": { type: "boolean", default: false } },
    }));
    if (positionals.length !== 1) throw new Error("Specify one plan file");
  } catch (err) {
    console.error(`${err.message}\nUsage: node check.mjs [--access cases.json] [--allow-distribution-changes] plan.tfplan`);
    return 2;
  }
  const planPath = resolve(positionals[0]);
  const environmentDir = process.cwd();
  if (!existsSync(join(environmentDir, "baseline.json"))) {
    console.error("Run this in the environment directory, the one with baseline.json");
    return 2;
  }
  const accessCases = options.access ? JSON.parse(readFileSync(options.access, "utf8")) : [];
  const plan = JSON.parse(execFileSync("terraform", ["show", "-json", planPath], { encoding: "utf8", maxBuffer: 2 ** 28 }));

  const { problems, notes, packages } = evaluatePlan(plan, { allowDistributionChanges: options["allow-distribution-changes"] });
  console.log("Plan");
  for (const note of notes) console.log(`  ${note}`);
  if (!notes.length && !problems.length) console.log("  no changes");

  const policy = findPolicy(plan);
  for (const [handler, zipPath] of Object.entries(packages)) {
    console.log(`\n${handler}`);
    const { live, next } = await checkHandler(handler, resolve(environmentDir, zipPath), { environmentDir, accessCases, policy });
    if (next.error) {
      problems.push(`${handler}: the new version fails: ${next.error}`);
      continue;
    }
    if (live.error) {
      console.log(`  The live version can't run on this computer, so there is no comparison: ${live.error}`);
      continue;
    }
    for (const [request, result] of Object.entries(next.results)) {
      const differences = compare(live.results[request], result);
      console.log(`  ${request}: ${differences.length ? "different" : "same"}`);
      for (const { key, before, after } of differences) console.log(`    ${key}\n      live: ${before}\n      new:  ${after}`);
      const outcome = differences.find(({ key }) => key === "result");
      if (outcome) problems.push(`${handler}: ${request}: ${outcome.before} becomes ${outcome.after}`);
    }
  }

  if (problems.length) {
    console.log(`\nProblems\n${problems.map((problem) => `  ${problem}`).join("\n")}\n\nDon't apply this plan before you understand these.`);
    return 1;
  }
  console.log(`\nOK. To apply: terraform apply ${positionals[0]}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === "--run") await runHandler(process.argv[3]);
  else process.exitCode = await main();
}
