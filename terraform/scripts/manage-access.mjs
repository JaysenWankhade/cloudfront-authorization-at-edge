// SPDX-License-Identifier: MIT-0

// Gives or denies one or more people access to a site, or to every site, by changing the authorization policy in S3 (see
// "Authorization policy" in terraform/README.md).
//
// This is the source. "npm run build:manage-access" bundles it, with the AWS SDK and the policy code of check-auth, into
// dist/manage-access.cjs: one file that runs anywhere with Node.js 18 or later, without this repository or npm install.
//
// Exit code 0: done, or nothing to do. 1: failed or canceled, nothing was changed. 2: wrong usage.

import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import * as authorization from "../../src/lambda-edge/shared/authorization.ts";
import {
  DEFAULT_POLICY_KEY,
  formatPolicy,
  prepareAwsEnvironment,
  readExistingPolicy,
  uploadPolicy,
} from "./policy-document.mjs";

const USAGE = `Gives or denies one or more people access to a site, or to every site.

Usage:
  node manage-access.cjs give --bucket <name> --site <site> <email> [<email> ...]
  node manage-access.cjs give --bucket <name> --global <email> [<email> ...]
  node manage-access.cjs deny --bucket <name> --site <site> <email> [<email> ...]
  node manage-access.cjs deny --bucket <name> --global <email> [<email> ...]

  give --site     Give access to this site. Also unblocks people who were blocked with deny --global
  give --global   Give access to every site, including sites that are added later
  deny --site     Take away the access to this site that was given to the person
  deny --global   Block the person: no access to any site, and all access that was given to them is removed

  --bucket <name>          The S3 bucket with the authorization policy
  --site <site>            The site, such as banking or Microsites/foo. Upper and lower case matter.
                           Repeat it for more than one site. "Microsites/*" is every site in that folder
  --yes                    Don't ask for confirmation
  --profile <name>         The AWS profile to use (default: your current AWS credentials)
  --key <key>              The key of the policy (default: ${DEFAULT_POLICY_KEY})
  --bucket-region <region> The region of the bucket. Only needed if it isn't found automatically
  --help                   Show this text

Examples:
  node manage-access.cjs give --bucket my-bucket --site banking kate@example.com liam@example.com
  node manage-access.cjs give --bucket my-bucket --global kate@example.com
  node manage-access.cjs deny --bucket my-bucket --site banking kate@example.com

You need to be signed in to AWS, with permission to read and write the policy (s3:GetObject and s3:PutObject).`;

class UsageError extends Error {}

function parseOptions(args) {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        bucket: { type: "string" },
        site: { type: "string", multiple: true, default: [] },
        global: { type: "boolean", default: false },
        yes: { type: "boolean", default: false },
        profile: { type: "string" },
        key: { type: "string", default: DEFAULT_POLICY_KEY },
        "bucket-region": { type: "string" },
        help: { type: "boolean", default: false },
      },
    }));
  } catch (err) {
    throw new UsageError(err.message);
  }
  if (values.help || !args.length) return { help: true };
  const [action, ...people] = positionals;
  if (action !== "give" && action !== "deny") throw new UsageError("Start with give or deny");
  if (!values.bucket) throw new UsageError("--bucket is missing");
  if (values.global === values.site.length > 0) throw new UsageError("Use either --site <site> or --global");
  if (values.site.includes("*")) throw new UsageError("For every site, use --global");

  // Also take lists that were pasted from elsewhere, such as "a@example.com, b@example.com"
  const emails = people.flatMap((text) => text.split(/[\s,;]+/)).filter(Boolean);
  if (!emails.length) throw new UsageError("Add the email address of at least one person");
  const wrong = emails.filter((email) => !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email));
  if (wrong.length) throw new UsageError(`Not an email address: ${wrong.join(", ")}`);

  return {
    action,
    bucket: values.bucket,
    key: values.key,
    bucketRegion: values["bucket-region"],
    profile: values.profile,
    yes: values.yes,
    sites: values.global ? ["*"] : [...new Set(values.site)],
    emails: [...new Set(emails.map((email) => email.toLowerCase()))],
  };
}

/** Whether a site in the policy, which may be "*" or "Folder/*", includes this site */
const includesSite = (pattern, site) =>
  pattern === "*" || pattern === site || (pattern.endsWith("/*") && site.startsWith(pattern.slice(0, -1)));

/** The sites that someone has after the change */
function changeSites({ action, email, current, sites }) {
  if (action === "give") {
    const missing = sites.filter((site) => !current.some((pattern) => includesSite(pattern, site)));
    return [...current, ...missing];
  }
  const left = current.filter((pattern) => !sites.some((site) => includesSite(site, pattern)));
  for (const site of sites) {
    // The policy has no "every site except this one"
    const wider = left.find((pattern) => includesSite(pattern, site));
    if (wider) {
      throw new Error(
        `${email} has access to ${describe([wider])}, so ${site} can't be denied on its own. ` +
          `First deny them ${wider === "*" ? "--global" : `--site "${wider}"`}, then give them the sites they need`
      );
    }
  }
  return left;
}

const describe = (sites, blocked = false) =>
  blocked ? "BLOCKED" : sites.includes("*") ? "EVERY site" : sites.join(", ") || "none";

/** Returns the changed policy, and for each person what they had and have in it. Everything else stays as it is. */
function changeAccess({ action, policy, emails, sites }) {
  const normalize = (email) => email.trim().toLowerCase();
  const users = { ...policy.users };
  let denyUsers = [...(policy.denyUsers ?? [])];
  const changed = [];
  const unchanged = [];
  for (const email of emails) {
    // An email address may be in the policy in more than one spelling (upper and lower case): all of them count
    const spellings = Object.keys(users).filter((name) => normalize(name) === email);
    const current = [...new Set(spellings.flatMap((name) => users[name]))];
    const wasBlocked = denyUsers.some((name) => normalize(name) === email);
    const before = describe(current, wasBlocked);
    if (action === "deny" && wasBlocked) {
      unchanged.push({ email, before });
      continue;
    }
    const block = action === "deny" && sites.includes("*");
    const next = block ? [] : changeSites({ action, email, current, sites });
    if (wasBlocked === block && next.length === current.length) {
      unchanged.push({ email, before });
      continue;
    }
    changed.push({ email, before, after: describe(next, block) });
    for (const name of spellings.slice(next.length ? 1 : 0)) delete users[name];
    if (next.length) users[spellings[0] ?? email] = next;
    if (wasBlocked && !block) denyUsers = denyUsers.filter((name) => normalize(name) !== email);
    if (block) denyUsers.push(email);
  }
  const result = { ...policy, users };
  if (policy.denyUsers || denyUsers.length) result.denyUsers = denyUsers;
  return { policy: result, changed, unchanged };
}

/** Asks the code of check-auth whether the new policy does what was asked: another rule in it may go first */
function findConflicts({ action, compiled, emails, sites }) {
  const problems = new Set();
  for (const email of emails) {
    for (const site of sites) {
      // "*" stands for any site: take one that has no rules of its own
      const path = site.split("/").map((name) => (name === "*" ? "-any-" : encodeURIComponent(name)));
      const { allowed, reason } = authorization.authorize(compiled, `/${path.join("/")}/index.html`, {
        email,
        email_verified: true,
      });
      if (allowed === (action === "give")) continue;
      problems.add(
        reason === "deprecated"
          ? `${site} is in deprecatedSites, so it is closed for everyone`
          : reason === "open-site"
          ? `${site} is in openSites, so it is open to everyone who signs in`
          : `${email} would ${allowed ? "still" : "not"} have access to ${describe([site])} (${reason})`
      );
    }
  }
  return [...problems];
}

function findWarnings({ action, compiled, sites }) {
  const warnings = [];
  const known = new Set(
    [...compiled.users.values(), ...compiled.groups.values(), compiled.openSites].flatMap((names) => [...names])
  );
  for (const site of sites) {
    if (site === "*") {
      if (action === "give") warnings.push("Global access opens every site, including sites that are added later.");
      continue;
    }
    // A new site, or a typing mistake
    if (!site.includes("*") && !known.has(site)) {
      const similar = [...known].find((name) => name.toLowerCase() === site.toLowerCase());
      warnings.push(
        similar
          ? `"${site}" isn't in the policy yet, but "${similar}" is. Upper and lower case matter.`
          : `"${site}" isn't in the policy yet. Check that it is exactly the name of the folder.`
      );
    }
    // Who is in which group isn't in the policy, so this can't check it
    if (action === "deny") {
      const groups = [...compiled.groups].filter(([, granted]) =>
        [...granted].some((name) => includesSite(name, site) || includesSite(site, name))
      );
      const names = new Set(groups.map(([name]) => name));
      if (compiled.groupNamesAreSites) names.add(site);
      if (names.size) {
        warnings.push(
          `Members of these groups, if they exist, keep access to ${site}: ${[...names].join(", ")}. ` +
            `Remove the person from the group too, or block them with deny --global.`
        );
      }
    }
  }
  return warnings;
}

async function confirm(question) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  // Without an answer (Ctrl+C, or no terminal) nothing may change
  const closed = new Promise((done) => prompt.once("close", () => done("")));
  const answer = await Promise.race([prompt.question(question).catch(() => ""), closed]);
  prompt.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function connect({ profile, bucketRegion }) {
  if (profile) {
    process.env.AWS_PROFILE = profile;
    // These would go first, while someone who names a profile wants that one (as in the AWS CLI)
    for (const prefix of ["AWS", "AMAZON"]) {
      for (const name of ["ACCESS_KEY_ID", "SECRET_ACCESS_KEY", "SESSION_TOKEN"]) delete process.env[`${prefix}_${name}`];
    }
  }
  prepareAwsEnvironment();
  // Only the parts of the SDK that are needed. The last two are for signing in with SSO: the SDK uses them if they're
  // there, and otherwise finds no credentials.
  const { default: S3 } = await import(/* webpackMode: "eager" */ "aws-sdk/clients/s3.js");
  await import(/* webpackMode: "eager" */ "aws-sdk/clients/sso.js");
  await import(/* webpackMode: "eager" */ "aws-sdk/clients/ssooidc.js");
  // If the bucket is in another region, S3 says which one, and the SDK follows
  const s3 = new S3({ region: bucketRegion ?? "us-east-1", signatureVersion: "v4" });
  await new Promise((done, fail) => {
    s3.config.getCredentials((err) => {
      if (!err) return done();
      const where = profile ? ` in profile "${profile}"` : "";
      fail(
        new Error(
          `No valid AWS credentials found${where}. Sign in to AWS first, for example with "aws sso login" or ` +
            `"aws configure", or choose another profile with --profile <name>`
        )
      );
    });
  });
  return s3;
}

async function manageAccess({ action, bucket, key, emails, sites, yes, ...connection }) {
  const s3 = await connect(connection);
  const location = `s3://${bucket}/${key}`;
  const existing = await readExistingPolicy({ s3, bucket, key });
  if (!existing) {
    throw new Error(`There is no authorization policy at ${location}. Check --bucket and --key`);
  }
  const reservedPaths = [`/${key}`];
  const before = authorization.compilePolicy(existing.policy, { reservedPaths });
  for (const site of sites) {
    if (before.nestedSiteFolders.has(site)) {
      throw new Error(`${site} is a folder of sites. Use "${site}/<name>" for one of them, or "${site}/*" for all`);
    }
  }
  try {
    authorization.compilePolicy({
      formatVersion: authorization.POLICY_FORMAT_VERSION,
      nestedSiteFolders: [...before.nestedSiteFolders],
      openSites: sites.filter((site) => site !== "*"),
    });
  } catch (err) {
    throw new Error(`Not a site: ${err.problems.map((problem) => problem.replace(/^openSites: /, "")).join("; ")}`);
  }

  const { policy, changed, unchanged } = changeAccess({ action, policy: existing.policy, emails, sites });
  const body = formatPolicy(policy);
  const after = authorization.parsePolicy(body, { reservedPaths });
  const conflicts = findConflicts({ action, compiled: after, emails, sites });
  if (conflicts.length) {
    throw new Error(`Nothing was changed, because another rule in the policy goes first:\n  - ${conflicts.join("\n  - ")}`);
  }

  console.log(`Policy: ${location}`);
  if (unchanged.length) {
    console.log("\nNo change needed:");
    for (const person of unchanged) console.log(`  ${person.email}: ${person.before}`);
  }
  if (changed.length) {
    console.log("\nChanges:");
    for (const person of changed) console.log(`  ${person.email}: ${person.before} -> ${person.after}`);
  }
  const warnings = findWarnings({ action, compiled: before, sites });
  if (warnings.length) console.log("");
  for (const warning of warnings) console.log(`WARNING: ${warning}`);
  if (!changed.length) {
    console.log("\nNothing to save.");
    return 0;
  }

  if (!yes && !(await confirm("\nSave this to S3? (y/N) "))) {
    console.log("\nCanceled. Nothing was changed.");
    return 1;
  }
  await uploadPolicy({ s3, bucket, key, body, existing });
  console.log("\nSaved. It usually takes effect in about a minute. Nobody has to sign in again.");
  return 0;
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  return manageAccess(options);
}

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
