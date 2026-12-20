#!/usr/bin/env node
// SPDX-License-Identifier: MIT-0

// Checks authorization policy documents before you upload them, with the same code that check-auth runs
// (src/lambda-edge/shared/authorization.ts). Run it in CI, before copying the policy to S3:
//
//   node terraform/scripts/validate-authorization-policy.mjs policy.json [more.json ...]
//
// Exit code 0: all documents are valid. 1: at least one is not. 2: wrong usage or Node.js version.
// Needs Node.js 22.18+ or 23.6+, which load TypeScript files as they are. On Node.js 22.6 to 22.17, run it as
// node --experimental-strip-types terraform/scripts/validate-authorization-policy.mjs ...

import { readFile } from "node:fs/promises";

const files = process.argv.slice(2);
if (!files.length) {
  console.error("Usage: node validate-authorization-policy.mjs <policy.json> [more.json ...]");
  process.exit(2);
}

let authorization;
try {
  authorization = await import(
    new URL("../../src/lambda-edge/shared/authorization.ts", import.meta.url)
  );
} catch (err) {
  if (err?.code === "ERR_UNKNOWN_FILE_EXTENSION") {
    console.error(
      `Node.js ${process.version} can't load TypeScript files. Use Node.js 22.18+ or 23.6+, ` +
        "or run: node --experimental-strip-types validate-authorization-policy.mjs ..."
    );
    process.exit(2);
  }
  throw err;
}

let invalid = 0;
for (const file of files) {
  try {
    const policy = authorization.parsePolicy(await readFile(file, "utf8"));
    const grantedSites = new Set(
      [...policy.users.values(), ...policy.groups.values()].flatMap((sites) => [...sites])
    );
    console.log(
      `${file}: valid. ${policy.users.size} user(s) and ${policy.groups.size} group(s) granted ` +
        `${grantedSites.size} site pattern(s); ${policy.openSites.size} open, ` +
        `${policy.deprecatedSites.size} deprecated, ${policy.denyUsers.size} denied user(s).`
    );
  } catch (err) {
    invalid++;
    if (err instanceof authorization.PolicyValidationError) {
      console.error(`${file}: NOT valid:\n${err.problems.map((p) => `  - ${p}`).join("\n")}`);
    } else {
      console.error(`${file}: ${err.message}`);
    }
  }
}
process.exit(invalid ? 1 : 0);
