// SPDX-License-Identifier: MIT-0

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  credentialsFromEnvironment,
  EMPTY_PAYLOAD_SHA256,
  s3ObjectLocation,
  signRequest,
  uriEncode,
} from "../../src/lambda-edge/shared/s3-object";

describe("signRequest", () => {
  // The "GET Object" example from the Amazon S3 documentation:
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
  test("matches the GET Object example of the S3 documentation", () => {
    const headers = signRequest({
      method: "GET",
      host: "examplebucket.s3.amazonaws.com",
      canonicalUri: "/test.txt",
      headers: {
        Range: "bytes=0-9",
        "x-amz-content-sha256": EMPTY_PAYLOAD_SHA256,
      },
      payloadHash: EMPTY_PAYLOAD_SHA256,
      region: "us-east-1",
      service: "s3",
      credentials: {
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      },
      date: new Date("2013-05-24T00:00:00Z"),
    });
    assert.equal(
      headers.authorization,
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
    );
    assert.equal(headers["x-amz-date"], "20130524T000000Z");
    assert.equal(headers["x-amz-security-token"], undefined);
  });

  test("signs the session token of temporary credentials", () => {
    const headers = signRequest({
      method: "GET",
      host: "bucket.s3.us-east-1.amazonaws.com",
      canonicalUri: "/key",
      payloadHash: EMPTY_PAYLOAD_SHA256,
      region: "us-east-1",
      service: "s3",
      credentials: { accessKeyId: "AKID", secretAccessKey: "secret", sessionToken: "token" },
      date: new Date("2026-01-01T00:00:00Z"),
    });
    assert.equal(headers["x-amz-security-token"], "token");
    assert.match(headers.authorization, /SignedHeaders=host;x-amz-date;x-amz-security-token,/);
  });
});

describe("s3ObjectLocation", () => {
  test("virtual-hosted style, with the key URI-encoded per segment", () => {
    assert.deepEqual(s3ObjectLocation("my-bucket", "auth at edge/policy (1).json", "eu-west-1"), {
      host: "my-bucket.s3.eu-west-1.amazonaws.com",
      canonicalUri: "/auth%20at%20edge/policy%20%281%29.json",
    });
  });

  test("path style for bucket names with dots", () => {
    assert.deepEqual(s3ObjectLocation("my.bucket", "a/b.json", "us-east-1"), {
      host: "s3.us-east-1.amazonaws.com",
      canonicalUri: "/my.bucket/a/b.json",
    });
  });

  test("uriEncode leaves only unreserved characters", () => {
    assert.equal(uriEncode("a-z_A.Z~09 !'()*+=&é"), "a-z_A.Z~09%20%21%27%28%29%2A%2B%3D%26%C3%A9");
  });
});

describe("credentialsFromEnvironment", () => {
  test("reads the execution role's credentials", () => {
    assert.deepEqual(
      credentialsFromEnvironment({
        AWS_ACCESS_KEY_ID: "AKID",
        AWS_SECRET_ACCESS_KEY: "secret",
        AWS_SESSION_TOKEN: "token",
      }),
      { accessKeyId: "AKID", secretAccessKey: "secret", sessionToken: "token" }
    );
  });

  test("fails without credentials", () => {
    assert.throws(() => credentialsFromEnvironment({}), /No AWS credentials/);
  });
});
