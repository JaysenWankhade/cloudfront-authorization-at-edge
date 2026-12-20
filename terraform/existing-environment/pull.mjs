#!/usr/bin/env node
// SPDX-License-Identifier: MIT-0

/*
  Maps a running environment to Terraform, so that Terraform can update its Lambda@Edge handlers in place.
  See README.md in this directory. It only reads from AWS.

    node pull.mjs --distribution-id <id> --dir <environment directory>   # first time
    node pull.mjs --dir <environment directory>                          # download the same versions again, e.g. in CI
    node pull.mjs --dir <environment directory> --refresh                # take what is live now as the new baseline
    node pull.mjs --dir <environment directory> --compare                # what changed in the distribution since the first time

  It reads the distribution, and downloads the function versions that the distribution uses. Files in the directory:
    baseline.json                    which function versions were live. Commit this one.
    live/                            the code and configuration.json of those versions. Contains secrets, git-ignored.
    distribution-config.backup.json  the distribution as it was the first time, for reference. Git-ignored.
    distribution.tf, main.tf         the Terraform configuration. Written once, then yours to edit.

  Needs the AWS CLI, Terraform, and "npm ci" in the root of the repository.
*/

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const HANDLERS = {
  check_auth: "CheckAuthHandler",
  parse_auth: "ParseAuthHandler",
  refresh_auth: "RefreshAuthHandler",
  sign_out: "SignOutHandler",
  http_headers: "HttpHeadersHandler",
  trailing_slash: "TrailingSlashHandler",
};
const USAGE = "Usage: node pull.mjs --dir <directory> [--distribution-id <id>] [--refresh | --compare] [--handler check_auth=<function name>]";

class UserError extends Error {}

function run(command, args, options) {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      maxBuffer: 2 ** 28,
      stdio: ["ignore", "pipe", "inherit"],
      ...options,
    });
  } catch (err) {
    if (err.code === "ENOENT") throw new UserError(`${command} is not installed, or not on the PATH`);
    if (err.stdout) process.stderr.write(err.stdout);
    throw new UserError(`"${command} ${args.slice(0, 2).join(" ")}" failed, see above`);
  }
}

function aws(...args) {
  // Versions of the AWS CLI before 2.13 don't read AWS_ENDPOINT_URL themselves
  const endpoint = process.env.AWS_ENDPOINT_URL ? ["--endpoint-url", process.env.AWS_ENDPOINT_URL] : [];
  const env = { ...process.env, AWS_PAGER: "" };
  return JSON.parse(run("aws", [...args, "--output", "json", "--region", "us-east-1", ...endpoint], { env }));
}

/** Finds the handlers among the functions that the distribution uses */
export function findHandlers(distributionConfig, functionNames = {}) {
  const handlers = {};
  const behaviors = [distributionConfig.DefaultCacheBehavior, ...(distributionConfig.CacheBehaviors?.Items ?? [])];
  for (const behavior of behaviors) {
    for (const { LambdaFunctionARN: arn } of behavior.LambdaFunctionAssociations?.Items ?? []) {
      const [, , , , , , functionName, version] = arn.split(":");
      const handler = Object.keys(HANDLERS).find((key) =>
        functionNames[key] ? functionNames[key] === functionName : functionName.includes(HANDLERS[key])
      );
      if (!handler) continue; // Not one of ours, it stays as it is
      const known = (handlers[handler] ??= {
        function_name: functionName,
        version,
        version_arn: arn,
        path_patterns: [],
      });
      if (known.version_arn !== arn) {
        throw new UserError(
          `The distribution uses more than one version of ${handler}: ${known.version_arn} and ${arn}. ` +
            "Let all behaviors use the same version first."
        );
      }
      if (behavior.PathPattern) known.path_patterns.push(behavior.PathPattern);
    }
  }
  if (!handlers.check_auth) {
    throw new UserError(
      "The distribution doesn't use a function with CheckAuthHandler in its name. " +
        "If the functions have other names, specify them: --handler check_auth=<function name> --handler parse_auth=..."
    );
  }
  return handlers;
}

/**
 * Retries, because the calls to the AWS CLI block this process: meanwhile, the server may have closed the connection that
 * is kept open for the next download.
 */
async function fetchZip(url, versionArn) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url);
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      throw new UserError(`Downloading ${versionArn} failed with HTTP status ${response.status}`);
    } catch (err) {
      if (err instanceof UserError) throw err;
      if (attempt === 3) throw new UserError(`Downloading ${versionArn} failed: ${err.cause?.message ?? err.message}`);
    }
  }
}

/** Downloads the code of a function version. Versions never change, so the hash must match the one in the baseline. */
async function download(live) {
  const { Configuration: configuration, Code: code } = aws("lambda", "get-function", "--function-name", live.version_arn);
  const zip = await fetchZip(code.Location, live.version_arn);
  const sha256 = createHash("sha256").update(zip).digest("base64");
  if (sha256 !== (live.code_sha256 ?? configuration.CodeSha256)) {
    throw new UserError(`The code of ${live.version_arn} does not have the expected hash`);
  }

  const { default: AdmZip } = await import("adm-zip").catch(() => {
    throw new UserError('Run "npm ci" in the root of the repository first');
  });
  const codePackage = new AdmZip(zip);
  if (!codePackage.getEntry("configuration.json")) {
    throw new UserError(`${live.version_arn} has no configuration.json, so it is not a handler of this solution`);
  }
  const { Role: role, Handler: handler, Runtime: runtime } = configuration;
  return { live: { ...live, code_sha256: sha256, role, handler, runtime }, codePackage };
}

function toHcl(value) {
  if (Array.isArray(value)) return `[${value.map(toHcl).join(", ")}]`;
  if (typeof value === "object") {
    return `{\n${Object.entries(value).map(([k, v]) => `${toHcl(k)} = ${toHcl(v)}\n`).join("")}}`;
  }
  return typeof value === "string" ? JSON.stringify(value).replace(/([$%])\{/g, "$1$1{") : String(value);
}

/**
 * Writes the body of a resource, given its values (from the state) and the schema of the provider. Going by the schema
 * means that no setting is overlooked, whichever provider version is in use.
 */
export function toHclBody(schema, values, expressions = new Map()) {
  const isEmpty = (v) => v === null || v === undefined || v === "" || (typeof v === "object" && !Object.keys(v).length);
  const lines = [];
  for (const [name, attribute] of Object.entries(schema.attributes ?? {})) {
    const value = values[name];
    const isReadOnly = attribute.computed && !attribute.optional;
    if (isReadOnly || ["id", "tags_all"].includes(name) || isEmpty(value)) continue;
    if (value === 0 && name === "response_completion_timeout") continue; // 0 means not set, but is not accepted
    lines.push(`${name} = ${expressions.get(value) ?? toHcl(value)}`);
  }
  for (const [name, { block }] of Object.entries(schema.block_types ?? {})) {
    for (const nested of [values[name] ?? []].flat()) {
      lines.push("", `${name} {`, toHclBody(block, nested, expressions), "}");
    }
  }
  return lines.join("\n");
}

/** Reads the distribution with the Terraform provider, through an import into a temporary state, and returns it as HCL */
function distributionToHcl(distributionId, handlers, dir) {
  const workDir = mkdtempSync(join(tmpdir(), "auth-at-edge-"));
  // The provider is a large download. Leave it where "terraform init" in the environment directory will find it.
  const dataDir = join(dir, ".terraform");
  const env = { ...process.env, ...(existsSync(dataDir) ? {} : { TF_DATA_DIR: dataDir }) };
  const terraform = (...args) => run("terraform", args, { cwd: workDir, env });
  try {
    writeFileSync(
      join(workDir, "main.tf"),
      `terraform {
        required_providers {
          aws = {
            source  = "hashicorp/aws"
            version = ">= 6.0"
          }
        }
      }
      provider "aws" {
        region = "us-east-1"
      }
      resource "aws_cloudfront_distribution" "this" {}`
    );
    terraform("init", "-input=false", "-no-color");
    terraform("import", "-input=false", "-no-color", "aws_cloudfront_distribution.this", distributionId);
    const [{ values }] = JSON.parse(terraform("show", "-json")).values.root_module.resources;
    const [{ resource_schemas: schemas }] = Object.values(
      JSON.parse(terraform("providers", "schema", "-json")).provider_schemas
    );
    const references = new Map(
      Object.entries(handlers).map(([handler, { version_arn }]) => [
        version_arn,
        `module.handlers.function_arns[${JSON.stringify(handler)}]`,
      ])
    );
    const hcl = `# The live distribution, as read by pull.mjs. From now on, this file is the source: edit it to change the distribution.

resource "aws_cloudfront_distribution" "this" {
${toHclBody(schemas.aws_cloudfront_distribution.block, values, references)}

lifecycle {
prevent_destroy = true
}
}
`;
    writeFileSync(join(workDir, "distribution.tf"), hcl);
    terraform("fmt", "distribution.tf");
    return readFileSync(join(workDir, "distribution.tf"), "utf8");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/** Lists the settings of a distribution as path => value. Leaves out empty ones, and the order where it has no meaning. */
function flatten(value, path = "", settings = new Map()) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const key = item?.Id ?? item?.PathPattern ?? item?.EventType ?? item?.HeaderName ?? item?.ErrorCode;
      if (typeof item !== "object") settings.set(`${path} includes ${item}`, "yes");
      else flatten(item, `${path}[${key ?? JSON.stringify(item)}]`, settings);
    }
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const name = path ? `${path}.${key}` : key;
      if (key === "CacheBehaviors") settings.set("order of the behaviors", child.Items?.map((b) => b.PathPattern).join(", "));
      if (key !== "Quantity") flatten(child, key === "Items" ? path : name, settings);
    }
  } else if (value) {
    settings.set(path, value);
  }
  return settings;
}

/** Returns the real differences between two configurations of a distribution, as reported by the AWS CLI */
export function compareDistributions(before, after) {
  const [old, current] = [flatten(before), flatten(after)];
  return [...new Set([...old.keys(), ...current.keys()])]
    .filter((path) => old.get(path) !== current.get(path))
    .map((path) => ({ path, before: old.get(path) ?? "(not set)", after: current.get(path) ?? "(not set)" }));
}

function mainTf({ distribution_id, account_id }, dir) {
  const moduleDir = join(dirname(fileURLToPath(import.meta.url)), "module");
  let source = relative(dir, moduleDir).replaceAll("\\", "/");
  if (!source.startsWith(".")) source = `./${source}`;
  return `# The Lambda@Edge handlers of CloudFront distribution ${distribution_id}. Written by pull.mjs, yours to edit.
# See README.md next to pull.mjs.

terraform {
  required_version = ">= 1.9.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0"
    }
  }

  # The state contains secrets, and you need it to update and to recover: keep it in an encrypted bucket with versioning
  # backend "s3" {
  #   bucket       = "my-terraform-state"
  #   key          = "auth-at-edge/${distribution_id}.tfstate"
  #   region       = "us-east-1"
  #   use_lockfile = true
  # }
}

provider "aws" {
  region              = "us-east-1"
  allowed_account_ids = [${JSON.stringify(account_id)}]
}

variable "rollback" {
  description = "Emergency brake. true puts CloudFront back on the function versions in baseline.json, whatever is configured below."
  type        = bool
  default     = false
}

module "handlers" {
  source          = ${JSON.stringify(source)}
  environment_dir = path.module
  rollback        = var.rollback

  # Set to true to move all handlers to the code in this repository
  update_code = false

  # Who may open which site. The new check-auth needs either this policy, or allow_all_signed_in_users = true
  # authorization_policy = {
  #   bucket = "my-existing-bucket"
  #   region = "us-east-1"
  # }

  # Changes to the live configuration.json. Everything that you don't mention stays as it is
  configuration_changes = {
    # logLevel    = "error"
    # httpHeaders = { "X-Frame-Options" = "SAMEORIGIN" }
  }
}

import {
  to = aws_cloudfront_distribution.this
  id = ${JSON.stringify(distribution_id)}
}

import {
  for_each = module.handlers.import_ids
  to       = module.handlers.aws_lambda_function.handler[each.key]
  id       = each.value
}

output "changes" {
  description = "What is different from baseline.json, by handler"
  value       = module.handlers.changes
}

output "function_arns" {
  description = "The function versions that CloudFront uses"
  value       = module.handlers.function_arns
}
`;
}

const GITIGNORE = `# Contain secrets. Run pull.mjs to get live/ back.
/live/
/distribution-config.backup.json
/.build/
*.tfplan
*.tfstate
*.tfstate.*
/.terraform/
`;

async function main() {
  let options;
  try {
    ({ values: options } = parseArgs({
      options: {
        dir: { type: "string" },
        "distribution-id": { type: "string" },
        refresh: { type: "boolean", default: false },
        compare: { type: "boolean", default: false },
        handler: { type: "string", multiple: true, default: [] },
      },
    }));
  } catch (err) {
    throw new UserError(`${err.message}\n${USAGE}`);
  }
  if (!options.dir) throw new UserError(USAGE);

  const dir = resolve(options.dir);
  const baselinePath = join(dir, "baseline.json");
  const existing = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : undefined;
  const distributionId = options["distribution-id"] ?? existing?.distribution_id;
  if (!distributionId) throw new UserError(`${USAGE}\nSpecify --distribution-id the first time`);
  if (existing && existing.distribution_id !== distributionId) {
    throw new UserError(`${dir} is for distribution ${existing.distribution_id}. Use one directory per distribution.`);
  }

  const { Account: accountId } = aws("sts", "get-caller-identity");
  if (existing && existing.account_id !== accountId) {
    throw new UserError(`${dir} is for AWS account ${existing.account_id}, but your credentials are for ${accountId}`);
  }
  if (options.compare) {
    const backupPath = join(dir, "distribution-config.backup.json");
    if (!existsSync(backupPath)) throw new UserError(`There is no ${backupPath} to compare with`);
    const { DistributionConfig: config, Status: status } = aws("cloudfront", "get-distribution", "--id", distributionId).Distribution;
    const differences = compareDistributions(JSON.parse(readFileSync(backupPath, "utf8")), config);
    console.log(`The distribution (${status}) has ${differences.length || "no"} differences with distribution-config.backup.json`);
    for (const { path, before, after } of differences) console.log(`  ${path}\n    was: ${before}\n    now: ${after}`);
    return;
  }
  mkdirSync(dir, { recursive: true });
  const writeOnce = (name, content) => {
    if (existsSync(join(dir, name))) return;
    writeFileSync(join(dir, name), content());
    console.log(`Wrote ${name}`);
  };
  writeOnce(".gitignore", () => GITIGNORE);

  let baseline = existing;
  if (!existing || options.refresh) {
    const { DistributionConfig: config } = aws("cloudfront", "get-distribution", "--id", distributionId).Distribution;
    const functionNames = Object.fromEntries(options.handler.map((h) => h.split("=")));
    const unknown = Object.keys(functionNames).filter((key) => !HANDLERS[key]);
    if (unknown.length) throw new UserError(`Unknown handler ${unknown}. Use one of: ${Object.keys(HANDLERS).join(", ")}`);
    baseline = {
      distribution_id: distributionId,
      account_id: accountId,
      handlers: findHandlers(config, functionNames),
    };
    writeOnce("distribution-config.backup.json", () => JSON.stringify(config, null, 2));
  }

  const codePackages = {};
  for (const [handler, { function_name, version }] of Object.entries(baseline.handlers)) {
    const { live, codePackage } = await download(baseline.handlers[handler]);
    baseline.handlers[handler] = live;
    codePackages[handler] = codePackage;
    console.log(`${handler}: ${function_name}, version ${version} (${live.runtime})`);
    if (existing && !options.refresh) continue;
    const latest = aws("lambda", "get-function-configuration", "--function-name", function_name);
    if (latest.CodeSha256 !== live.code_sha256) {
      console.warn(`  Warning: $LATEST has other code than version ${version}, which CloudFront uses. An update replaces $LATEST.`);
    }
  }
  // Only now, because live/ and baseline.json must be about the same versions, also if a download fails
  for (const [handler, codePackage] of Object.entries(codePackages)) {
    rmSync(join(dir, "live", handler), { recursive: true, force: true });
    codePackage.extractAllTo(join(dir, "live", handler), true);
  }
  writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + "\n");
  if (existing && options.refresh) console.log("These versions are the new baseline: a rollback now goes back to them.");

  writeOnce("main.tf", () => mainTf(baseline, dir));
  if (!existsSync(join(dir, "distribution.tf"))) console.log("Reading the distribution with Terraform ...");
  writeOnce("distribution.tf", () => distributionToHcl(distributionId, baseline.handlers, dir));
  if (/custom_header \{/.test(readFileSync(join(dir, "distribution.tf"), "utf8"))) {
    console.warn("Warning: distribution.tf has values of custom origin headers. If these are secret, move them to a variable before you commit.");
  }

  if (!existing) {
    const { signOutUrl, jwks } = JSON.parse(readFileSync(join(dir, "live", "check_auth", "configuration.json"), "utf8"));
    if (!signOutUrl || !jwks) {
      console.log(
        `\nThe live handlers look like a version before ${signOutUrl ? "2.1.3" : "2.1.0"}. ` +
          "With update_code = true, the module adds the settings that the new code needs."
      );
    }
    console.log(`\nNext, in ${dir}: run "terraform init" and "terraform plan". It must say: 1 to import, 0 to add, 0 to change, 0 to destroy.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof UserError ? `Error: ${err.message}` : err);
    process.exitCode = 1;
  });
}
