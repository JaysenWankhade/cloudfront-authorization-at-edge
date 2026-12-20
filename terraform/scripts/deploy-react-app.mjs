// Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/*
  Builds the sample React app with the Cognito configuration and uploads it to S3.
  Called by Terraform (terraform_data.sample_react_app in sample_app.tf). This is the Terraform counterpart of the
  CloudFormation custom resource in src/cfn-custom-resources/react-app, but it runs locally instead of in Lambda.

  The upload uses the npm package s3-spa-upload, installed in the root of this repository ("npm ci").
  AWS credentials are resolved with the standard AWS SDK credential chain.
*/

import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

function env(name, { allowEmpty = false } = {}) {
  const value = process.env[name];
  if (value === undefined || (!allowEmpty && value === "")) {
    throw new Error(`Missing environment variable ${name}`);
  }
  return value;
}

// Same logic as the CloudFormation custom resource: use the domain of the idToken cookie, if one is set
function getCookieDomain(cookieSettingsJson) {
  const cookieSettings = JSON.parse(cookieSettingsJson || "{}").idToken;
  const cookieDomain = cookieSettings
    ?.split(";")
    .map((part) => part.match(/domain(\s*)=(\s*)(?<domain>.+)/i)?.groups?.domain)
    .find((domain) => !!domain);
  // Cookies without a domain are host-only cookies, which are perfectly normal. However, AmplifyJS requires a value
  // for domain when using cookie storage; " " satisfies that check while keeping the cookies host-only.
  return cookieDomain || " ";
}

async function main() {
  const sourceDir = env("REACT_APP_SOURCE_DIR");
  const bucket = env("S3_BUCKET");
  const userPoolArn = env("USER_POOL_ARN");

  const workDir = mkdtempSync(join(tmpdir(), "auth-at-edge-react-app-"));
  try {
    console.log(`Copying React app sources to ${workDir} ...`);
    for (const path of ["src", "public", "package.json", "package-lock.json"]) {
      cpSync(join(sourceDir, path), join(workDir, path), { recursive: true });
    }

    const reactEnv = [
      "SKIP_PREFLIGHT_CHECK=true",
      `REACT_APP_USER_POOL_ID=${userPoolArn.split("/")[1]}`,
      `REACT_APP_USER_POOL_REGION=${userPoolArn.split(":")[3]}`,
      `REACT_APP_USER_POOL_WEB_CLIENT_ID=${env("CLIENT_ID")}`,
      `REACT_APP_USER_POOL_AUTH_DOMAIN=${env("COGNITO_AUTH_DOMAIN")}`,
      `REACT_APP_USER_POOL_REDIRECT_PATH_SIGN_IN=${env("REDIRECT_PATH_SIGN_IN")}`,
      `REACT_APP_USER_POOL_REDIRECT_PATH_SIGN_OUT=${env("REDIRECT_PATH_SIGN_OUT")}`,
      `REACT_APP_SIGN_OUT_URL=${env("SIGN_OUT_URL")}`,
      `REACT_APP_USER_POOL_SCOPES=${env("OAUTH_SCOPES")}`,
      `REACT_APP_COOKIE_DOMAIN="${getCookieDomain(env("COOKIE_SETTINGS", { allowEmpty: true }))}"`,
      "INLINE_RUNTIME_CHUNK=false",
      "",
    ].join("\n");
    console.log("React env:\n" + reactEnv);
    writeFileSync(join(workDir, ".env"), reactEnv);

    const run = (command) => {
      console.log(`> ${command}`);
      execSync(command, { cwd: workDir, stdio: "inherit" });
    };
    run("npm ci --no-audit --no-fund");
    run("npm run build");

    console.log(`Uploading the React app to S3 bucket ${bucket} ...`);
    const s3SpaUploadModule = await import("s3-spa-upload").catch((err) => {
      throw new Error(
        `Failed to load s3-spa-upload. Run "npm ci" in the root of the repository first. (${err})`
      );
    });
    const s3SpaUpload = s3SpaUploadModule.default.default ?? s3SpaUploadModule.default;
    await s3SpaUpload(join(workDir, "build"), bucket);
    console.log("React app deployed");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
