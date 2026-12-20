// SPDX-License-Identifier: MIT-0

// Reads and writes the authorization policy in S3. Shared by the scripts in this directory.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_POLICY_KEY = "auth-at-edge/authorization-policy.json";

/** Call this before the AWS SDK loads */
export function prepareAwsEnvironment() {
  // Makes the SDK read profiles (SSO, roles) in ~/.aws/config
  if (existsSync(process.env.AWS_CONFIG_FILE ?? join(homedir(), ".aws", "config"))) {
    process.env.AWS_SDK_LOAD_CONFIG ??= "1";
  }
  process.env.AWS_SDK_JS_SUPPRESS_MAINTENANCE_MODE_MESSAGE ??= "1";
}

/** JSON with short lists on one line, as in authorization-policy.example.json */
export function formatPolicy(policy) {
  return (
    JSON.stringify(policy, null, 2).replace(
      /\[\n\s+([^[\]{}]*?)\n\s+\]/g, // line breaks inside strings are escaped, so this only matches real ones
      (_, items) => `[${items.replace(/,\n\s+/g, ", ")}]`
    ) + "\n"
  );
}

/** The policy in S3, or undefined if there is none */
export async function readExistingPolicy({ s3, bucket, key }) {
  let object;
  try {
    object = await s3.getObject({ Bucket: bucket, Key: key }).promise();
  } catch (err) {
    if (err.code === "NoSuchKey") return undefined;
    const hint =
      err.statusCode === 403
        ? ". Without s3:ListBucket, S3 also answers this if there is no policy yet, so that permission is needed"
        : "";
    throw new Error(`Can't read s3://${bucket}/${key}: ${err.code}: ${err.message}${hint}`);
  }
  const body = object.Body.toString("utf8");
  try {
    return { policy: JSON.parse(body), body, object };
  } catch (err) {
    throw new Error(`s3://${bucket}/${key} is not valid JSON, so it can't be merged: ${err.message}`);
  }
}

/** Writes the policy, unless it is no longer the one that was read before (existing) */
export async function uploadPolicy({ s3, bucket, key, body, existing }) {
  const usesKms = existing?.object.ServerSideEncryption === "aws:kms";
  const request = s3.putObject({
    Bucket: bucket,
    Key: key,
    Body: body,
    ContentType: "application/json",
    // Keep the encryption key of the existing policy. Otherwise the default of the bucket applies.
    ...(usesKms && { ServerSideEncryption: "aws:kms", SSEKMSKeyId: existing.object.SSEKMSKeyId }),
  });
  // Only write if the policy is still the one that was merged. This version of the SDK has no parameter for that.
  request.on("build", () => {
    const [header, value] = existing ? ["If-Match", existing.object.ETag] : ["If-None-Match", "*"];
    request.httpRequest.headers[header] = value;
  });
  try {
    await request.promise();
  } catch (err) {
    if (err.statusCode === 412 || err.statusCode === 409) {
      throw new Error(
        `Someone else changed s3://${bucket}/${key} in the meantime. Nothing was uploaded, run this again`
      );
    }
    throw err;
  }
}
