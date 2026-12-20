// SPDX-License-Identifier: MIT-0

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { join } from "path";
import {
  authorize,
  compilePolicy,
  CompiledPolicy,
  decodePath,
  IdTokenClaims,
  parseClaimList,
  parsePolicy,
  PolicyValidationError,
} from "../../src/lambda-edge/shared/authorization";

const POLICY_KEY = "auth-at-edge/authorization-policy.json";

// The same rules as the hard-coded exceptions, exceptionURLs and Global_Access of the old check-auth
const POLICY = {
  formatVersion: 1,
  nestedSiteFolders: ["Microsites"],
  openSites: ["Demo_Site"],
  deprecatedSites: ["old-site"],
  groups: {
    Global_Access: ["*"],
    Microsites_Admins: ["Microsites/*"],
    "aad-group-1": ["hr"],
  },
  users: {
    "Liam@Example.com": ["banking"],
    "mary@example.com": ["banking", "Microsites/foo"],
  },
  denyUsers: ["Blocked@Example.com", "blocked-sub"],
  errorPages: { forbidden: "/error-pages/403.html" },
};

const policy = compilePolicy(POLICY, { reservedPaths: [`/${POLICY_KEY}`] });

const user = (claims: IdTokenClaims = {}): IdTokenClaims => ({
  sub: "sub-1",
  "cognito:username": "user-1",
  email: "someone@example.com",
  email_verified: true,
  ...claims,
});
const federated = (claims: IdTokenClaims = {}) =>
  user({
    "cognito:username": "AzureAD_x",
    email_verified: false,
    identities: [{ providerName: "AzureAD", providerType: "SAML", userId: "x" }],
    ...claims,
  });

function check(uri: string, claims: IdTokenClaims, p: CompiledPolicy = policy) {
  return authorize(p, uri, claims);
}

describe("authorize", () => {
  test("files in the root folder are open to every signed-in user", () => {
    for (const uri of ["/", "/index.html", "/favicon.ico", "/banking"]) {
      assert.deepEqual(check(uri, user()), { allowed: true, reason: "root-file" }, uri);
    }
  });

  test("root files need a '*' grant when rootFilesOpen is false", () => {
    const closed = compilePolicy({ ...POLICY, rootFilesOpen: false });
    assert.equal(check("/index.html", user(), closed).allowed, false);
    assert.equal(check("/index.html", user({ "cognito:groups": ["Global_Access"] }), closed).allowed, true);
  });

  test("a user granted a site by email may open it, whatever the case of the email", () => {
    assert.equal(check("/banking/index.html", user({ email: "liam@example.com" })).allowed, true);
    assert.equal(check("/banking/", user({ email: "LIAM@EXAMPLE.COM" })).allowed, true);
    assert.deepEqual(check("/banking/", user()), {
      allowed: false,
      reason: "not-granted",
      site: "banking",
    });
  });

  test("an unverified email of a native user doesn't count, a federated user's email does", () => {
    const unverified = user({ email: "liam@example.com", email_verified: false });
    assert.equal(check("/banking/", unverified).allowed, false);
    assert.equal(check("/banking/", federated({ email: "liam@example.com" })).allowed, true);
    const lenient = compilePolicy({ ...POLICY, allowUnverifiedEmail: true });
    assert.equal(check("/banking/", unverified, lenient).allowed, true);
  });

  test("a native user linked to an external identity needs a verified email, like any native user", () => {
    const linked = federated({ "cognito:username": "native-user", email: "liam@example.com" });
    assert.equal(check("/banking/", linked).allowed, false);
    assert.equal(check("/banking/", { ...linked, email_verified: true }).allowed, true);
    assert.equal(check("/hr/", { ...linked, "custom:idp_groups": "aad-group-1" }).allowed, false);
  });

  test("federated users are recognized whatever the case of the username, also if identities is a string", () => {
    const claims = federated({ "cognito:username": "azuread_x", email: "liam@example.com" });
    assert.equal(check("/banking/", claims).allowed, true);
    const identities = JSON.stringify(claims.identities);
    assert.equal(check("/banking/", { ...claims, identities }).allowed, true);
    for (const bad of ["not json", "[]", "null", [], [null], [{}], undefined]) {
      assert.equal(check("/banking/", { ...claims, identities: bad }).allowed, false, JSON.stringify(bad));
    }
  });

  test("open sites are open to every signed-in user", () => {
    assert.deepEqual(check("/Demo_Site/app.js", user()), {
      allowed: true,
      reason: "open-site",
      site: "Demo_Site",
    });
  });

  test("a '*' group may open every site, except deprecated ones", () => {
    const admin = user({ "cognito:groups": ["Global_Access"] });
    assert.equal(check("/anything/", admin).allowed, true);
    assert.equal(check("/Microsites/bar/", admin).allowed, true);
    assert.equal(check("/old-site/", admin).reason, "deprecated");
  });

  test("a Cognito group named after a site grants it, unless groupNamesAreSites is false", () => {
    const member = user({ "cognito:groups": ["banking", "Microsites/foo"] });
    assert.equal(check("/banking/x", member).allowed, true);
    assert.equal(check("/Microsites/foo/x", member).allowed, true);
    assert.equal(check("/Microsites/bar/x", member).allowed, false);
    const strict = compilePolicy({ ...POLICY, groupNamesAreSites: false });
    assert.equal(check("/banking/x", member, strict).allowed, false);
  });

  test("sites in nested folders", () => {
    const mary = user({ email: "mary@example.com" });
    assert.equal(check("/Microsites/foo/index.html", mary).site, "Microsites/foo");
    assert.equal(check("/Microsites/foo/index.html", mary).allowed, true);
    assert.equal(check("/Microsites/bar/index.html", mary).allowed, false);
    // Without a trailing slash it's still that site, and not a file that anyone may open
    assert.equal(check("/Microsites/foo", mary).allowed, true);
    assert.equal(check("/Microsites/foo", user()).allowed, false);
    // The nested folder itself, and files directly in it, need "Microsites/*" (or their own entry)
    assert.equal(check("/Microsites/", mary).site, "Microsites");
    assert.equal(check("/Microsites/", mary).allowed, false);
    assert.equal(check("/Microsites/index.html", mary).allowed, false);
    const landingPage = compilePolicy({ ...POLICY, openSites: ["Microsites/index.html"] });
    assert.equal(check("/Microsites/index.html", mary, landingPage).allowed, true);
    const msAdmin = user({ "cognito:groups": ["Microsites_Admins"] });
    assert.equal(check("/Microsites/anything/x", msAdmin).allowed, true);
    assert.equal(check("/Microsites/", msAdmin).allowed, true);
    assert.equal(check("/banking/", msAdmin).allowed, false);
  });

  test("a deprecated nested folder deprecates every site in it", () => {
    const p = compilePolicy({ ...POLICY, deprecatedSites: ["Microsites"] });
    assert.equal(check("/Microsites/foo/", user({ email: "mary@example.com" }), p).reason, "deprecated");
  });

  test("groups from the IdP groups claim count too, but only for federated users", () => {
    for (const value of ["[aad-group-1, aad-group-2]", '["aad-group-1"]', "aad-group-0,aad-group-1", ["aad-group-1"]]) {
      assert.equal(check("/hr/", federated({ "custom:idp_groups": value })).allowed, true, JSON.stringify(value));
      assert.equal(check("/hr/", user({ "custom:idp_groups": value })).allowed, false, JSON.stringify(value));
    }
    const off = compilePolicy({ ...POLICY, idpGroupsClaim: "" });
    assert.equal(check("/hr/", federated({ "custom:idp_groups": "aad-group-1" }), off).allowed, false);
  });

  test("denied users are refused everything but the error pages", () => {
    for (const claims of [
      user({ email: "blocked@example.com", "cognito:groups": ["Global_Access"] }),
      user({ email: "BLOCKED@example.com", email_verified: false }),
      user({ sub: "blocked-sub" }),
    ]) {
      assert.equal(check("/banking/", claims).reason, "denied-user");
      assert.equal(check("/index.html", claims).reason, "denied-user");
      assert.equal(check("/error-pages/403.html", claims).allowed, true);
    }
  });

  test("the error pages' site is open to every signed-in user, so redirects to it can't loop", () => {
    assert.deepEqual(check("/error-pages/style.css", user()), {
      allowed: true,
      reason: "error-page",
      site: "error-pages",
    });
  });

  test("the policy document itself is never served, however it is encoded", () => {
    const admin = user({ "cognito:groups": ["Global_Access"] });
    assert.equal(check(`/${POLICY_KEY}`, admin).reason, "reserved-path");
    assert.equal(check("/%61uth-at-edge/authorization-policy.json", admin).reason, "reserved-path");
    assert.equal(check("/auth-at-edge/other.json", admin).allowed, true);
  });

  test("paths are decoded once before the site is determined", () => {
    assert.equal(check("/%62anking/x", user({ email: "liam@example.com" })).site, "banking");
    assert.equal(check("/banking%2Fx", user({ email: "liam@example.com" })).site, "banking");
    // Double encoding stays encoded, as in S3
    assert.equal(check("/%2562anking/x", user()).site, "%62anking");
  });

  test("malformed and ambiguous paths are refused", () => {
    const admin = user({ "cognito:groups": ["Global_Access"] });
    for (const uri of [
      "/banking/../hr/x",
      "/%2e%2e/hr/x",
      "/./banking/x",
      "//banking/x",
      "/banking//x",
      "/banking\\..\\hr",
      "/%E0%A4%A",
      "/banking/%00",
      "banking/x",
    ]) {
      assert.deepEqual(check(uri, admin), { allowed: false, reason: "bad-request" }, uri);
    }
  });
});

describe("compilePolicy", () => {
  test("the example policy in terraform/ is valid", () => {
    const file = join(__dirname, "../../../../terraform/authorization-policy.example.json");
    const example = parsePolicy(readFileSync(file, "utf8"));
    assert.equal(example.users.size, 3);
  });

  test("a minimal policy gets the defaults", () => {
    const p = compilePolicy({ formatVersion: 1 });
    assert.equal(p.rootFilesOpen, true);
    assert.equal(p.groupNamesAreSites, true);
    assert.equal(p.allowUnverifiedEmail, false);
    assert.equal(p.idpGroupsClaim, "custom:idp_groups");
    assert.equal(p.users.size, 0);
  });

  test("emails that differ only in case are merged", () => {
    const p = compilePolicy({
      formatVersion: 1,
      users: { "A@example.com": ["x"], "a@EXAMPLE.com": ["y"] },
    });
    assert.deepEqual([...p.users.get("a@example.com")!], ["x", "y"]);
  });

  test("every problem is reported, and nothing is applied in part", () => {
    assert.throws(
      () =>
        compilePolicy(
          {
            formatVersion: 2,
            user: {},
            _comment: "comments are fine",
            openSites: ["/banking/", "*"],
            deprecatedSites: "old-site",
            users: { "a@example.com": ["Other/foo", "ban*"], "b@example.com": "banking" },
            groups: [],
            rootFilesOpen: "yes",
            idpGroupsClaim: 1,
            errorPages: { forbidden: "error.html", deprecated: `/${POLICY_KEY}`, other: "/x" },
          },
          { reservedPaths: [`/${POLICY_KEY}`] }
        ),
      (err: unknown) => {
        assert.ok(err instanceof PolicyValidationError);
        assert.deepEqual(err.problems, [
          'unknown setting "user"',
          "formatVersion must be 1",
          'openSites: "/banking/" must be a folder name such as "banking", or "<nested folder>/<name>", without leading or trailing slashes',
          'openSites: "*" (every site) is only allowed in groups and users',
          "deprecatedSites must be a list of non-empty strings",
          "groups must be an object that maps names to lists of sites",
          `users["a@example.com"]: "Other/foo" is in folder "Other", which isn't listed in nestedSiteFolders, so it would never match`,
          'users["a@example.com"]: "ban*" may only use "*" on its own (everything) or as "<nested folder>/*"',
          'users["b@example.com"] must be a list of site names',
          "idpGroupsClaim must be a string (an empty string turns it off)",
          'errorPages.forbidden must be a path that starts with a slash, such as "/error-pages/403.html"',
          "errorPages.deprecated can't be the policy document",
          'errorPages: unknown page "other" (use "forbidden" or "deprecated")',
          "rootFilesOpen must be true or false",
        ]);
        return true;
      }
    );
  });

  test("an error page in a deprecated site is refused", () => {
    assert.throws(
      () =>
        compilePolicy({
          formatVersion: 1,
          deprecatedSites: ["error-pages"],
          errorPages: { deprecated: "/error-pages/gone.html" },
        }),
      /in a deprecated site/
    );
  });

  test("invalid JSON and non-objects are refused", () => {
    assert.throws(() => parsePolicy("{"), /not valid JSON/);
    assert.throws(() => parsePolicy("[]"), /must be a JSON object/);
  });
});

describe("helpers", () => {
  test("parseClaimList", () => {
    assert.deepEqual(parseClaimList(["a", " b ", "", 1]), ["a", "b"]);
    assert.deepEqual(parseClaimList('["a","b"]'), ["a", "b"]);
    assert.deepEqual(parseClaimList("[a, b]"), ["a", "b"]);
    assert.deepEqual(parseClaimList("a,b,"), ["a", "b"]);
    // As Cognito writes multi-valued SAML attributes: values form-encoded
    assert.deepEqual(parseClaimList("[HR+Team, R%26D, 100%]"), ["HR Team", "R&D", "100%"]);
    assert.deepEqual(parseClaimList(""), []);
    assert.deepEqual(parseClaimList(undefined), []);
  });

  test("decodePath", () => {
    assert.equal(decodePath("/a%20b/c"), "/a b/c");
    assert.equal(decodePath("/a/"), "/a/");
    assert.equal(decodePath("/"), "/");
    assert.equal(decodePath("/a/../b"), undefined);
    assert.equal(decodePath("/%"), undefined);
  });
});
