// SPDX-License-Identifier: MIT-0

import "./stub-html";
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { httpPostToCognitoWithRetry } from "../../src/lambda-edge/shared/shared";

const logger = { debug() {}, error() {} } as unknown as Parameters<typeof httpPostToCognitoWithRetry>[3];

/** Posts to a fake Cognito that fails the first time, and returns the options of both requests */
async function post(headers?: { [name: string]: string }) {
  const requests: https.RequestOptions[] = [];
  const request = mock.method(https, "request", ((
    _url: string,
    options: https.RequestOptions,
    callback: (res: unknown) => void
  ) => {
    requests.push(options);
    const response = Object.assign(Readable.from([Buffer.from("{}")]), {
      statusCode: requests.length === 1 ? 500 : 200,
      headers: { "content-type": "application/json" },
    });
    return Object.assign(new EventEmitter(), { end: () => callback(response), destroy() {} });
  }) as unknown as typeof https.request);
  try {
    await httpPostToCognitoWithRetry("https://auth.example.com/oauth2/token", Buffer.from("a=b"), { headers }, logger);
  } finally {
    request.mock.restore();
  }
  assert.equal(requests.length, 2);
  return requests;
}

test("requests to Cognito get a User-Agent, also when retried", async () => {
  const headers = { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Basic abc" };
  const original = { ...headers };
  for (const { method, headers: sent } of await post(headers)) {
    assert.equal(method, "POST");
    assert.deepEqual(sent, { ...original, "User-Agent": "cloudfront-authorization-at-edge/2.0.17" });
  }
  assert.deepEqual(headers, original, "the caller's headers must not be changed");
  assert.deepEqual((await post())[0].headers, { "User-Agent": "cloudfront-authorization-at-edge/2.0.17" });
});

test("an existing User-Agent is kept, whatever its case", async () => {
  assert.deepEqual((await post({ "user-agent": "custom" }))[0].headers, { "user-agent": "custom" });
});
