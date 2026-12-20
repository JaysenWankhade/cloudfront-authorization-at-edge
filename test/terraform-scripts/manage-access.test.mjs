// SPDX-License-Identifier: MIT-0

// Bundles the script and runs that one file as anyone would who got it: in a process of its own, from a directory with
// nothing else in it. Its HTTPS requests go to a fake AWS on localhost: no AWS account involved.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

const require = createRequire(import.meta.url);
const webpack = require("webpack");
const webpackConfig = require("../../webpack.scripts.config.js");

const BUCKET = "rules";
const KEY = "auth-at-edge/authorization-policy.json";
const BUCKET_REGION = "eu-west-1";

const POLICY = {
  formatVersion: 1,
  _note: "ours",
  nestedSiteFolders: ["Microsites"],
  openSites: ["news"],
  deprecatedSites: ["old-site"],
  groups: { Admins: ["hr"] },
  users: {
    "Kate@Example.com": ["banking"],
    "boss@example.com": ["*"],
    "micro@example.com": ["Microsites/*"],
  },
  denyUsers: ["blocked@example.com"],
};

// Sends every HTTPS request to the fake AWS, and refuses all others
const PRELOAD = `
const http = require("http");
const https = require("https");
const request = http.request;
https.request = (options, callback) =>
  request({ ...options, protocol: "http:", host: "127.0.0.1", hostname: "127.0.0.1", port: process.env.FAKE_AWS_PORT, agent: undefined }, callback);
http.request = () => { throw new Error("Unexpected HTTP request"); };
`;

let aws;
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const { host } = req.headers;
    const body = Buffer.concat(chunks).toString("utf8");
    aws.requests.push({ method: req.method, host, path: req.url, headers: req.headers, body });
    const answer = (status, content, headers = {}) => {
      res.writeHead(status, headers);
      res.end(content);
    };
    if (host.startsWith("portal.sso.")) {
      if (req.headers["x-amz-sso_bearer_token"] !== "sso-token") return answer(401, "{}");
      return answer(
        200,
        JSON.stringify({
          roleCredentials: {
            accessKeyId: "FROMSSO",
            secretAccessKey: "secret",
            sessionToken: "session",
            expiration: Date.now() + 3600_000,
          },
        })
      );
    }
    const error = (status, code, extra = "") =>
      answer(status, `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message>${extra}</Error>`);
    const region = /Credential=[^/]+\/\d+\/([^/]+)\//.exec(req.headers.authorization)?.[1];
    if (region !== BUCKET_REGION) {
      return error(400, "AuthorizationHeaderMalformed", `<Region>${BUCKET_REGION}</Region>`);
    }
    if (aws.denied === req.method) return error(403, "AccessDenied");
    if (req.method === "GET") {
      if (!aws.object) return error(404, "NoSuchKey");
      return answer(200, aws.object.body, { etag: aws.object.etag, ...aws.object.headers });
    }
    if (aws.changeBeforePut) aws.object = aws.changeBeforePut;
    if (req.headers["if-match"] !== aws.object.etag) return error(412, "PreconditionFailed");
    aws.object = { body, etag: '"new"' };
    answer(200, "", { etag: aws.object.etag });
  });
});

let dir, home, script, preload;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "manage-access-"));
  home = join(dir, "home");
  const shared = join(dir, "shared");
  await mkdir(home);
  await mkdir(shared);
  preload = join(dir, "preload.cjs");
  await writeFile(preload, PRELOAD);
  await new Promise((done, fail) =>
    webpack({ ...webpackConfig, output: { ...webpackConfig.output, path: shared } }, (err, stats) =>
      err || stats.hasErrors() ? fail(err ?? new Error(stats.toString())) : done()
    )
  );
  assert.deepEqual(await readdir(shared), ["manage-access.cjs"]);
  script = join(shared, "manage-access.cjs");
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
});
after(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  aws = { requests: [], object: { body: JSON.stringify(POLICY), etag: '"v1"' } };
  await rm(join(home, ".aws"), { recursive: true, force: true });
});

const ACCESS_KEY = { AWS_ACCESS_KEY_ID: "FROMENV", AWS_SECRET_ACCESS_KEY: "secret" };

/** Runs the script. Nothing of the real environment gets through, so it can't find real credentials. */
function run(args, { input = "", env = ACCESS_KEY } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--require", preload, script, ...args], {
      cwd: home,
      env: {
        SystemRoot: process.env.SystemRoot,
        HOME: home,
        USERPROFILE: home,
        AWS_EC2_METADATA_DISABLED: "true",
        FAKE_AWS_PORT: String(server.address().port),
        ...env,
      },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", fail);
    child.on("close", (exitCode) => done({ exitCode, output }));
    child.stdin.end(input);
  });
}
const give = (args, options) => run(["give", "--bucket", BUCKET, ...args], options);
const deny = (args, options) => run(["deny", "--bucket", BUCKET, ...args], options);
const puts = () => aws.requests.filter((r) => r.method === "PUT");
const uploaded = () => JSON.parse(aws.object.body);

describe("manage-access", () => {
  test("gives several people access to a site, and changes nothing else", async () => {
    aws.object.headers = {
      "x-amz-server-side-encryption": "aws:kms",
      "x-amz-server-side-encryption-aws-kms-key-id": "arn:aws:kms:eu-west-1:111122223333:key/k",
    };
    const { exitCode, output } = await give(["--site", "hr", "--yes", "Kate@example.com", "New@Example.com"]);
    assert.equal(exitCode, 0, output);
    assert.deepEqual(uploaded(), {
      ...POLICY,
      users: { ...POLICY.users, "Kate@Example.com": ["banking", "hr"], "new@example.com": ["hr"] },
    });
    assert.match(output, /Changes:\n  kate@example\.com: banking -> banking, hr\n  new@example\.com: none -> hr\n/);
    assert.doesNotMatch(output, /WARNING/);
    const { path, headers } = puts().at(-1);
    assert.equal(path, `/${KEY}`);
    assert.equal(headers["if-match"], '"v1"');
    assert.equal(headers["x-amz-server-side-encryption"], "aws:kms");
    assert.match(headers["x-amz-server-side-encryption-aws-kms-key-id"], /key\/k$/);
  });

  test("gives global access", async () => {
    const { exitCode, output } = await give(["--global", "--yes", "kate@example.com", "new@example.com"]);
    assert.equal(exitCode, 0, output);
    assert.deepEqual(uploaded().users["Kate@Example.com"], ["banking", "*"]);
    assert.deepEqual(uploaded().users["new@example.com"], ["*"]);
    assert.match(output, /new@example\.com: none -> EVERY site\n/);
    assert.match(output, /WARNING: Global access opens every site/);
  });

  test("denies access to a site, and only takes away that", async () => {
    aws.object.body = JSON.stringify({
      ...POLICY,
      users: { ...POLICY.users, "kate@example.com": ["hr", "Microsites/foo"], "solo@example.com": ["hr"] },
    });
    const { exitCode, output } = await deny(["--site", "hr", "--yes", "kate@example.com", "solo@example.com"]);
    assert.equal(exitCode, 0, output);
    assert.match(output, /kate@example\.com: banking, hr, Microsites\/foo -> banking, Microsites\/foo\n/);
    assert.match(output, /solo@example\.com: hr -> none\n/);
    assert.deepEqual(uploaded(), {
      ...POLICY,
      users: { ...POLICY.users, "Kate@Example.com": ["banking", "Microsites/foo"] },
    });
    // The policy can't say who is in a group
    assert.match(output, /WARNING: Members of these groups, if they exist, keep access to hr: Admins, hr\./);

    const folder = await deny(["--site", "Microsites/*", "--yes", "kate@example.com", "micro@example.com"]);
    assert.equal(folder.exitCode, 0, folder.output);
    assert.deepEqual(uploaded().users, { "Kate@Example.com": ["banking"], "boss@example.com": ["*"] });
  });

  test("blocks people everywhere, and unblocks them when they get access again", async () => {
    const { exitCode, output } = await deny(["--global", "--yes", "kate@example.com", "boss@example.com"]);
    assert.equal(exitCode, 0, output);
    assert.match(output, /boss@example\.com: EVERY site -> BLOCKED\n/);
    assert.deepEqual(uploaded(), {
      ...POLICY,
      users: { "micro@example.com": ["Microsites/*"] },
      denyUsers: ["blocked@example.com", "kate@example.com", "boss@example.com"],
    });

    const again = await deny(["--global", "boss@example.com"]);
    assert.match(again.output, /boss@example\.com: BLOCKED\n[^]*Nothing to save/);

    const back = await give(["--site", "hr", "--yes", "boss@example.com"]);
    assert.equal(back.exitCode, 0, back.output);
    assert.match(back.output, /boss@example\.com: BLOCKED -> hr\n/);
    assert.deepEqual(uploaded().users["boss@example.com"], ["hr"]);
    assert.deepEqual(uploaded().denyUsers, ["blocked@example.com", "kate@example.com"]);
  });

  test("blocks someone in a policy without denyUsers or users", async () => {
    aws.object.body = `{"formatVersion":1}`;
    const { exitCode, output } = await deny(["--global", "--yes", "new@example.com"]);
    assert.equal(exitCode, 0, output);
    assert.deepEqual(uploaded(), { formatVersion: 1, users: {}, denyUsers: ["new@example.com"] });
  });

  test("never claims to have denied access that would remain", async () => {
    for (const [args, message] of [
      [["--site", "banking", "boss@example.com"], /has access to EVERY site, so banking can't be denied.*deny them --global/],
      [["--site", "Microsites/foo", "micro@example.com"], /has access to Microsites\/\*, so.*--site "Microsites\/\*"/],
      [["--site", "news", "kate@example.com"], /news is in openSites/],
      [["--site", "hr/", "kate@example.com"], /Not a site: "hr\/"/],
    ]) {
      const { exitCode, output } = await deny([...args, "--yes"]);
      assert.equal(exitCode, 1, output);
      assert.match(output, message);
    }
    const typo = await deny(["--site", "Banking", "kate@example.com"]);
    assert.match(typo.output, /kate@example\.com: banking\n[^]*"Banking" isn't in the policy yet, but "banking" is/);
    assert.match(typo.output, /Nothing to save/);
    assert.equal(puts().length, 0);
  });

  test("takes more than one site, and pasted lists of emails", async () => {
    const { exitCode, output } = await give([
      ...["--site", "hr", "--site", "Microsites/foo", "--yes"],
      "a@example.com, b@example.com;c@example.com,",
      "A@example.com",
    ]);
    assert.equal(exitCode, 0, output);
    const { users } = uploaded();
    for (const name of ["a", "b", "c"]) assert.deepEqual(users[`${name}@example.com`], ["hr", "Microsites/foo"]);
    assert.equal(Object.keys(users).length, 6);
  });

  test("asks first, and only goes ahead after a yes", async () => {
    for (const input of ["", "\n", "n\n", "yep\n"]) {
      const { exitCode, output } = await give(["--site", "hr", "new@example.com"], { input });
      assert.equal(exitCode, 1, output);
      assert.match(output, /Save this to S3\? \(y\/N\)[^]*Nothing was changed/);
    }
    assert.equal(puts().length, 0);
    const { exitCode, output } = await give(["--site", "hr", "new@example.com"], { input: "y\n" });
    assert.equal(exitCode, 0, output);
    assert.deepEqual(uploaded().users["new@example.com"], ["hr"]);
  });

  test("doesn't upload when everyone has the access already", async () => {
    const { exitCode, output } = await give(["--site", "banking", "kate@example.com", "boss@example.com"]);
    assert.equal(exitCode, 0, output);
    assert.match(output, /boss@example\.com: EVERY site[^]*Nothing to save/);
    const other = await give(["--site", "Microsites/foo", "micro@example.com"]);
    assert.match(other.output, /Nothing to save/);
    assert.equal(puts().length, 0);
  });

  test("warns about a site that the policy doesn't have yet", async () => {
    const { output } = await give(["--site", "Banking", "--site", "bnking", "new@example.com"]);
    assert.match(output, /WARNING: "Banking" isn't in the policy yet, but "banking" is/);
    assert.match(output, /WARNING: "bnking" isn't in the policy yet\. Check/);
  });

  test("refuses what would not give access, and changes nothing", async () => {
    for (const [args, message] of [
      [["--site", "old-site", "new@example.com"], /old-site is in deprecatedSites/],
      [["--site", "Microsites", "new@example.com"], /Microsites is a folder of sites.*"Microsites\/\*"/],
      [["--site", "/hr/", "new@example.com"], /Not a site: "\/hr\/" must be a folder name such as/],
      [["--site", "Other/foo", "new@example.com"], /isn't listed in nestedSiteFolders/],
    ]) {
      const { exitCode, output } = await give([...args, "--yes"]);
      assert.equal(exitCode, 1, output);
      assert.match(output, message);
    }
    assert.equal(puts().length, 0);
  });

  test("stops when the policy is missing, not valid, or not accessible", async () => {
    const args = ["--site", "hr", "--yes", "new@example.com"];
    const failsWith = async (message) => {
      const { exitCode, output } = await give(args);
      assert.equal(exitCode, 1, output);
      assert.match(output, message);
    };
    aws.denied = "PUT";
    await failsWith(/AccessDenied/);
    assert.deepEqual(uploaded(), POLICY);
    aws.denied = "GET";
    await failsWith(/Can't read s3:\/\/rules\/.*AccessDenied/);
    aws.denied = undefined;
    aws.object.body = `{"formatVersion":1,"opnSites":[]}`;
    await failsWith(/unknown setting "opnSites"/);
    aws.object = undefined;
    await failsWith(/There is no authorization policy at s3:\/\/rules/);
  });

  test("does not overwrite a change that someone else makes in the meantime", async () => {
    aws.changeBeforePut = { body: "{}", etag: '"v2"' };
    const { exitCode, output } = await give(["--site", "hr", "--yes", "new@example.com"]);
    assert.equal(exitCode, 1, output);
    assert.match(output, /Someone else changed/);
    assert.equal(aws.object.etag, '"v2"');
  });

  test("finds the credentials of a profile, also with SSO", async () => {
    const cache = join(home, ".aws", "sso", "cache");
    await mkdir(cache, { recursive: true });
    await writeFile(
      join(home, ".aws", "config"),
      `[profile keys]
aws_access_key_id = FROMPROFILE
aws_secret_access_key = secret

[profile old-sso]
sso_start_url = https://example.awsapps.com/start
sso_region = us-east-1
sso_account_id = 111122223333
sso_role_name = Admin

[profile new-sso]
sso_session = corp
sso_account_id = 111122223333
sso_role_name = Admin

[sso-session corp]
sso_start_url = https://example.awsapps.com/start
sso_region = us-east-1
`
    );
    const token = {
      startUrl: "https://example.awsapps.com/start",
      region: "us-east-1",
      accessToken: "sso-token",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };
    for (const name of [token.startUrl, "corp"]) {
      const file = `${createHash("sha1").update(name).digest("hex")}.json`;
      await writeFile(join(cache, file), JSON.stringify(token));
    }
    for (const [profile, accessKey] of [
      ["keys", "FROMPROFILE"],
      ["old-sso", "FROMSSO"],
      ["new-sso", "FROMSSO"],
    ]) {
      // --profile goes before access keys in the environment
      const { exitCode, output } = await give(["--site", "hr", "--profile", profile, "new@example.com"]);
      assert.match(output, /Changes:/, `${profile}: ${output}`);
      assert.equal(exitCode, 1);
      assert.match(aws.requests.at(-1).headers.authorization, new RegExp(`Credential=${accessKey}/`), profile);
    }
  });

  test("says what to do without credentials", async () => {
    const { exitCode, output } = await give(["--site", "hr", "new@example.com"], { env: {} });
    assert.equal(exitCode, 1);
    assert.match(output, /No valid AWS credentials found\. Sign in to AWS first/);
    assert.equal(aws.requests.length, 0);
  });

  test("explains wrong usage, before it uses AWS", async () => {
    for (const [args, message] of [
      [["--bucket", BUCKET, "--site", "hr", "new@example.com"], /Start with give or deny/],
      [["give", "--site", "hr", "new@example.com"], /--bucket is missing/],
      [["give", "--bucket", BUCKET, "new@example.com"], /either --site <site> or --global/],
      [["deny", "--bucket", BUCKET, "--global", "--site", "hr", "new@example.com"], /either --site <site> or --global/],
      [["deny", "--bucket", BUCKET, "--site", "*", "new@example.com"], /use --global/],
      [["give", "--bucket", BUCKET, "--site", "hr"], /at least one person/],
      [["give", "--bucket", BUCKET, "--site", "hr", "kate", "new@example.com"], /Not an email address: kate/],
      [["give", "--bucket", BUCKET, "--sites", "hr", "new@example.com"], /--sites/],
    ]) {
      const { exitCode, output } = await run(args);
      assert.equal(exitCode, 2, output);
      assert.match(output, message);
      assert.match(output, /Usage:/);
    }
    const help = await run(["--help"]);
    assert.equal(help.exitCode, 0);
    assert.match(help.output, /Usage:/);
    assert.equal(aws.requests.length, 0);
  });
});
