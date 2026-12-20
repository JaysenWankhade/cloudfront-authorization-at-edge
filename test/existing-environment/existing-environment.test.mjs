// SPDX-License-Identifier: MIT-0

// Tests for terraform/existing-environment: what pull.mjs writes, and what check.mjs accepts.

import assert from "node:assert/strict";
import { describe as suite, it } from "node:test";
import { compare, evaluatePlan } from "../../terraform/existing-environment/check.mjs";
import { compareDistributions, findHandlers, toHclBody } from "../../terraform/existing-environment/pull.mjs";

const arn = (name, version = 2) => `arn:aws:lambda:us-east-1:111111111111:function:${name}:${version}`;
const behavior = (PathPattern, ...arns) => ({
  ...(PathPattern ? { PathPattern } : {}),
  LambdaFunctionAssociations: { Quantity: arns.length, Items: arns.map((LambdaFunctionARN) => ({ LambdaFunctionARN })) },
});

suite("findHandlers", () => {
  it("finds the handlers and their paths, and skips other functions", () => {
    const handlers = findHandlers({
      DefaultCacheBehavior: behavior(undefined, arn("x-CheckAuthHandler-1"), arn("something-else", 9)),
      CacheBehaviors: {
        Items: [behavior("/signout", arn("x-SignOutHandler-1")), behavior("/assets/*", arn("x-CheckAuthHandler-1"))],
      },
    });
    assert.deepEqual(Object.keys(handlers), ["check_auth", "sign_out"]);
    assert.deepEqual(handlers.check_auth.path_patterns, ["/assets/*"]);
    assert.deepEqual(handlers.sign_out, {
      function_name: "x-SignOutHandler-1",
      version: "2",
      version_arn: arn("x-SignOutHandler-1"),
      path_patterns: ["/signout"],
    });
  });

  it("accepts functions with other names, if you say which is which", () => {
    const config = { DefaultCacheBehavior: behavior(undefined, arn("my-auth")) };
    assert.throws(() => findHandlers(config), /--handler check_auth=/);
    assert.equal(findHandlers(config, { check_auth: "my-auth" }).check_auth.function_name, "my-auth");
  });

  it("refuses a distribution that uses two versions of a handler", () => {
    const config = {
      DefaultCacheBehavior: behavior(undefined, arn("x-CheckAuthHandler-1", 2)),
      CacheBehaviors: { Items: [behavior("/a", arn("x-CheckAuthHandler-1", 3))] },
    };
    assert.throws(() => findHandlers(config), /more than one version of check_auth/);
  });
});

suite("toHclBody", () => {
  const schema = {
    attributes: {
      arn: { computed: true },
      id: { optional: true, computed: true },
      comment: { optional: true },
      enabled: { required: true },
      unset: { optional: true },
    },
    block_types: { origin: { block: { attributes: { lambda_arn: { optional: true } } } } },
  };

  it("writes the settings, and leaves out read-only and empty ones", () => {
    const hcl = toHclBody(schema, { arn: "a", id: "i", comment: "x", enabled: false, unset: "", origin: [] });
    assert.equal(hcl, 'comment = "x"\nenabled = false');
  });

  it("escapes what Terraform would interpret", () => {
    const hcl = toHclBody(schema, { comment: 'a "quoted" ${value} %{if}' });
    assert.equal(hcl, 'comment = "a \\"quoted\\" $${value} %%{if}"');
  });

  it("replaces the ARNs of the handlers with references", () => {
    const references = new Map([["arn:1", 'module.handlers.function_arns["check_auth"]']]);
    const hcl = toHclBody(schema, { origin: [{ lambda_arn: "arn:1" }, { lambda_arn: "arn:2" }] }, references);
    assert.match(hcl, /lambda_arn = module\.handlers\.function_arns\["check_auth"\]/);
    assert.match(hcl, /lambda_arn = "arn:2"/);
  });
});

suite("compareDistributions", () => {
  const config = (aliases, paths, extra = {}) => ({
    Aliases: { Quantity: aliases.length, Items: aliases },
    CacheBehaviors: { Quantity: paths.length, Items: paths.map((PathPattern) => ({ PathPattern, Compress: true })) },
    ...extra,
  });

  it("ignores empty settings, and the order of lists", () => {
    const before = config(["a", "b"], ["/x"], { OriginShield: { Enabled: false } });
    const after = config(["b", "a"], ["/x"], { WebACLId: "", TrustedSigners: { Quantity: 0, Items: [] } });
    assert.deepEqual(compareDistributions(before, after), []);
  });

  it("reports changed, added and lost settings, and another order of the behaviors", () => {
    const before = config(["a"], ["/x", "/y"], { WebACLId: "acl", Comment: "old" });
    const after = config(["a", "b"], ["/y", "/x"], { Comment: "new" });
    assert.deepEqual(
      compareDistributions(before, after).map(({ path, before, after }) => [path, before, after]),
      [
        ["order of the behaviors", "/x, /y", "/y, /x"],
        ["WebACLId", "acl", "(not set)"],
        ["Comment", "old", "new"],
        ["Aliases includes b", "(not set)", "yes"],
      ]
    );
  });
});

suite("evaluatePlan", () => {
  const change = (type, actions, before, after) => ({
    resource_changes: [
      { mode: "managed", type, address: `${type}.this`, index: "check_auth", change: { actions, before, after } },
    ],
  });
  const distribution = (aliases, lambda_arn) => ({
    aliases,
    ordered_cache_behavior: [{ lambda_function_association: [{ event_type: "viewer-request", lambda_arn }] }],
  });

  it("accepts an update of a handler and of the versions that the distribution uses", () => {
    const update = evaluatePlan(change("aws_lambda_function", ["update"], {}, { function_name: "f", filename: "f.zip" }));
    assert.deepEqual([update.problems, update.packages], [[], { check_auth: "f.zip" }]);
    const [before, after] = [distribution(["b", "a"], "1"), distribution(["a", "b"], "2")];
    assert.deepEqual(evaluatePlan(change("aws_cloudfront_distribution", ["update"], before, after)).problems, []);
  });

  it("reports other changes to the distribution, unless these are allowed", () => {
    const [before, after] = [distribution(["a"], "1"), distribution(["a", "b"], "1")];
    const plan = change("aws_cloudfront_distribution", ["update"], before, after);
    assert.match(evaluatePlan(plan).problems[0], /changes more than the function versions: aliases/);
    assert.deepEqual(evaluatePlan(plan, { allowDistributionChanges: true }).problems, []);
  });

  it("notices another order of the cache behaviors, because CloudFront uses the first that matches", () => {
    const behaviors = (...paths) => ({ ordered_cache_behavior: paths.map((path_pattern) => ({ path_pattern })) });
    const plan = change("aws_cloudfront_distribution", ["update"], behaviors("/a", "/b"), behaviors("/b", "/a"));
    assert.match(evaluatePlan(plan).problems[0], /ordered_cache_behavior/);
  });

  it("accepts that Terraform forgets a function, but not that it deletes one", () => {
    const forget = change("aws_lambda_function", ["delete"], { skip_destroy: true }, null);
    const remove = change("aws_lambda_function", ["delete"], { skip_destroy: false }, null);
    assert.deepEqual(evaluatePlan(forget).problems, []);
    assert.match(evaluatePlan(remove).problems[0], /would delete/);
  });

  it("reports everything that is created or replaced", () => {
    for (const actions of [["create"], ["delete", "create"], ["create", "delete"]]) {
      for (const type of ["aws_lambda_function", "aws_cloudfront_distribution", "aws_s3_bucket"]) {
        assert.equal(evaluatePlan(change(type, actions, {}, {})).problems.length, 1, `${type} ${actions}`);
      }
    }
  });

  it("reports a plan that failed halfway", () => {
    assert.match(evaluatePlan({ errored: true }).problems[0], /incomplete/);
  });
});

suite("compare", () => {
  const redirect = (url, cookies = []) => ({
    status: "307",
    headers: { location: [{ value: url }], "set-cookie": cookies.map((value) => ({ value })) },
  });

  it("ignores random values", () => {
    const live = redirect("https://auth.example.com/authorize?state=1&scope=openid", ["nonce=1; Path=/; Secure"]);
    const next = redirect("https://auth.example.com/authorize?state=2&scope=openid", ["nonce=2; Secure; Path=/"]);
    assert.deepEqual(compare(live, next), []);
  });

  it("reports other parameters and cookie attributes", () => {
    const live = redirect("https://auth.example.com/?scope=openid+email", ["a=1; Path=/"]);
    const next = redirect("https://auth.example.com/?scope=openid", ["a=1; Path=/refreshauth"]);
    assert.deepEqual(compare(live, next), [
      { key: "parameter scope", before: "openid email", after: "openid" },
      { key: "cookie a", before: "Path=/", after: "Path=/refreshauth" },
    ]);
  });

  it("only reports the result if that is different", () => {
    const refused = {
      status: "403",
      headers: { "x-frame-options": [{ value: "DENY" }] },
      body: "<title>No access</title>",
    };
    const differences = compare({ uri: "/banking/", headers: {} }, refused);
    assert.deepEqual(differences, [{ key: "result", before: "allowed", after: "HTTP 403" }]);
  });
});
