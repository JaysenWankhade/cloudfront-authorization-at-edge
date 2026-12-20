# Update an existing environment with Terraform

Use this for an environment that is already live and was deployed with the CloudFormation template (or in another way). Terraform takes over the CloudFront distribution and the Lambda@Edge handlers as they are, without recreating anything. From then on, you change the handlers' code, their `configuration.json` and the distribution through Terraform.

**Something is wrong right now?** Go to [RECOVERY.md](./RECOVERY.md).

## How it works

| Step | What happens | Changes AWS? |
| --- | --- | --- |
| `pull.mjs` | Reads the distribution and downloads the function versions that it uses. Writes these to an environment directory, as Terraform configuration. | No |
| `terraform plan` | Shows the difference between what is live and what you want. | No |
| `check.mjs` | Checks that the plan only updates handlers in place. Sends the same test requests to the live and the new handlers, on your computer, and shows where the responses differ. | No |
| `terraform apply` | Updates the changed functions, publishes a new version of each, and then points CloudFront to the new versions. | Yes |

- **The old versions stay.** Published Lambda versions never change, and Terraform doesn't delete them. Going back means pointing CloudFront to the old versions again.
- **CloudFront comes last.** If an apply fails before that, the site keeps running on the old versions.
- **Terraform only manages what you change.** Handlers without changes are not in Terraform. The User Pool, its users, the client and the S3 buckets are never managed here.

## Before you start

- A recent AWS CLI v2. An older one doesn't show newer settings of the distribution, so you would miss these when you compare in step 4.
- [Terraform](https://developer.hashicorp.com/terraform/install) 1.9 or later, and [Node.js](https://nodejs.org/en/download/) 22.18 or later.
- In the root of this repository, build the handlers: `npm ci`, then `npx webpack`.
- AWS credentials for the account of the environment, with the [permissions](#permissions) below.
- The ID of the CloudFront distribution.

## Step 1: Map the environment to Terraform

From the root of the repository:

```sh
node terraform/existing-environment/pull.mjs --distribution-id E1234567890ABC --dir terraform/environments/production
```

This creates:

| File | Contents | Commit it? |
| --- | --- | --- |
| `baseline.json` | Which function versions are live now. A rollback goes back to these. | **Yes.** You need it to recover. |
| `main.tf` | Your changes to the handlers go here. | Yes |
| `distribution.tf` | The complete distribution. | Yes, but first move secret values of custom origin headers to a variable. |
| `live/` | The live code and `configuration.json` of each handler. Has secrets. | No, git-ignored. Run `pull.mjs --dir <directory>` to download it again. |
| `distribution-config.backup.json` | The distribution as it was, for reference. | No, git-ignored |

If your functions don't have the original names in them (`CheckAuthHandler`, `ParseAuthHandler`, and so on), say which is which: `--handler check_auth=<function name> --handler parse_auth=...`

Then set up the `backend` in `main.tf`. The state has secrets and you need it for every update, so use an encrypted S3 bucket with versioning.

## Step 2: Let Terraform adopt the distribution

```sh
cd terraform/environments/production
terraform init
terraform plan -out=plan.tfplan
```

The plan must say:

```
Plan: 1 to import, 0 to add, 0 to change, 0 to destroy.
```

If it wants to change something, don't apply. Adjust `distribution.tf` until it doesn't. Then run `terraform apply plan.tfplan`. This only writes to the Terraform state.

From now on, don't deploy the CloudFormation stack again. See [The CloudFormation stack](#the-cloudformation-stack).

## Step 3: Stop using the self-service scope

Skip this step if you won't use an [authorization policy](../README.md#authorization-policy).

With the OAuth scope `aws.cognito.signin.user.admin`, users can change their own email address in Cognito. Under a policy that grants access by email address, that lets them take over someone else's access. So the scope has to go, but the live handlers still request it. If you remove it from the client while they do, nobody can sign in. Use this order:

1. In `main.tf`, set the scopes without it. Use your own list from `live/check_auth/configuration.json`. The code of the handlers stays the same.

   ```hcl
   configuration_changes = {
     oauthScopes = ["phone", "email", "profile", "openid"]
   }
   ```

2. [Plan, check and apply](#plan-check-and-apply). Sign in to the site to see that it works.
3. Make these versions the new baseline, so that a later rollback doesn't bring the scope back:

   ```sh
   node ../../existing-environment/pull.mjs --dir . --refresh
   ```

4. Remove the scope from the User Pool Client, in the Cognito console: your User Pool > App clients > your client > Login pages > Edit > OpenID Connect scopes. Use the console and not `aws cognito-idp update-user-pool-client`: that command resets every setting that you leave out.

Tokens from before this change can keep the scope until they expire. See [Keep users from changing their own claims](../README.md#keep-users-from-changing-their-own-claims).

## Step 4: Move to the latest code

1. **Decide who may open what.** The new code replaces the live code completely, including access rules that someone added to check-auth. Choose one:
   - You have such rules: turn them into an authorization policy with [`migrate-to-authorization-policy.mjs`](../README.md#migrate-cognito-groups-and-hard-coded-rules), and upload it to your existing bucket.
   - Every signed-in user may open everything: set `allow_all_signed_in_users = true` instead of `authorization_policy`.

   If the live code has other changes of your own, add these to `src/lambda-edge` first.

2. **Change `main.tf`:**

   ```hcl
   update_code = true

   authorization_policy = {
     bucket = "my-existing-bucket"
     region = "us-east-1"
   }
   ```

   The policy is expected at `auth-at-edge/authorization-policy.json`. Set `key` if it is elsewhere, and `kms_key_arn` if a customer managed key encrypts it.

3. **List a few real users and pages** in `cases.json`: people who must get in, and people who must not.

   ```json
   [
     { "email": "jane@example.com", "groups": ["Finance"], "path": "/banking/" },
     { "email": "joe@example.com", "path": "/banking/" }
   ]
   ```

   `groups` are the user's Cognito groups. The live check-auth may need them, for rules based on groups.

4. [Plan, check and apply](#plan-check-and-apply), with `node ../../existing-environment/check.mjs --access cases.json plan.tfplan`. Do this at a quiet moment, and keep [RECOVERY.md](./RECOVERY.md) at hand.

5. **Try the site** in a private browser window: sign in, open a page that you may and one that you may not open, and sign out.

6. **Compare the distribution** with how it was before step 1:

   ```sh
   node ../../existing-environment/pull.mjs --dir . --compare
   ```

   Only the `LambdaFunctionARN` settings should be different.

### Coming from version 2.0.x

This is what `update_code = true` takes care of, so you don't have to:

- The new handlers need `jwks` and `signOutUrl`, which 2.0.x didn't have. These are added.
- 2.0.x gave cookies another domain and path than the current default. The module keeps the old ones (`cookieDomainFromHost` and `cookieSettings.refreshToken`). Otherwise browsers would hold two cookies with the same name, and visitors who are signed in would get stuck in a redirect loop.
- All handlers move together. A new check-auth with an old refresh-auth doesn't work.

Visitors who are signed in stay signed in.

The live functions probably run on `nodejs14.x`. AWS no longer lets you create functions on it, and [blocks updates from August 31, 2027](https://docs.aws.amazon.com/lambda/latest/dg/runtime-support-policy.html). The latest code runs on `nodejs24.x`. Your old versions keep running, and CloudFront [still accepts them](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-at-edge-function-restrictions.html), so a rollback remains possible.

## Plan, check and apply

Every update goes like this, in the environment directory:

```sh
terraform plan -out=plan.tfplan
node ../../existing-environment/check.mjs plan.tfplan
terraform apply plan.tfplan
```

`check.mjs` ends with `OK`, or with a list of problems. A problem isn't always a mistake. For example, `joe@example.com visits /banking/: allowed becomes HTTP 403` can be exactly what you want. Apply only when you can explain each one. Its tests use made-up tokens and no network, so it doesn't replace signing in yourself.

The apply waits until CloudFront has deployed the change everywhere, which usually takes a few minutes.

## Later updates

| You want to change | Do this |
| --- | --- |
| Code of the handlers | Edit `src/lambda-edge`, run `npx webpack`, then plan, check and apply. Needs `update_code = true`. |
| `configuration.json` | Add the setting to `configuration_changes`. Everything that you don't mention keeps its live value. |
| One HTTP header or cookie | Same. `httpHeaders`, `cookieSettings` and `additionalCookies` are changed per entry: `httpHeaders = { "X-Frame-Options" = "SAMEORIGIN" }` leaves the other headers alone, and `null` removes one. |
| The distribution | Edit `distribution.tf`. `check.mjs` reports this as a problem, unless you add `--allow-distribution-changes`. |
| The authorization policy | Upload the new policy to the bucket. No apply needed. |

You can also keep the settings in a file: `configuration_changes = jsondecode(file("${path.module}/configuration.changes.json"))`.

When an update has proven itself, you can make it the new baseline with `pull.mjs --dir . --refresh`. A rollback then goes back to these versions, and no longer to the ones before. The next plan may list functions as "to destroy". `check.mjs` confirms that Terraform only forgets them, because they have no changes compared to the new baseline.

### Where the CloudFormation parameters went

| Parameter | Now |
| --- | --- |
| `HttpHeaders`, `CookieSettings`, `AdditionalCookies`, `LogLevel`, `CookieCompatibility`, `DropAccessTokenCookie` | `configuration_changes`: `httpHeaders`, `cookieSettings`, `additionalCookies`, `logLevel`, `cookieCompatibility`, `dropAccessTokenCookie` |
| `UserPoolGroupName` | `configuration_changes`: `requiredGroup` |
| `EnableSPAMode` | `configuration_changes`: `mode`, which is `spaMode` or `staticSiteMode`. Other parts depend on it too, such as the client secret and the error pages of the distribution. |
| `OAuthScopes`, `RedirectPathSignIn`, `RedirectPathSignOut`, `RedirectPathAuthRefresh`, `SignOutUrl`, `UserPoolArn`, `UserPoolClientId` | `configuration_changes`, and the matching setting in CloudFront or Cognito. If a change can break signing in, Terraform refuses it until you list the setting in `confirmed_settings`, and tells you what else must change. |
| `AlternateDomainNames`, `WebACLId`, `DefaultRootObject`, `CloudFrontAccessLogsBucket`, `S3OriginDomainName`, `OriginAccessIdentity`, `CustomOrigin...` | `distribution.tf`. A new domain name also needs its redirect URLs in the User Pool Client. |
| `RewritePathWithTrailingSlashToIndex` | `distribution.tf`: the `origin-request` function of the default behavior. Adding it where it wasn't on yet needs a function that this module doesn't create. |
| `Version` | Not needed. Terraform sees by itself what changed. |
| `EmailAddress`, `PermissionsBoundaryPolicyArn`, `CreateCloudFrontDistribution` | Not used here |

`terraform output changes` shows what differs from the baseline. To see a complete `configuration.json`, look in the packages that the plan wrote to `.build/`.

## The CloudFormation stack

Leave the stack where it is: it owns the User Pool, the buckets and the functions. But:

- **Don't deploy or update it again.** It could put the old handlers back on the distribution, and the removed scope back on the client.
- **Don't delete it.** That deletes the resources that your site runs on. It also empties the bucket of the sample site, and removes your redirect URLs from the User Pool Client.

Protect it against both. Save this as `deny-updates.json`:

```json
{ "Statement": [{ "Effect": "Deny", "Action": "Update:*", "Principal": "*", "Resource": "*" }] }
```

```sh
aws cloudformation set-stack-policy --stack-name <stack> --region <region> --stack-policy-body file://deny-updates.json
aws cloudformation update-termination-protection --stack-name <stack> --region <region> --enable-termination-protection
```

If the stack is in another region than us-east-1, there is a second one with the same name in us-east-1, which holds the handlers. Protect that one too.

## In a pipeline

`live/` and the built handlers aren't in version control, so a pipeline has to get them first:

```sh
npm ci && npx webpack
node terraform/existing-environment/pull.mjs --dir terraform/environments/production
```

Without `--refresh`, this downloads exactly the versions in `baseline.json` and checks their hash. Plan files, `.build/` and `live/` have secrets: don't keep them as public artifacts.

## Permissions

| For | Actions |
| --- | --- |
| `pull.mjs` | `sts:GetCallerIdentity`, `cloudfront:GetDistribution`, `cloudfront:ListTagsForResource`, `lambda:GetFunction`, `lambda:GetFunctionConfiguration` |
| Plan | The same, and read access to the functions (`lambda:ListVersionsByFunction`, `lambda:GetFunctionCodeSigningConfig`) |
| Plan, with a policy | `s3:GetObject` on the policy, `iam:GetRolePolicy`, `cognito-idp:DescribeUserPoolClient` |
| Apply | `lambda:UpdateFunctionCode`, `lambda:UpdateFunctionConfiguration`, `lambda:PublishVersion`, `lambda:EnableReplication*`, `cloudfront:UpdateDistribution` |
| Apply, with a policy | `iam:PutRolePolicy`, and `iam:DeleteRolePolicy` for a rollback |

Terraform may ask for a few more read permissions, depending on the version of the AWS provider. A plan shows that right away, before anything changes.

## Limits

- The distribution must use one version of each handler. `pull.mjs` refuses if behaviors use different versions.
- CloudFront settings that the Terraform provider doesn't know yet can be reset by an apply. Use a recent provider, and compare the distribution after the first apply (step 4).
- Function settings such as memory, timeout and tags stay as they are. Terraform ignores them.
