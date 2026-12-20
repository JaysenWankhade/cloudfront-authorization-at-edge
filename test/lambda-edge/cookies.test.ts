// SPDX-License-Identifier: MIT-0

import "./stub-html";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CloudFrontHeaders } from "aws-lambda";
import { generateCookieHeaders } from "../../src/lambda-edge/shared/shared";

const HOST = "sites.example.com";
const USER = "azuread_jane@example.com";
const PREFIX = "CognitoIdentityServiceProvider";
const CURRENT = `${PREFIX}.client1.${USER}`;
const EXPIRED = "Expires=Thu, 01 Jan 1970 00:00:00 GMT";

const jwt = (claims: object) =>
  `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
const ID_TOKEN = jwt({ "cognito:username": USER, sub: "1", email: "jane@example.com" });

function param({
  browserCookies = [] as string[],
  domain = "",
  ...overrides
}: {
  browserCookies?: string[];
  domain?: string;
  dropAccessTokenCookie?: boolean;
  cookieDomainFromHost?: boolean;
  cookieCompatibility?: "amplify" | "elasticsearch";
} = {}) {
  return {
    clientId: "client1",
    oauthScopes: ["openid"],
    domainName: HOST,
    // Like a browser, possibly with more than one Cookie header
    requestHeaders: (browserCookies.length
      ? { cookie: browserCookies.map((name) => ({ key: "Cookie", value: `other=1; ${name}=x` })) }
      : {}) as CloudFrontHeaders,
    cookieSettings: {
      idToken: `Path=/; Secure${domain}`,
      accessToken: `Path=/; Secure; SameSite=Lax${domain}`,
      refreshToken: `Path=/refreshauth; Secure; Max-Age=1800${domain}`,
      nonce: "Path=/; HttpOnly",
      cognitoEnabled: "Path=/",
    },
    cookieCompatibility: "amplify" as const,
    additionalCookies: { extra: "1; Path=/" },
    tokens: { id: ID_TOKEN, access: "access", refresh: "refresh" },
    ...overrides,
  };
}

/** Cookie name => value and settings. A cookie must not be set twice in one response. */
function cookies(headers: { key: string; value: string }[]) {
  const pairs = headers.map(({ key, value }) => {
    assert.equal(key, "set-cookie");
    const separator = value.indexOf("=");
    return [value.slice(0, separator), value.slice(separator + 1)];
  });
  assert.equal(new Set(pairs.map(([name]) => name)).size, pairs.length);
  return Object.fromEntries(pairs) as { [name: string]: string };
}

test("by default, the access token is kept in a cookie", () => {
  const accessToken = "access; Path=/; Secure; SameSite=Lax";
  assert.equal(cookies(generateCookieHeaders.signIn(param()))[`${CURRENT}.accessToken`], accessToken);
  assert.equal(cookies(generateCookieHeaders.refresh(param()))[`${CURRENT}.accessToken`], accessToken);
  assert.equal(`${CURRENT}.accessToken` in cookies(generateCookieHeaders.refreshFailed(param())), false);
});

test("dropAccessTokenCookie expires the access token cookie, and leaves the others alone", () => {
  for (const scenario of ["signIn", "refresh", "refreshFailed", "signOut"] as const) {
    const normal = cookies(generateCookieHeaders[scenario](param()));
    const dropped = cookies(generateCookieHeaders[scenario](param({ dropAccessTokenCookie: true })));
    assert.deepEqual(
      dropped,
      { ...normal, [`${CURRENT}.accessToken`]: `; Path=/; Secure; SameSite=Lax; ${EXPIRED}` },
      scenario
    );
  }
});

test("dropAccessTokenCookie also works for elasticsearch cookie names", () => {
  const result = cookies(
    generateCookieHeaders.signIn(param({ dropAccessTokenCookie: true, cookieCompatibility: "elasticsearch" }))
  );
  assert.equal(result["ACCESS-TOKEN"], `; Path=/; Secure; SameSite=Lax; ${EXPIRED}`);
  assert.match(result["ID-TOKEN"], /^header\./);
});

test("cookies of earlier sign-ins are expired, with the settings for their type", () => {
  const browserCookies = [
    // In use: those of the current user, also if set by Amplify, and those of other applications
    `${PREFIX}.client1.LastAuthUser`,
    `${CURRENT}.idToken`,
    `${CURRENT}.clockDrift`,
    `${PREFIX}.client1.azuread_jane%40example.com.idToken`,
    "session",
    "spa-auth-edge-refresh",
    // Not in use
    `${PREFIX}.client1.bob.idToken`,
    `${PREFIX}.client1.bob.accessToken`,
    `${PREFIX}.client1.bob.tokenScopesString`,
    `${PREFIX}.client1.bob.refreshToken`,
    `${PREFIX}.client1.%zz.idToken`,
    `${PREFIX}.client2.LastAuthUser`,
    `${PREFIX}.client2.${USER}.idToken`,
  ];
  const stale = {
    [`${PREFIX}.client1.bob.idToken`]: `; Path=/; Secure; ${EXPIRED}`,
    [`${PREFIX}.client1.bob.accessToken`]: `; Path=/; Secure; SameSite=Lax; ${EXPIRED}`,
    [`${PREFIX}.client1.bob.tokenScopesString`]: `; Path=/; Secure; SameSite=Lax; ${EXPIRED}`,
    [`${PREFIX}.client1.bob.refreshToken`]: `; Path=/refreshauth; Secure; ${EXPIRED}`,
    [`${PREFIX}.client1.%zz.idToken`]: `; Path=/; Secure; ${EXPIRED}`,
    [`${PREFIX}.client2.LastAuthUser`]: `; Path=/; Secure; ${EXPIRED}`,
    [`${PREFIX}.client2.${USER}.idToken`]: `; Path=/; Secure; ${EXPIRED}`,
  };
  for (const scenario of ["signIn", "refresh", "refreshFailed", "signOut"] as const) {
    const normal = cookies(generateCookieHeaders[scenario](param()));
    assert.deepEqual(
      cookies(generateCookieHeaders[scenario](param({ browserCookies }))),
      { ...normal, ...stale },
      scenario
    );
  }
});

test("cookies of other clients are kept if the cookie settings share them with other hosts", () => {
  const bob = `${PREFIX}.client1.bob.idToken`;
  const otherClient = `${PREFIX}.client2.${USER}.idToken`;
  const browserCookies = [bob, otherClient];

  const shared = cookies(generateCookieHeaders.signIn(param({ browserCookies, domain: "; Domain=.example.com" })));
  assert.equal(shared[bob], `; Path=/; Secure; Domain=.example.com; ${EXPIRED}`);
  assert.equal(otherClient in shared, false);

  for (const options of [{ domain: `; Domain=${HOST}` }, { cookieDomainFromHost: true }]) {
    const own = cookies(generateCookieHeaders.signIn(param({ browserCookies, ...options })));
    assert.match(own[otherClient], /^; Path=\/; Secure; Domain=\.?sites\.example\.com; Expires=/);
  }
});

test("with elasticsearch cookie names, Amplify cookies are left alone", () => {
  const name = `${PREFIX}.client1.bob.idToken`;
  const result = cookies(
    generateCookieHeaders.signIn(param({ browserCookies: [name], cookieCompatibility: "elasticsearch" }))
  );
  assert.equal(name in result, false);
});
