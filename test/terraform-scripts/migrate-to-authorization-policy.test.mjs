// SPDX-License-Identifier: MIT-0

// Runs the migration with the real AWS SDK against a fake Cognito and S3 on localhost: no AWS account involved.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

process.env.AWS_SDK_JS_SUPPRESS_MAINTENANCE_MODE_MESSAGE = "1";
const { default: AWS } = await import("aws-sdk");
const {
  compareAccess,
  legacyAllows,
  loadAuthorization,
  migrate,
  Pacer,
  parseLegacySource,
  parseOptions,
  toSite,
} = await import("../../terraform/scripts/migrate-to-authorization-policy.mjs");
const { formatPolicy } = await import("../../terraform/scripts/policy-document.mjs");

const authorization = await loadAuthorization();

const POOL = "us-east-1_Test";
const BUCKET = "rules";
const KEY = "auth-at-edge/authorization-policy.json";

// As in the old check-auth
const LEGACY_SOURCE = `
import deprecatedURLs from "./DeprecatedUrls.json";
import * as _ from "lodash";
export const handler = async (event: any) => checkAuthorization("x", event);

const exceptions: any = {
  banking: [
    "liam@example.com",
    "kate@example.com",
    // "commented.out@example.com",
    "mary.major@example.com",
  ],
  "Microsites/foo": ["Mary.Major@example.com"],


};

const exceptionURLs: any = [
  "Demo_Site",

];

function checkAuthorization(clientName: string, decodedIdToken: any) {
  return _.has(exceptions, clientName) || exceptionURLs?.includes(clientName);
}
`;

const native = (name, attributes = {}, rest = {}) => ({
  Username: name,
  Enabled: true,
  UserStatus: "CONFIRMED",
  Attributes: Object.entries({
    sub: `sub-${name}`,
    email: `${name}@example.com`,
    email_verified: "true",
    ...attributes,
  })
    .filter(([, Value]) => Value !== undefined)
    .map(([Name, Value]) => ({ Name, Value })),
  ...rest,
});
const azure = (name, attributes = {}) =>
  native(`AzureAD_${name}`, {
    email: `${name}@example.com`,
    email_verified: "false",
    identities: JSON.stringify([{ providerName: "AzureAD", providerType: "SAML", userId: name }]),
    ...attributes,
  });

// The fake AWS. Each test changes what it needs.
let aws;
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const target = req.headers["x-amz-target"];
    const answer = (status, content, headers = {}) => {
      res.writeHead(status, headers);
      res.end(content);
    };
    if (target) {
      const operation = target.split(".")[1];
      const input = JSON.parse(body);
      aws.requests.push({ operation, input });
      if (aws.throttle > 0) {
        aws.throttle--;
        return answer(400, JSON.stringify({ __type: "TooManyRequestsException", message: "Rate exceeded" }));
      }
      const page = (items) => {
        const start = Number(input.NextToken ?? 0);
        const end = start + input.Limit;
        return { items: items.slice(start, end), NextToken: end < items.length ? String(end) : undefined };
      };
      if (operation === "ListGroups") {
        const { items, NextToken } = page(Object.keys(aws.groups));
        return answer(200, JSON.stringify({ Groups: items.map((GroupName) => ({ GroupName })), NextToken }));
      }
      const { items, NextToken } = page(aws.groups[input.GroupName]);
      return answer(200, JSON.stringify({ Users: items, NextToken }));
    }
    aws.requests.push({ operation: `S3 ${req.method}`, path: req.url, headers: req.headers, body });
    const error = (status, code) =>
      answer(status, `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`);
    if (req.method === "GET") {
      if (aws.denyRead) return error(403, "AccessDenied");
      if (!aws.object) return error(404, "NoSuchKey");
      return answer(200, aws.object.body, { etag: aws.object.etag, ...aws.object.headers });
    }
    if (aws.changeBeforePut) aws.object = aws.changeBeforePut;
    const { "if-match": ifMatch, "if-none-match": ifNoneMatch } = req.headers;
    if (ifMatch ? aws.object?.etag !== ifMatch : ifNoneMatch !== "*" || aws.object) {
      return error(412, "PreconditionFailed");
    }
    aws.object = { body, etag: `"${aws.requests.length}"` };
    answer(200, "", { etag: aws.object.etag });
  });
});

let dir;
const dirs = [];
let clients;
let logged;
const originalDir = process.cwd();

before(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const config = {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    region: "us-east-1",
    credentials: new AWS.Credentials("test", "test"),
  };
  clients = {
    cognito: new AWS.CognitoIdentityServiceProvider({ ...config, maxRetries: 0 }),
    s3: new AWS.S3({ ...config, signatureVersion: "v4", s3ForcePathStyle: true }),
  };
});
after(async () => {
  process.chdir(originalDir);
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  for (const path of dirs) await rm(path, { recursive: true, force: true });
});
beforeEach(async () => {
  aws = {
    requests: [],
    throttle: 0,
    groups: {
      Global_Access: [azure("boss")],
      banking: [azure("alice"), native("bob")],
      "Microsites/foo": [azure("alice")],
      hr: [azure("carol")],
      [`${POOL}_AzureAD`]: [azure("alice"), azure("boss"), azure("carol")],
    },
  };
  logged = [];
  dir = await mkdtemp(join(tmpdir(), "migrate-policy-"));
  dirs.push(dir);
  process.chdir(dir); // backups are written to the current directory
  await writeFile(join(dir, "index.ts"), LEGACY_SOURCE);
  await writeFile(join(dir, "DeprecatedUrls.json"), JSON.stringify(["old-site"]));
});

const run = (args = [], pacer = new Pacer({ sleep: async () => {}, log: () => {} })) =>
  migrate({
    options: parseOptions(["--user-pool-id", POOL, "--check-auth", join(dir, "index.ts"), ...args]),
    ...clients,
    pacer,
    log: (line) => logged.push(line),
  });
const output = () => logged.join("\n");
const uploaded = () => JSON.parse(aws.object.body);
const count = (operation) => aws.requests.filter((r) => r.operation === operation).length;

const EXPECTED = {
  formatVersion: 1,
  nestedSiteFolders: ["Microsites"],
  openSites: ["Demo_Site"],
  deprecatedSites: ["old-site"],
  groupNamesAreSites: false,
  users: {
    "alice@example.com": ["Microsites/foo", "banking"],
    "bob@example.com": ["banking"],
    "boss@example.com": ["*"],
    "carol@example.com": ["hr"],
    "kate@example.com": ["banking"],
    "liam@example.com": ["banking"],
    "mary.major@example.com": ["Microsites/foo", "banking"],
  },
};

describe("migrate", () => {
  test("turns groups, exceptions, exceptionURLs and deprecated URLs into a policy", async () => {
    assert.equal(await run(["--bucket", BUCKET, "--upload"]), 0);
    assert.deepEqual(uploaded(), EXPECTED);
    assert.match(output(), /0 lose access/);
    const put = aws.requests.find((r) => r.operation === "S3 PUT");
    assert.equal(put.path, `/${BUCKET}/${KEY}`);
    assert.equal(put.headers["if-none-match"], "*");
    assert.match(put.headers.authorization, /SignedHeaders=[^,]*if-none-match/);
  });

  test("writes nothing without --out and --upload", async () => {
    assert.equal(await run(["--bucket", BUCKET]), 0);
    assert.equal(count("S3 PUT"), 0);
    assert.deepEqual((await readdir(dir)).sort(), ["DeprecatedUrls.json", "index.ts"]);
  });

  test("--out writes a file that check-auth accepts, and never overwrites one", async () => {
    assert.equal(await run(["--out", "policy.json"]), 0);
    const text = await readFile(join(dir, "policy.json"), "utf8");
    authorization.parsePolicy(text);
    assert.deepEqual(JSON.parse(text), EXPECTED);
    assert.match(text, /^    "bob@example\.com": \["banking"\],$/m);
    assert.equal(count("S3 GET"), 0);
    await assert.rejects(run(["--out", "policy.json"]), /already exists/);
  });

  test("reads all pages of groups and members, and no group that gives no access", async () => {
    const many = Array.from({ length: 150 }, (_, i) => azure(`user${i}`));
    aws.groups = {
      ...Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`site${i}`, []])),
      big: many,
      [`${POOL}_AzureAD`]: many,
      "a/b/c": many,
      "*": many,
      "Microsites/*": many,
      Microsites: many,
    };
    await run(["--bucket", BUCKET, "--upload"]);
    assert.equal(count("ListGroups"), 2);
    assert.equal(count("ListUsersInGroup"), 70 + 3);
    assert.deepEqual(uploaded().users["user149@example.com"], ["big"]);
    assert.ok(
      !Object.values(uploaded().users)
        .flat()
        .some((site) => site.includes("*"))
    );
    assert.match(output(), /group "Microsites\/\*" contains "\*"/);
  });

  test("keeps everything in an existing policy, and leaves a backup", async () => {
    const existing = {
      formatVersion: 1,
      _note: "ours",
      openSites: ["news"],
      groups: { hr: ["payroll"], "aad-group": ["news"] },
      users: { "Bob@Example.com": ["archive"], "gone@example.com": ["banking"] },
      denyUsers: ["blocked@example.com"],
      errorPages: { forbidden: "/error-pages/403.html" },
    };
    const body = JSON.stringify(existing);
    aws.object = {
      body,
      etag: '"v1"',
      headers: {
        "x-amz-server-side-encryption": "aws:kms",
        "x-amz-server-side-encryption-aws-kms-key-id": "arn:aws:kms:us-east-1:111122223333:key/k",
      },
    };
    assert.equal(await run(["--bucket", BUCKET, "--upload"]), 0);
    assert.deepEqual(uploaded(), {
      ...existing,
      ...EXPECTED,
      openSites: ["news", "Demo_Site"],
      users: {
        ...EXPECTED.users,
        "bob@example.com": ["archive", "banking"],
        "gone@example.com": ["banking"],
      },
    });
    assert.match(output(), /kept[^]*bob@example\.com: archive[^]*gone@example\.com: banking/);
    assert.match(output(), /still give access[^]*- hr/);
    const put = aws.requests.find((r) => r.operation === "S3 PUT");
    assert.equal(put.headers["if-match"], '"v1"');
    assert.equal(put.headers["x-amz-server-side-encryption"], "aws:kms");
    assert.match(put.headers["x-amz-server-side-encryption-aws-kms-key-id"], /key\/k$/);
    const [backup] = (await readdir(dir)).filter((name) => name.includes(".backup-"));
    assert.equal(await readFile(join(dir, backup), "utf8"), body);
  });

  test("a second run has nothing to upload", async () => {
    await run(["--bucket", BUCKET, "--upload"]);
    assert.equal(await run(["--bucket", BUCKET, "--upload"]), 0);
    assert.equal(count("S3 PUT"), 1);
    assert.match(output(), /already up to date/);
  });

  test("does not overwrite a policy that changed in the meantime", async () => {
    aws.object = { body: `{"formatVersion":1}`, etag: '"v1"' };
    aws.changeBeforePut = { body: `{"formatVersion":1,"users":{}}`, etag: '"v2"' };
    await assert.rejects(run(["--bucket", BUCKET, "--upload"]), /changed .* in the meantime/);
    assert.equal(aws.object.etag, '"v2"');

    aws.object = undefined;
    await assert.rejects(run(["--bucket", BUCKET, "--upload"]), /changed .* in the meantime/);
  });

  test("stops before it uses Cognito when the existing policy can't be read or isn't valid", async () => {
    aws.denyRead = true;
    await assert.rejects(run(["--bucket", BUCKET]), /AccessDenied.*s3:ListBucket/);
    aws.denyRead = false;
    aws.object = { body: `{"formatVersion":1,"opnSites":[]}`, etag: '"v1"' };
    await assert.rejects(run(["--bucket", BUCKET]), /unknown setting "opnSites"/);
    aws.object = { body: `{`, etag: '"v1"' };
    await assert.rejects(run(["--bucket", BUCKET]), /not valid JSON/);
    assert.equal(count("ListGroups"), 0);
  });

  test("doesn't upload when someone would lose access, unless told to", async () => {
    aws.groups.hr.push(native("dave", { email_verified: "false" }), native("erin", { email: undefined }));
    assert.equal(await run(["--bucket", BUCKET, "--upload"]), 1);
    assert.equal(aws.object, undefined);
    assert.match(output(), /dave@example\.com: hr \(Cognito hasn't verified the email address\)/);
    assert.match(output(), /erin: hr \(no email address in Cognito\)/);

    assert.equal(await run(["--bucket", BUCKET, "--upload", "--allow-lost-access"]), 0);
    assert.deepEqual(uploaded(), EXPECTED);
  });

  test("leaves out disabled users", async () => {
    aws.groups.hr.push(native("left", {}, { Enabled: false }));
    await run(["--bucket", BUCKET, "--upload"]);
    assert.deepEqual(uploaded(), EXPECTED);
    assert.match(output(), /Left out 1 group membership/);
  });

  test("reports who gains access, here a second account with the same email", async () => {
    aws.groups.hr.push(native("alice-native", { email: "alice@example.com" }));
    await run(["--bucket", BUCKET]);
    assert.match(output(), /GAIN access[^]*alice@example\.com: hr/);
  });

  test("needs DeprecatedUrls.json when check-auth imports it", async () => {
    await rm(join(dir, "DeprecatedUrls.json"));
    await assert.rejects(run(), /closed sites could open/);
    assert.equal(aws.requests.length, 0);
  });

  test("keeps a deprecated name with a dot closed", async () => {
    await writeFile(join(dir, "DeprecatedUrls.json"), JSON.stringify(["v1.2", "Microsites/x"]));
    await run(["--bucket", BUCKET, "--upload"]);
    assert.deepEqual(uploaded().deprecatedSites, ["v1.2"]);
    assert.match(output(), /"v1\.2" is migrated as a folder/);
    assert.match(output(), /"Microsites\/x" has a slash/);
  });

  test("goes on when Cognito throttles, more slowly", async () => {
    aws.throttle = 3;
    const pacer = new Pacer({ maxRps: 4, sleep: async () => {}, log: () => {} });
    assert.equal(await run(["--bucket", BUCKET, "--upload"], pacer), 0);
    assert.deepEqual(uploaded(), EXPECTED);
    assert.equal(pacer.throttled, 3);
    assert.equal(pacer.intervalMs, 2000);
  });
});

describe("Pacer", () => {
  const fakeClock = () => {
    const clock = { time: 0, now: () => clock.time, sleep: async (ms) => void (clock.time += ms) };
    return clock;
  };
  const throttled = () => Object.assign(new Error("Rate exceeded"), { code: "TooManyRequestsException" });

  test("never exceeds the rate", async () => {
    const clock = fakeClock();
    const pacer = new Pacer({ maxRps: 4, ...clock });
    const times = [];
    for (let i = 0; i < 20; i++) await pacer.call(async () => times.push(clock.time));
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 250);
  });

  test("backs off exponentially and gives up in the end", async () => {
    const clock = fakeClock();
    const times = [];
    const pacer = new Pacer({ maxRps: 4, ...clock, random: () => 1, log: () => {} });
    await assert.rejects(
      pacer.call(async () => {
        times.push(clock.time);
        throw throttled();
      }),
      /Rate exceeded/
    );
    assert.equal(times.length, 8);
    const gaps = times.slice(1).map((time, i) => time - times[i]);
    assert.deepEqual(gaps, [500, 1000, 2000, 4000, 8000, 16000, 20000]);
  });

  test("doesn't repeat a request that can't succeed", async () => {
    const pacer = new Pacer({ ...fakeClock(), log: () => {} });
    const denied = Object.assign(new Error("no"), { code: "AccessDeniedException", statusCode: 400 });
    await assert.rejects(
      pacer.call(() => Promise.reject(denied)),
      /no/
    );
    assert.equal(pacer.requests, 1);
  });
});

describe("parseLegacySource", () => {
  const parse = (source) => parseLegacySource(source, "index.ts");

  test("reads the literals, not the comments", async () => {
    const legacy = await parse(LEGACY_SOURCE);
    assert.deepEqual(
      [...legacy.exceptions],
      [
        ["banking", ["liam@example.com", "kate@example.com", "mary.major@example.com"]],
        ["Microsites/foo", ["Mary.Major@example.com"]],
      ]
    );
    assert.deepEqual(legacy.exceptionURLs, ["Demo_Site"]);
    assert.equal(legacy.deprecatedUrlsFile, "./DeprecatedUrls.json");
  });

  test("works with only the two constants, and with empty ones", async () => {
    const legacy = await parse("const exceptions = {} as any; const exceptionURLs = ([] as string[]);");
    assert.equal(legacy.exceptions.size, 0);
    assert.deepEqual(legacy.exceptionURLs, []);
    assert.equal(legacy.deprecatedUrlsFile, undefined);
  });

  test("refuses what it can't read, instead of dropping rules", async () => {
    const urls = "const exceptionURLs = [];\n";
    for (const [source, message] of [
      ["const exceptions = {};", /has no "exceptionURLs"/],
      [urls, /has no "exceptions".*--check-auth/],
      [`${urls}const exceptions = { ...others };`, /index\.ts:2: exceptions must only contain/],
      [`${urls}const exceptions = { hr: [...team] };`, /must only contain plain strings/],
      [`${urls}const exceptions = { hr: TEAM };`, /must be a list of plain strings/],
      [`${urls}const exceptions = { [x]: [] };`, /must only contain entries/],
      [`${urls}const exceptions = load();`, /must be an object/],
      [`${urls}const exceptions = { hr: ["a" "b"] };`, /syntax error in "exceptions"/],
      [`${urls}const exceptions = {}; { const exceptions = {}; }`, /more than once/],
    ]) {
      await assert.rejects(parse(source), message, source);
    }
  });
});

describe("the comparison of old and new", () => {
  const legacy = {
    exceptions: new Map([["banking", ["a@example.com"]]]),
    exceptionURLs: ["Demo_Site"],
    deprecatedUrls: ["old-site"],
  };

  test("legacyAllows decides like the old check-auth", () => {
    const allows = (uri, groups = [], email = "a@example.com") =>
      legacyAllows(legacy, uri, { email, groups: new Set(groups) });
    assert.equal(allows("/index.html"), true);
    assert.equal(allows("/banking/"), true);
    assert.equal(allows("/banking/", [], "b@example.com"), false);
    assert.equal(allows("/banking/", [], "A@example.com"), false);
    assert.equal(allows("/Demo_Site/x", [], "b@example.com"), true);
    assert.equal(allows("/hr/x", ["hr"]), true);
    assert.equal(allows("/Microsites/foo/x", ["foo", "Microsites"]), false);
    assert.equal(allows("/Microsites/foo/x", ["Microsites/foo"]), true);
    assert.equal(allows("/anything/x", ["Global_Access"]), true);
    assert.equal(allows("/old-site/x", ["Global_Access", "old-site"]), false);
  });

  test("compareAccess notices a rule that is missing from the policy", () => {
    const { lost, gained } = compareAccess({
      authorization,
      legacy,
      groups: new Map(),
      users: [],
      policy: { formatVersion: 1, openSites: ["Demo_Site", "new-site"], deprecatedSites: ["old-site"] },
    });
    assert.deepEqual(lost, [{ who: "a@example.com", sites: ["banking"], reason: "not-granted" }]);
    assert.deepEqual(gained, [{ who: "a@example.com", sites: ["new-site"] }]);
  });

  test("toSite never returns a wildcard", () => {
    assert.equal(toSite(authorization, "My%20Site").site, "My Site");
    for (const name of ["*", "%2A", "Microsites/*", "Microsites%2F*", "Microsites", "a/b", "", "..", "100%"]) {
      assert.ok(toSite(authorization, name).problem, name);
    }
  });
});

test("formatPolicy keeps the content the same", () => {
  const policy = { a: ["x", "[y,\n z]"], b: [], c: { d: ["q"] }, e: [["n"]] };
  assert.deepEqual(JSON.parse(formatPolicy(policy)), policy);
});

test("parseOptions refuses wrong usage", () => {
  for (const args of [
    [],
    ["--user-pool-id", "nope"],
    ["--user-pool-id", POOL, "--upload"],
    ["--user-pool-id", POOL, "--max-rps", "6"],
    ["--user-pool-id", POOL, "--max-rps", "fast"],
    ["--user-pool-id", POOL, "--unknown"],
  ]) {
    assert.throws(() => parseOptions(args), args.join(" "));
  }
  assert.equal(parseOptions(["--user-pool-id", "us-gov-west-1_Abc"]).region, "us-gov-west-1");
  assert.ok(existsSync(parseOptions(["--user-pool-id", POOL]).checkAuth));
});
