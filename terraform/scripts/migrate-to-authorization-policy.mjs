#!/usr/bin/env node
// SPDX-License-Identifier: MIT-0

// Moves the access rules of the old check-auth into an authorization policy (see "Authorization policy" in
// terraform/README.md). It reads:
//
//   - who is in which Cognito group: a group gives access to the site it is named after, Global_Access to every site,
//   - exceptions and exceptionURLs in the source of the old check-auth/index.ts (parsed, never executed),
//   - the DeprecatedUrls.json that file imports,
//   - the policy that is already in S3, if any. Its rules are kept, the migrated ones are added.
//
// Then it decides every user and site twice, with the old rules and with the same code that check-auth runs now, and
// reports each difference. It changes nothing unless you pass --out or --upload, and never writes to Cognito.
//
//   node terraform/scripts/migrate-to-authorization-policy.mjs --help
//
// Exit code 0: done. 1: failed, nothing was uploaded. 2: wrong usage.

import { existsSync, realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  DEFAULT_POLICY_KEY,
  formatPolicy,
  prepareAwsEnvironment,
  readExistingPolicy,
  uploadPolicy,
} from "./policy-document.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

// These are hard-coded in the old check-auth too
const GLOBAL_ACCESS_GROUP = "Global_Access";
const NESTED_SITE_FOLDER = "Microsites";

// Cognito allows 5 ListGroups requests per second per user pool (20 per account), and 30 per second per account for
// ListUsersInGroup and ListUsers together. These quotas can't be raised, and other tools in the account share them.
const MAX_RPS = 5;
const DEFAULT_RPS = 4;
const COGNITO_PAGE_SIZE = 60; // the maximum, so as few requests as possible

const USAGE = `Usage: node migrate-to-authorization-policy.mjs --user-pool-id <id> [options]

  --user-pool-id <id>      The Cognito User Pool to read groups from, such as us-east-1_AbCdEfGhI
  --check-auth <file>      Source of the old check-auth, with exceptions and exceptionURLs
                           (default: src/lambda-edge/check-auth/index.ts in this repository)
  --bucket <name>          The existing bucket for the policy. A policy that is already there is merged
  --key <key>              Its key (default: auth-at-edge/authorization-policy.json)
  --bucket-region <region> The region of the bucket (default: the region of the User Pool)
  --out <file>             Write the policy to a new local file, to review it
  --upload                 Write the policy to the bucket
  --allow-lost-access      Upload even if someone would lose access that they have today
  --max-rps <number>       Cognito requests per second, at most ${MAX_RPS} (default: ${DEFAULT_RPS})

Without --out and --upload, it only reports. AWS credentials come from the standard places, such as AWS_PROFILE.`;

class UsageError extends Error {}

// ---------------------------------------------------------------------------------------------------------------------
// Pacing of the Cognito requests

const THROTTLING_CODES = new Set([
  "TooManyRequestsException",
  "ThrottlingException",
  "Throttling",
  "RequestLimitExceeded",
]);
const MAX_ATTEMPTS = 8;
const MAX_INTERVAL_MS = 2000;
const MAX_BACKOFF_MS = 20_000;

/**
 * Makes requests one at a time, evenly spaced. When Cognito throttles one anyway, because something else uses the
 * same quota, it backs off exponentially (with jitter) and halves the pace for the rest of the run.
 */
export class Pacer {
  requests = 0;
  throttled = 0;

  constructor({ maxRps = DEFAULT_RPS, sleep, now = Date.now, random = Math.random, log = console.log } = {}) {
    this.intervalMs = 1000 / maxRps;
    this.sleep = sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.now = now;
    this.random = random;
    this.log = log;
    this.nextAt = -Infinity;
  }

  async call(makeRequest) {
    for (let attempt = 1; ; attempt++) {
      const wait = this.nextAt - this.now();
      if (wait > 0) await this.sleep(wait);
      this.nextAt = this.now() + this.intervalMs;
      this.requests++;
      try {
        return await makeRequest();
      } catch (err) {
        const throttled = THROTTLING_CODES.has(err.code) || err.statusCode === 429;
        const retryable = throttled || err.statusCode >= 500 || err.retryable === true;
        if (!retryable || attempt === MAX_ATTEMPTS) throw err;
        if (throttled) {
          this.throttled++;
          this.intervalMs = Math.min(this.intervalMs * 2, MAX_INTERVAL_MS);
        }
        const backoff = Math.min(500 * 2 ** (attempt - 1), MAX_BACKOFF_MS);
        const delay = Math.round(backoff / 2 + (this.random() * backoff) / 2);
        this.log(`  ${err.code ?? err.message}: trying again in ${delay} ms`);
        await this.sleep(delay);
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading the old rules

async function loadTypeScript() {
  try {
    return (await import("typescript")).default;
  } catch (err) {
    throw new Error(`Run "npm ci" in the root of the repository first. (${err.message})`);
  }
}

/** Loads the policy code of check-auth itself, so this script can't disagree with it. Works on any Node.js version. */
export async function loadAuthorization() {
  const ts = await loadTypeScript();
  const source = await readFile(join(REPO_ROOT, "src/lambda-edge/shared/authorization.ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
}

/**
 * Finds exceptions, exceptionURLs, and the import of DeprecatedUrls.json in the source of the old check-auth.
 * Anything but plain literals is an error: a rule that can't be read must not be dropped silently.
 */
export async function parseLegacySource(source, file) {
  const ts = await loadTypeScript();
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const { diagnostics } = ts.transpileModule(source, { fileName: file, reportDiagnostics: true });

  const fail = (node, message) => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart());
    throw new Error(`${file}:${line + 1}: ${message}`);
  };
  const unwrap = (node) =>
    ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isTypeAssertionExpression(node)
      ? unwrap(node.expression)
      : node;
  const strings = (name, node) => {
    const list = unwrap(node);
    if (!ts.isArrayLiteralExpression(list)) fail(list, `${name} must be a list of plain strings`);
    return list.elements.map((element) => {
      const value = unwrap(element);
      if (!ts.isStringLiteralLike(value)) fail(value, `${name} must only contain plain strings`);
      return value.text;
    });
  };

  const found = { exceptions: [], exceptionURLs: [] };
  let deprecatedUrlsFile;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && Object.hasOwn(found, node.name.text)) {
      found[node.name.text].push(node);
    }
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /(^|\/)DeprecatedUrls\.json$/i.test(node.moduleSpecifier.text)
    ) {
      deprecatedUrlsFile = node.moduleSpecifier.text;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  for (const [name, declarations] of Object.entries(found)) {
    if (!declarations.length) {
      throw new Error(
        `${file} has no "${name}". Use --check-auth to point to the source of the old check-auth, the version ` +
          `with the hard-coded rules`
      );
    }
    if (declarations.length > 1) fail(declarations[1], `"${name}" is declared more than once`);
    const [node] = declarations;
    if (!node.initializer) fail(node, `"${name}" has no value`);
    const syntaxError = diagnostics.find((d) => d.start >= node.pos && d.start <= node.end);
    if (syntaxError) {
      fail(node, `syntax error in "${name}": ${ts.flattenDiagnosticMessageText(syntaxError.messageText, " ")}`);
    }
  }

  const exceptions = new Map();
  const object = unwrap(found.exceptions[0].initializer);
  if (!ts.isObjectLiteralExpression(object)) fail(object, `exceptions must be an object`);
  for (const property of object.properties) {
    if (
      !ts.isPropertyAssignment(property) ||
      !(ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
    ) {
      fail(property, `exceptions must only contain entries such as banking: ["someone@example.com"]`);
    }
    const site = property.name.text;
    exceptions.set(site, strings(`exceptions["${site}"]`, property.initializer));
  }
  return {
    exceptions,
    exceptionURLs: strings("exceptionURLs", found.exceptionURLs[0].initializer),
    deprecatedUrlsFile,
  };
}

async function readLegacyRules(file) {
  const { deprecatedUrlsFile, ...rules } = await parseLegacySource(await readFile(file, "utf8"), file);
  let deprecatedUrls = [];
  if (deprecatedUrlsFile) {
    const path = resolve(dirname(file), deprecatedUrlsFile);
    try {
      deprecatedUrls = JSON.parse(await readFile(path, "utf8"));
    } catch (err) {
      throw new Error(`Can't read ${path}, which ${file} imports. Without it, closed sites could open: ${err.message}`);
    }
    if (!Array.isArray(deprecatedUrls) || !deprecatedUrls.every((url) => typeof url === "string")) {
      throw new Error(`${path} must be a list of strings`);
    }
  }
  return { ...rules, deprecatedUrls };
}

/** What the old check-auth decided. groups and email are those in the ID token. */
export function legacyAllows(legacy, uri, { email, groups }) {
  const segments = uri.split("/");
  if (legacy.deprecatedUrls.includes(segments[1])) return false;
  if (segments.length === 2) return true;
  const site = segments[1] === NESTED_SITE_FOLDER ? `${NESTED_SITE_FOLDER}/${segments[2]}` : segments[1];
  return (
    !!legacy.exceptions.get(site)?.includes(email) ||
    legacy.exceptionURLs.includes(site) ||
    groups.has(GLOBAL_ACCESS_GROUP) ||
    groups.has(site)
  );
}

/**
 * The site in the policy for a name in the old rules, or the reason why there is none. The old check-auth compared
 * names with the address as the browser sent it, so "My%20Site" there is site "My Site" in the policy.
 */
export function toSite(authorization, name) {
  let site;
  try {
    site = decodeURIComponent(name);
  } catch {
    return { problem: "is not valid in an address" };
  }
  // In the policy "*" means every site. In the old rules it had no meaning: never let it widen access.
  if (site.includes("*")) return { problem: `contains "*", which had no special meaning in the old check-auth` };
  if (site === NESTED_SITE_FOLDER) return { problem: `is a folder of sites, and never gave access to the sites in it` };
  try {
    authorization.compilePolicy({
      formatVersion: authorization.POLICY_FORMAT_VERSION,
      nestedSiteFolders: [NESTED_SITE_FOLDER],
      openSites: [site],
    });
  } catch {
    return { problem: "can't be the name of a site, so it never gave access to anything" };
  }
  return { site };
}

/** Reads the groups that give access to a site, and their members */
export async function readCognitoGroups({ cognito, userPoolId, authorization, pacer, log }) {
  const names = [];
  let NextToken;
  do {
    const page = await pacer.call(() =>
      cognito.listGroups({ UserPoolId: userPoolId, Limit: COGNITO_PAGE_SIZE, NextToken }).promise()
    );
    names.push(...page.Groups.map((group) => group.GroupName));
    NextToken = page.NextToken;
  } while (NextToken);

  const groups = new Map(); // name -> site
  const skippedGroups = [];
  for (const name of names.sort()) {
    if (name === GLOBAL_ACCESS_GROUP) {
      groups.set(name, "*");
    } else if (name.startsWith(`${userPoolId}_`)) {
      // Cognito puts every user of an identity provider in such a group. Reading it would take the most requests of all.
      skippedGroups.push({ name, problem: "is the group that Cognito keeps for an identity provider" });
    } else {
      const { site, problem } = toSite(authorization, name);
      if (problem) skippedGroups.push({ name, problem });
      else groups.set(name, site);
    }
  }

  // One request per 60 members. Asking for the groups of each user instead would take at least one request per user.
  const users = new Map(); // username -> user
  let disabled = 0;
  let index = 0;
  for (const name of groups.keys()) {
    let members = 0;
    NextToken = undefined;
    do {
      const page = await pacer.call(() =>
        cognito
          .listUsersInGroup({ UserPoolId: userPoolId, GroupName: name, Limit: COGNITO_PAGE_SIZE, NextToken })
          .promise()
      );
      for (const { Username, Attributes = [], Enabled } of page.Users) {
        members++;
        if (Enabled === false) {
          disabled++;
          continue;
        }
        if (!users.has(Username)) {
          const attributes = Object.fromEntries(Attributes.map(({ Name, Value }) => [Name, Value]));
          users.set(Username, {
            claims: {
              sub: attributes.sub,
              "cognito:username": Username,
              email: attributes.email,
              email_verified: attributes.email_verified,
              identities: attributes.identities,
            },
            groups: new Set(),
          });
        }
        users.get(Username).groups.add(name);
      }
      NextToken = page.NextToken;
    } while (NextToken);
    log(`  ${++index}/${groups.size} ${name}: ${members} member(s)`);
  }
  for (const user of users.values()) user.claims["cognito:groups"] = [...user.groups];
  return { groups, skippedGroups, users: [...users.values()], disabled };
}

// ---------------------------------------------------------------------------------------------------------------------
// Building and checking the policy

/** Adds the old rules to the existing policy (or to an empty one). Nothing is removed from it. */
export function buildPolicy({ authorization, legacy, groups, users, existing, reservedPaths = [] }) {
  const base = existing ?? { formatVersion: authorization.POLICY_FORMAT_VERSION };
  const compiledBase = authorization.compilePolicy(base, { reservedPaths });
  const skipped = [];
  const grants = new Map(); // email -> sites
  const grant = (email, site) => {
    const key = email.trim().toLowerCase();
    if (key) grants.set(key, (grants.get(key) ?? new Set()).add(site));
  };
  const sitesOf = (setting, names) =>
    names.flatMap((name) => {
      const { site, problem } = toSite(authorization, name);
      if (problem) skipped.push(`${setting}: "${name}" ${problem}`);
      return problem ? [] : [site];
    });

  for (const [name, emails] of legacy.exceptions) {
    for (const site of sitesOf("exceptions", [name])) {
      for (const email of emails) grant(email, site);
    }
  }
  for (const user of users) {
    // Only an email address that check-auth will trust. Another one may belong to someone else, who'd get the access.
    const email = authorization.trustedEmail(compiledBase, user.claims);
    if (email) for (const name of user.groups) grant(email, groups.get(name));
  }

  const deprecatedSites = legacy.deprecatedUrls.flatMap((name) => {
    if (name === NESTED_SITE_FOLDER) return [name]; // closes every site in it, then and now
    if (name.includes("/")) {
      skipped.push(`DeprecatedUrls.json: "${name}" has a slash, so the old check-auth never closed it`);
      return [];
    }
    if (/\.[a-z0-9]+$/i.test(name)) {
      skipped.push(
        `DeprecatedUrls.json: "${name}" is migrated as a folder. If it is a file, delete it from the bucket: the policy can't close it`
      );
    }
    return sitesOf("DeprecatedUrls.json", [name]);
  });

  const previous = new Map();
  for (const [email, sites] of compiledBase.users) previous.set(email, [...sites]);
  const merged = new Map(previous);
  let added = 0;
  for (const [email, sites] of grants) {
    const list = [...(previous.get(email) ?? [])];
    for (const site of [...sites].sort()) {
      if (list.includes(site)) continue;
      list.push(site);
      added++;
    }
    merged.set(email, list);
  }
  // Someone who lost a group since an earlier run is in here too
  const kept = [...previous].flatMap(([email, sites]) => {
    const others = sites.filter((site) => !grants.get(email)?.has(site));
    return others.length ? [{ email, sites: others }] : [];
  });

  const union = (setting, names) => [...new Set([...(base[setting] ?? []), ...names])];
  const policy = {
    ...base,
    nestedSiteFolders: union("nestedSiteFolders", [NESTED_SITE_FOLDER]),
    openSites: union("openSites", sitesOf("exceptionURLs", legacy.exceptionURLs)),
    deprecatedSites: union("deprecatedSites", deprecatedSites),
    // From now on the policy decides, not the membership of Cognito groups
    groupNamesAreSites: false,
    users: Object.fromEntries([...merged].sort(([a], [b]) => (a < b ? -1 : 1))),
  };
  return { policy, skipped, added, kept };
}

/**
 * Decides every user and site with the old and the new rules, and returns the differences. Emails in exceptions that
 * aren't a member of any group are taken to be trusted, as Cognito wasn't asked about them.
 */
export function compareAccess({ authorization, policy, legacy, groups, users, reservedPaths = [] }) {
  const compiled = authorization.compilePolicy(policy, { reservedPaths });

  const uris = new Map([
    ["(files in the root folder)", "/index.html"],
    ["(any other site)", "/some-other-site/index.html"],
  ]);
  // The names in the old rules are in the form that they have in an address, those in the policy are not
  const inPolicy = [
    ...compiled.users.values(),
    ...compiled.groups.values(),
    compiled.openSites,
    compiled.deprecatedSites,
  ]
    .flatMap((sites) => [...sites])
    .filter((site) => !site.includes("*"))
    .map(encodeURI);
  const inOldRules = [...groups.keys(), ...legacy.exceptions.keys(), ...legacy.exceptionURLs, ...legacy.deprecatedUrls];
  for (const name of [...inPolicy, ...inOldRules]) {
    const { site } = toSite(authorization, name);
    if (site && name !== GLOBAL_ACCESS_GROUP) uris.set(site, `/${name}/index.html`);
  }

  const known = new Set(users.map((user) => user.claims.email));
  const unchecked = [...new Set([...legacy.exceptions.values()].flat())].filter((email) => !known.has(email));
  const everyone = [
    ...users,
    ...unchecked.map((email) => ({ claims: { email, email_verified: true }, groups: new Set() })),
  ];

  const lost = [];
  const gained = [];
  for (const { claims, groups: userGroups } of everyone) {
    const who = claims.email ?? claims["cognito:username"];
    const lostSites = [];
    const gainedSites = [];
    const reasons = new Set();
    for (const [site, uri] of uris) {
      const before = legacyAllows(legacy, uri, { email: claims.email, groups: userGroups });
      const decision = authorization.authorize(compiled, uri, claims);
      if (before && !decision.allowed) {
        lostSites.push(site);
        reasons.add(
          decision.reason !== "not-granted"
            ? `${decision.reason} in the existing policy`
            : !claims.email
            ? "no email address in Cognito"
            : !authorization.trustedEmail(compiled, claims)
            ? "Cognito hasn't verified the email address"
            : decision.reason
        );
      } else if (!before && decision.allowed) {
        gainedSites.push(site);
      }
    }
    if (lostSites.length) lost.push({ who, sites: lostSites, reason: [...reasons].join(", ") });
    if (gainedSites.length) gained.push({ who, sites: gainedSites });
  }
  return { lost, gained, unchecked, checkedUsers: everyone.length, checkedSites: uris.size };
}

// ---------------------------------------------------------------------------------------------------------------------

function printList(log, title, items, max = 50) {
  if (!items.length) return;
  log(`\n${title}`);
  for (const item of items.slice(0, max)) log(`  - ${item}`);
  if (items.length > max) log(`  ... and ${items.length - max} more`);
}

/** Runs the migration with the given AWS SDK clients. Returns the exit code. */
export async function migrate({ options, cognito, s3, pacer, log = console.log }) {
  const { userPoolId, checkAuth, bucket, key, out, upload, allowLostAccess } = options;
  const authorization = await loadAuthorization();

  // First everything that can fail without using any of the Cognito quota
  const legacy = await readLegacyRules(checkAuth);
  log(
    `${checkAuth}: exceptions for ${legacy.exceptions.size} site(s), ${legacy.exceptionURLs.length} open site(s), ` +
      `${legacy.deprecatedUrls.length} deprecated site(s)`
  );
  if (out && existsSync(out)) throw new Error(`${out} already exists. Delete it, or choose another name`);
  const existing = bucket ? await readExistingPolicy({ s3, bucket, key }) : undefined;
  const reservedPaths = [`/${key}`];
  if (existing) authorization.compilePolicy(existing.policy, { reservedPaths });
  if (bucket) log(`s3://${bucket}/${key}: ${existing ? "exists, adding to it" : "no policy yet"}`);

  log(`Reading the groups of ${userPoolId}, at most ${+(1000 / pacer.intervalMs).toFixed(2)} requests per second:`);
  const { groups, skippedGroups, users, disabled } = await readCognitoGroups({
    cognito,
    userPoolId,
    authorization,
    pacer,
    log,
  });
  log(`  ${pacer.requests} request(s), ${pacer.throttled} throttled`);

  const { policy, skipped, added, kept } = buildPolicy({
    authorization,
    legacy,
    groups,
    users,
    existing: existing?.policy,
    reservedPaths,
  });
  const result = compareAccess({ authorization, policy, legacy, groups, users, reservedPaths });

  const list = ({ who, sites, reason }) => `${who}: ${sites.join(", ")}${reason ? ` (${reason})` : ""}`;
  printList(log, "Not migrated, or only in part:", [
    ...skippedGroups.map((g) => `group "${g.name}" ${g.problem}`),
    ...skipped,
  ]);
  if (disabled) log(`\nLeft out ${disabled} group membership(s) of disabled users.`);
  printList(
    log,
    "Only in the existing policy, and kept. Remove what is out of date, such as people who have left a group:",
    kept.map(({ email, sites }) => `${email}: ${sites.join(", ")}`)
  );
  const cognitoNames = new Set([...groups.keys(), ...skippedGroups.map((g) => g.name)]);
  printList(
    log,
    `These Cognito groups still give access, because the existing policy lists them in "groups":`,
    Object.keys(policy.groups ?? {}).filter((name) => cognitoNames.has(name))
  );
  if (result.unchecked.length) {
    log(
      `\n${result.unchecked.length} email(s) in exceptions are in none of these groups, so Cognito wasn't asked about ` +
        `them. They work for federated users, and for others once Cognito has verified the address.`
    );
  }
  printList(log, "GAIN access compared to today:", result.gained.map(list));
  printList(log, "LOSE access compared to today:", result.lost.map(list));

  const body = formatPolicy(policy);
  log(
    `\nCompared ${result.checkedUsers} user(s) on ${result.checkedSites} site(s): ` +
      `${result.lost.length} lose access, ${result.gained.length} gain access.`
  );
  log(
    `The policy: ${Object.keys(policy.users).length} user(s), ${added} new grant(s), ` +
      `${(Buffer.byteLength(body) / 1024).toFixed(1)} KB.`
  );

  if (out) {
    await writeFile(out, body, { flag: "wx" });
    log(`Wrote ${out}`);
  }
  if (!upload) {
    if (!out) log("Nothing was written. Use --out to write the policy to a file, or --upload to write it to S3.");
    return 0;
  }
  if (result.lost.length && !allowLostAccess) {
    log("NOT uploaded, because someone would lose access. Fix that, or accept it with --allow-lost-access.");
    return 1;
  }
  if (existing && isDeepStrictEqual(JSON.parse(body), existing.policy)) {
    log("The policy in S3 is already up to date.");
    return 0;
  }
  if (existing) {
    const backup = `authorization-policy.backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    await writeFile(backup, existing.body, { flag: "wx" });
    log(`Saved the previous policy as ${resolve(backup)}`);
  }
  await uploadPolicy({ s3, bucket, key, body, existing });
  log(`Uploaded s3://${bucket}/${key}`);
  return 0;
}

export function parseOptions(args) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        "user-pool-id": { type: "string" },
        "check-auth": { type: "string", default: join(REPO_ROOT, "src/lambda-edge/check-auth/index.ts") },
        bucket: { type: "string" },
        key: { type: "string", default: DEFAULT_POLICY_KEY },
        "bucket-region": { type: "string" },
        out: { type: "string" },
        upload: { type: "boolean", default: false },
        "allow-lost-access": { type: "boolean", default: false },
        "max-rps": { type: "string", default: String(DEFAULT_RPS) },
        help: { type: "boolean", default: false },
      },
    }));
  } catch (err) {
    throw new UsageError(err.message);
  }
  if (values.help) return { help: true };
  const region = /^([a-z]{2}(?:-[a-z]+)+-\d)_[A-Za-z0-9]+$/.exec(values["user-pool-id"] ?? "")?.[1];
  if (!region) throw new UsageError("--user-pool-id must be the ID of a User Pool, such as us-east-1_AbCdEfGhI");
  if (values.upload && !values.bucket) throw new UsageError("--upload needs --bucket");
  const maxRps = Number(values["max-rps"]);
  if (!(maxRps >= 0.1 && maxRps <= MAX_RPS)) {
    throw new UsageError(`--max-rps must be between 0.1 and ${MAX_RPS}: Cognito's quota for ListGroups per User Pool`);
  }
  return {
    userPoolId: values["user-pool-id"],
    region,
    checkAuth: values["check-auth"],
    bucket: values.bucket,
    key: values.key,
    bucketRegion: values["bucket-region"] ?? region,
    out: values.out,
    upload: values.upload,
    allowLostAccess: values["allow-lost-access"],
    maxRps,
  };
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  prepareAwsEnvironment();
  const { default: AWS } = await import("aws-sdk").catch((err) => {
    throw new Error(`Run "npm ci" in the root of the repository first. (${err.message})`);
  });
  return migrate({
    options,
    // No retries by the SDK: the pacer does them, so that every request counts towards the pace
    cognito: new AWS.CognitoIdentityServiceProvider({ region: options.region, maxRetries: 0 }),
    s3: new AWS.S3({ region: options.bucketRegion, signatureVersion: "v4" }),
    pacer: new Pacer({ maxRps: options.maxRps }),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().then(
    (exitCode) => {
      process.exitCode = exitCode;
    },
    (err) => {
      if (err instanceof UsageError) {
        console.error(`${err.message}\n\n${USAGE}`);
        process.exitCode = 2;
      } else {
        console.error(`Failed: ${err.code && err.code !== err.message ? `${err.code}: ` : ""}${err.message}`);
        process.exitCode = 1;
      }
    }
  );
}
