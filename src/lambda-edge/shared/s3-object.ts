// SPDX-License-Identifier: MIT-0

/**
 * A minimal S3 GetObject: one signed (Signature Version 4) GET request, with If-None-Match support.
 *
 * Deliberately not the AWS SDK: Lambda@Edge viewer request functions are limited to 1 MB, and loading the
 * SDK's S3 client would add noticeably to every cold start of check-auth, which sits in front of every request.
 * The credentials are those of the function's execution role, which Lambda provides in environment variables.
 */

import { createHash, createHmac } from "crypto";
import { fetch } from "./https";

export const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export function credentialsFromEnvironment(
  env: NodeJS.ProcessEnv = process.env
): AwsCredentials {
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN } = env;
  if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY) {
    throw new Error(
      "No AWS credentials in the environment (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY)"
    );
  }
  return {
    accessKeyId: AWS_ACCESS_KEY_ID,
    secretAccessKey: AWS_SECRET_ACCESS_KEY,
    sessionToken: AWS_SESSION_TOKEN || undefined,
  };
}

/**
 * Signs a request with AWS Signature Version 4 and returns the headers to send: the given headers (lowercased),
 * plus host, x-amz-date, x-amz-security-token (with temporary credentials) and authorization.
 * All of the given headers are signed. canonicalUri must already be URI-encoded.
 */
export function signRequest(props: {
  method: string;
  host: string;
  canonicalUri: string;
  canonicalQueryString?: string;
  headers?: Record<string, string>;
  payloadHash: string;
  region: string;
  service: string;
  credentials: AwsCredentials;
  date: Date;
}): Record<string, string> {
  const amzDate = props.date.toISOString().replace(/[-:]|\.\d{3}/g, ""); // 20130524T000000Z
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(props.headers ?? {})) {
    headers[name.toLowerCase()] = value;
  }
  headers["host"] = props.host;
  headers["x-amz-date"] = amzDate;
  if (props.credentials.sessionToken) {
    headers["x-amz-security-token"] = props.credentials.sessionToken;
  }

  const names = Object.keys(headers).sort();
  const canonicalHeaders = names
    .map((name) => `${name}:${headers[name].trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    props.method,
    props.canonicalUri,
    props.canonicalQueryString ?? "",
    canonicalHeaders,
    signedHeaders,
    props.payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${props.region}/${props.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
  ].join("\n");

  let signingKey = hmac(`AWS4${props.credentials.secretAccessKey}`, dateStamp);
  for (const part of [props.region, props.service, "aws4_request"]) {
    signingKey = hmac(signingKey, part);
  }
  const signature = createHmac("sha256", signingKey)
    .update(stringToSign, "utf8")
    .digest("hex");

  headers["authorization"] =
    `AWS4-HMAC-SHA256 Credential=${props.credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
}

function hmac(key: string | Buffer, data: string) {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/** URI-encodes like Signature Version 4 requires: everything but A-Z, a-z, 0-9, "-", ".", "_" and "~" */
export function uriEncode(value: string) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * The host and path of an S3 object. Virtual-hosted style, except for bucket names with dots, which don't
 * match the wildcard TLS certificate of the S3 endpoint and so need path style.
 */
export function s3ObjectLocation(bucket: string, key: string, region: string) {
  const encodedKey = key.split("/").map(uriEncode).join("/");
  return bucket.includes(".")
    ? {
        host: `s3.${region}.amazonaws.com`,
        canonicalUri: `/${bucket}/${encodedKey}`,
      }
    : {
        host: `${bucket}.s3.${region}.amazonaws.com`,
        canonicalUri: `/${encodedKey}`,
      };
}

export type GetObjectResult =
  | { status: 304 }
  | { status: 200; body: Buffer; etag?: string };

/** GETs an S3 object. With ifNoneMatch (an ETag), resolves to status 304 if the object hasn't changed since. */
export async function getS3Object(props: {
  bucket: string;
  key: string;
  region: string;
  ifNoneMatch?: string;
  timeoutMs: number;
  credentials?: AwsCredentials;
}): Promise<GetObjectResult> {
  const { host, canonicalUri } = s3ObjectLocation(
    props.bucket,
    props.key,
    props.region
  );
  const headers = signRequest({
    method: "GET",
    host,
    canonicalUri,
    headers: { "x-amz-content-sha256": EMPTY_PAYLOAD_SHA256 },
    payloadHash: EMPTY_PAYLOAD_SHA256,
    region: props.region,
    service: "s3",
    credentials: props.credentials ?? credentialsFromEnvironment(),
    date: new Date(),
  });
  if (props.ifNoneMatch) headers["if-none-match"] = props.ifNoneMatch;

  const res = await fetch(`https://${host}${canonicalUri}`, undefined, {
    method: "GET",
    headers,
    // AbortSignal.timeout exists at runtime (Node.js 17.3+), but not in the installed @types/node (as in https.ts)
    // @ts-ignore
    signal: AbortSignal.timeout(props.timeoutMs),
  });
  if (res.status === 304) return { status: 304 };
  if (res.status === 200) {
    const etag = res.headers["etag"];
    return { status: 200, body: res.data, etag: Array.isArray(etag) ? etag[0] : etag };
  }
  // S3 answers 403, not 404, for a missing object if the caller may not list the bucket
  const code = /<Code>([^<]*)<\/Code>/.exec(res.data.toString("utf8"))?.[1];
  throw new Error(
    `GET s3://${props.bucket}/${props.key} failed: HTTP ${res.status}${code ? ` ${code}` : ""}` +
      (res.status === 403 ? " (the object is missing, or the function may not read it)" : "")
  );
}
