// Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/*
  Adds the Auth@Edge redirect URLs (sign-in callback and sign-out) to a Cognito User Pool Client, and removes them again.

  This is the Terraform counterpart of the CloudFormation custom resource in src/cfn-custom-resources/user-pool-client.
  It is invoked by an aws_lambda_invocation resource with lifecycle_scope = "CRUD", which adds a "tf" key to the input:

    { ...input, "tf": { "action": "create" | "update" | "delete", "prev_input": { ...previous input } | null } }

  Why a Lambda function at all? The redirect URLs contain the CloudFront domain name, the CloudFront distribution
  needs the Lambda@Edge function versions, and the configuration of those functions contains the client ID.
  Setting the URLs on the client resource itself would create a dependency cycle. Doing it in AWS (rather than
  with a local-exec provisioner) also means it uses the same credentials as Terraform, and works for a pre-existing
  User Pool Client (in this account) as well.

  No dependencies need to be bundled: the AWS SDK for JavaScript v3 is part of the Lambda Node.js runtime.
*/

// Callback URLs on this domain are placeholders (Cognito requires at least one callback URL when OAuth is enabled)
const SENTINEL_DOMAIN = "example.com";

export const handler = async (event) => {
  console.log(JSON.stringify(event, null, 2));
  const {
    CognitoIdentityProviderClient,
    DescribeUserPoolClientCommand,
    UpdateUserPoolClientCommand,
  } = await import("@aws-sdk/client-cognito-identity-provider");
  const clients = {};
  const cognitoFor = (region) => {
    clients[region] ??= new CognitoIdentityProviderClient({ region });
    const client = clients[region];
    return {
      describeUserPoolClient: (input) =>
        client.send(new DescribeUserPoolClientCommand(input)),
      updateUserPoolClient: (input) =>
        client.send(new UpdateUserPoolClientCommand(input)),
    };
  };
  const result = await run(event, cognitoFor);
  console.log("Result:", JSON.stringify(result));
  return result;
};

/**
 * @param event The aws_lambda_invocation payload
 * @param cognitoFor Function returning a (minimal) Cognito client for the given region
 */
export async function run(event, cognitoFor, retryDelayMs = 3000) {
  const { tf, ...props } = event;
  const action = tf?.action ?? "create";
  validateProps(props);
  const current = getRedirectUris(props);

  if (action === "create") {
    await modifyRedirectUris(props, { add: current }, cognitoFor, retryDelayMs);
  } else if (action === "update") {
    const prevProps = tf.prev_input ? withoutTfKey(tf.prev_input) : undefined;
    if (prevProps && isSameClient(prevProps, props)) {
      // Swap the URLs in a single update, so OAuth isn't disabled in between (if no other URLs are registered)
      await modifyRedirectUris(
        props,
        { remove: getRedirectUris(prevProps), add: current },
        cognitoFor,
        retryDelayMs
      );
    } else {
      if (prevProps) {
        await ignoreIfClientIsGone(() =>
          modifyRedirectUris(
            prevProps,
            { remove: getRedirectUris(prevProps) },
            cognitoFor,
            retryDelayMs
          )
        );
      }
      await modifyRedirectUris(props, { add: current }, cognitoFor, retryDelayMs);
    }
  } else if (action === "delete") {
    await ignoreIfClientIsGone(() =>
      modifyRedirectUris(props, { remove: current }, cognitoFor, retryDelayMs)
    );
  } else {
    throw new Error(`Unsupported action: ${action}`);
  }

  return {
    RedirectUrisSignIn: current.redirectUrisSignIn,
    RedirectUrisSignOut: current.redirectUrisSignOut,
  };
}

function validateProps(props) {
  for (const key of [
    "UserPoolArn",
    "UserPoolClientId",
    "RedirectPathSignIn",
    "RedirectPathSignOut",
  ]) {
    if (!props[key]) throw new Error(`Missing required input: ${key}`);
  }
  if (!Array.isArray(props.OAuthScopes) || !props.OAuthScopes.length) {
    throw new Error("Missing required input: OAuthScopes");
  }
}

export function getRedirectUris(props) {
  const redirectDomains = [
    props.CloudFrontDistributionDomainName,
    ...(props.AlternateDomainNames ?? []),
  ].filter((domain) => !!domain);
  return {
    redirectUrisSignIn: redirectDomains.map(
      (domain) => `https://${domain}${props.RedirectPathSignIn}`
    ),
    redirectUrisSignOut: redirectDomains.map(
      (domain) => `https://${domain}${props.RedirectPathSignOut}`
    ),
  };
}

function parseUserPoolArn(userPoolArn) {
  return {
    userPoolId: userPoolArn.split("/")[1],
    region: userPoolArn.split(":")[3],
  };
}

async function getUserPoolClient(props, cognito) {
  const { userPoolId } = parseUserPoolArn(props.UserPoolArn);
  const { UserPoolClient } = await cognito.describeUserPoolClient({
    UserPoolId: userPoolId,
    ClientId: props.UserPoolClientId,
  });
  if (!UserPoolClient) {
    throw new Error(`User Pool Client ${props.UserPoolClientId} not found`);
  }
  return UserPoolClient;
}

async function updateUserPoolClient(
  props,
  redirectUrisSignIn,
  redirectUrisSignOut,
  existingUserPoolClient,
  cognito
) {
  const { userPoolId } = parseUserPoolArn(props.UserPoolArn);
  const CallbackURLs = [...new Set(redirectUrisSignIn)].filter(
    (uri) => new URL(uri).hostname !== SENTINEL_DOMAIN
  );
  const LogoutURLs = [...new Set(redirectUrisSignOut)].filter(
    (uri) => new URL(uri).hostname !== SENTINEL_DOMAIN
  );

  // Cognito requires OAuth to be enabled to set redirect URLs, and vice versa OAuth must be
  // disabled when no redirect URLs are left
  let AllowedOAuthFlows, AllowedOAuthFlowsUserPoolClient, AllowedOAuthScopes;
  if (CallbackURLs.length) {
    AllowedOAuthFlows = ["code"];
    AllowedOAuthFlowsUserPoolClient = true;
    AllowedOAuthScopes = props.OAuthScopes;
  } else {
    AllowedOAuthFlows = [];
    AllowedOAuthFlowsUserPoolClient = false;
    AllowedOAuthScopes = [];
  }

  // UpdateUserPoolClient resets omitted fields to their defaults, so pass along the existing settings
  // (minus the fields that are not valid in an update)
  const existingFields = { ...existingUserPoolClient };
  delete existingFields.CreationDate;
  delete existingFields.LastModifiedDate;
  delete existingFields.ClientSecret;

  const input = {
    ...existingFields,
    AllowedOAuthFlows,
    AllowedOAuthFlowsUserPoolClient,
    AllowedOAuthScopes,
    ClientId: props.UserPoolClientId,
    UserPoolId: userPoolId,
    CallbackURLs,
    LogoutURLs,
  };
  console.log("Updating User Pool Client", JSON.stringify(input, null, 2));
  await cognito.updateUserPoolClient(input);
}

function withoutTfKey({ tf: _, ...props }) {
  return props;
}

function isSameClient(a, b) {
  return a.UserPoolArn === b.UserPoolArn && a.UserPoolClientId === b.UserPoolClientId;
}

// Removes the "remove" URIs from, and then adds the "add" URIs to, the client's redirect URLs
async function modifyRedirectUris(props, { remove, add }, cognitoFor, retryDelayMs) {
  const cognito = cognitoFor(parseUserPoolArn(props.UserPoolArn).region);
  await withRetries(async () => {
    const client = await getUserPoolClient(props, cognito);
    const signIn = (client.CallbackURLs ?? []).filter(
      (uri) => !remove?.redirectUrisSignIn.includes(uri)
    );
    const signOut = (client.LogoutURLs ?? []).filter(
      (uri) => !remove?.redirectUrisSignOut.includes(uri)
    );
    await updateUserPoolClient(
      props,
      [...signIn, ...(add?.redirectUrisSignIn ?? [])],
      [...signOut, ...(add?.redirectUrisSignOut ?? [])],
      client,
      cognito
    );
  }, retryDelayMs);
}

// A User Pool (Client) that no longer exists has no redirect URLs to remove
async function ignoreIfClientIsGone(fn) {
  try {
    await fn();
  } catch (err) {
    if (err?.name === "ResourceNotFoundException") {
      console.log(`Ignoring: ${err.message}`);
      return;
    }
    throw err;
  }
}

// Retry errors that are typically transient: IAM propagation right after the role was created, and throttling
async function withRetries(fn, retryDelayMs, attempts = 6) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const retryable = [
        "AccessDeniedException",
        "TooManyRequestsException",
        "ConcurrentModificationException",
      ].includes(err?.name);
      if (!retryable || attempt >= attempts) throw err;
      console.log(
        `Attempt ${attempt} failed with ${err.name}, retrying in ${retryDelayMs}ms ...`
      );
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}
