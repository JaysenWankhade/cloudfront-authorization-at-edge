// SPDX-License-Identifier: MIT-0

import { test } from "node:test";
import assert from "node:assert/strict";
import { withCookieDomain } from "../../src/lambda-edge/shared/cookie-domain";

test("withCookieDomain adds the host, except to nonce cookies and settings with a domain", () => {
  assert.deepEqual(
    withCookieDomain(
      {
        idToken: "Path=/; Secure",
        accessToken: "Path=/; domain=example.com",
        refreshToken: "Domain=.example.com; Path=/",
        cognitoEnabled: "Path=/",
        nonce: "Path=/; HttpOnly",
      },
      "sites.example.com"
    ),
    {
      idToken: "Path=/; Secure; Domain=.sites.example.com",
      accessToken: "Path=/; domain=example.com",
      refreshToken: "Domain=.example.com; Path=/",
      cognitoEnabled: "Path=/; Domain=.sites.example.com",
      nonce: "Path=/; HttpOnly",
    }
  );
});
