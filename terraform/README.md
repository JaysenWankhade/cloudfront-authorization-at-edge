# CloudFront authorization@edge – Terraform

This directory contains a Terraform module that deploys the same solution as the SAM template [`../template.yaml`](../template.yaml):
a Cognito User Pool with hosted UI, a private S3 bucket with a static site, a CloudFront distribution, and the Lambda@Edge functions that protect it.
Static site mode is the default here. Set `enable_spa_mode = true` for SPA mode and the sample React app.

It uses the same Lambda@Edge functions, from [`../src/lambda-edge`](../src/lambda-edge). One feature is only available here: an [authorization policy](#authorization-policy) that decides which user may open which site. It is off by default.

## Prerequisites

- [Terraform](https://developer.hashicorp.com/terraform/install) 1.9 or later. The AWS provider must be 6.x.
- [Node.js](https://nodejs.org/en/download/) and npm, to build the Lambda@Edge functions and, in SPA mode, the sample React app.
- AWS credentials for the target account, found through the standard credential chain (environment variables, `AWS_PROFILE`, SSO, ...).

Unlike the SAM deployment, no Unix-like shell and no SAM deployment bucket are needed: this also works from PowerShell or cmd on Windows.

## Deploy

```sh
# 1. In the root of the repository: install dependencies and build the Lambda functions (webpack)
npm ci
npx webpack          # or: npm run build (needs a Unix-like shell)

# 2. Deploy
cd terraform/examples/complete
cp terraform.tfvars.example terraform.tfvars   # adjust region, name, email_address
terraform init
terraform apply
```

`terraform apply` prints the `website_url`. If you provided `email_address`, a temporary password is emailed to you.

Run the build (step 1) again after changing any code under `src/lambda-edge`. The next `terraform apply` then publishes new Lambda@Edge versions.

## Layout

| Path | Contents |
| --- | --- |
| `*.tf` | The module. Use it from your own configuration with `source = "<path to this directory>"`. |
| `helpers/user-pool-client-update/index.mjs` | Small Lambda function that registers the redirect URLs with the User Pool Client (see below why). |
| `sample-static-site/` | The sample static site for static site mode (the default). `index.html.tftpl` is a template. |
| `authorization-policy.example.json` | Example [authorization policy](#authorization-policy). |
| `scripts/validate-authorization-policy.mjs` | Checks an authorization policy before you upload it. |
| `scripts/manage-access.mjs` | [Gives or denies people access](#give-or-deny-people-access) by changing the policy in S3. Can be built into one file to share. |
| `scripts/migrate-to-authorization-policy.mjs` | [Creates an authorization policy](#migrate-cognito-groups-and-hard-coded-rules) from Cognito groups and the rules in an older check-auth. |
| `scripts/deploy-react-app.mjs` | Builds the sample React app with the User Pool details and uploads it to S3 (SPA mode). |
| `existing-environment/` | Tools and a module to [update an environment that is already live](./existing-environment/README.md), without recreating it. |
| `examples/complete` | The full solution, the equivalent of `sam deploy`. |
| `examples/existing-user-pool` | Bring your own User Pool and Client (equivalent of `reuse-with-existing-user-pool.yaml`). |
| `examples/auth-only` | Only the auth functions, wired into your own CloudFront distribution (equivalent of `reuse-auth-only.yaml`). |
| `tests/` | `terraform test` suite with mocked providers. |

The module needs only the default `aws` provider. It deploys the Lambda@Edge functions to us-east-1 itself, through the per-resource `region` argument of AWS provider 6.x, whichever region the provider is configured for.

## How the CloudFormation custom resources map to Terraform

The SAM template needed nine Lambda-backed custom resources. Eight of them are now native Terraform. One small Lambda function remains.

| CloudFormation custom resource | Terraform |
| --- | --- |
| `UsEast1Deployment`: copies the functions to a second stack in us-east-1 | `aws_lambda_function` with `region = "us-east-1"` |
| `LambdaCodeUpdate` (×6): adds `configuration.json` to each function and publishes a version | `archive_file` builds the package from `bundle.js` and `configuration.json`. `publish = true` publishes a version |
| `FetchedJwks`: downloads the User Pool's JWKS | `data "http"` |
| `NonceSigningSecret`: random secret | `random_password` |
| `UserPoolDomainLookup`: finds the hosted UI domain | Derived from `aws_cognito_user_pool_domain`, or `data "aws_cognito_user_pool"` for a pre-existing pool |
| `ClientSecretRetrieval`: reads the client secret | `aws_cognito_user_pool_client.client_secret`, or `data "aws_cognito_user_pool_client"` for a pre-existing client |
| `StaticSite`: uploads the sample static site | `aws_s3_object`, rendering `*.tftpl` templates with `templatefile` |
| `ReactApp`: builds the sample React app in Lambda and uploads it | `terraform_data` with a `local-exec` provisioner running `scripts/deploy-react-app.mjs` |
| `UserPoolClientUpdate`: adds the redirect URLs to the User Pool Client | `aws_lambda_invocation` (lifecycle scope CRUD) of `helpers/user-pool-client-update` |

**Why the User Pool Client update still uses Lambda.** The redirect URLs contain the CloudFront domain name. The distribution needs the Lambda@Edge versions, and their configuration contains the client ID. Setting the URLs on the client resource would therefore be a dependency cycle. So, as in the SAM template, the client starts with a placeholder URL and Terraform ignores changes to its URLs. The helper then sets the real URLs and removes them again on destroy. Running it in AWS means it uses Terraform's own credentials, and it also works for a pre-existing client in the same account. It uses the AWS SDK that the Lambda Node.js runtime includes, so it needs no build step.

## Inputs

Every CloudFormation parameter has a Terraform variable with the snake_case version of its name, for example `EnableSPAMode` became `enable_spa_mode`. See [`variables.tf`](./variables.tf). These ones changed:

| CloudFormation parameter | Terraform variable |
| --- | --- |
| Stack name, `ResourceSuffix` | `name`: prefix for all named resources. Use a distinct value per deployment. |
| `EnableSPAMode` (default `"true"`) | `enable_spa_mode`, default `false`: static site mode. |
| `RewritePathWithTrailingSlashToIndex` (default `"false"`) | `rewrite_path_with_trailing_slash_to_index`, on by default in static site mode. See [Folder URLs](#folder-urls). |
| `Version` | Removed. Terraform detects code and configuration changes itself and then publishes new Lambda@Edge versions. |
| `CookieSettings`, `HttpHeaders`, `AdditionalCookies` (JSON strings) | Maps, e.g. `cookie_settings = { idToken = "Path=/; Secure; HttpOnly" }`. Leave out cookie types to use the defaults. |
| `OAuthScopes`, `Aliases` (comma-delimited) | Lists of strings. With an [authorization policy](#authorization-policy), the default of `oauth_scopes` leaves out `aws.cognito.signin.user.admin`. |
| `"true"` / `"false"` parameters | Booleans. |

New variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `lambda_runtime` | `nodejs24.x` | Runtime of all functions. |
| `deploy_sample_app` | `true` | Upload the static site or the sample React app to the bucket that the module creates. |
| `static_site_dir` | `""` | Your own static site, uploaded in static site mode. Empty means `sample-static-site/`. See [Your own static site](#your-own-static-site-and-template-variables). |
| `static_site_template_variables` | `{}` | Variables for the static site templates (`*.tftpl`). |
| `lambda_edge_config_overrides` | `{}` | Settings to add to the Lambda@Edge `configuration.json`. See [Changing configuration.json](#changing-configurationjson). |
| `authorization_policy_bucket` | `""` | An existing bucket that holds the [authorization policy](#authorization-policy). Empty turns the feature off. |
| `authorization_policy_key` | `auth-at-edge/authorization-policy.json` | The key of the policy in that bucket. |
| `authorization_policy_bucket_region` | `""` | The bucket's region. Looked up if empty. |
| `authorization_policy_kms_key_arn` | `""` | The customer managed KMS key that encrypts the policy, if any. |
| `authorization_policy_refresh_seconds` | `60` | How often check-auth looks for a new policy. |
| `authorization_policy_max_age_seconds` | `600` | After this long without a check, a request waits for one. |
| `s3_force_destroy` | `true` | Empty the module's buckets on destroy, so `terraform destroy` succeeds. |
| `lambda_edge_skip_destroy` | `false` | Leave the Lambda@Edge functions in place on destroy (see [Destroying](#destroying)). |

The outputs match the stack outputs too, in snake_case. `parse_auth_handler`, `check_auth_handler` and the other function outputs are Lambda version ARNs, ready to use in a CloudFront distribution. The extra output `lambda_edge_configuration` (sensitive) shows the `configuration.json` of the functions.

## Authorization policy

By default, every signed-in user can open everything behind CloudFront. If you host several sites in one bucket, each in its own folder, an authorization policy decides who may open which one. It is a JSON document in an S3 bucket that you already have. check-auth keeps a copy in memory, so a rule change needs no deployment, and a request doesn't wait for S3.

### Turn it on

1. Copy [`authorization-policy.example.json`](./authorization-policy.example.json) and adjust it.
2. Check it, then upload it. Do this before `terraform apply`: without a valid policy, check-auth answers signed-in users with a 503 page.

   ```sh
   node terraform/scripts/validate-authorization-policy.mjs policy.json
   aws s3 cp policy.json s3://my-existing-bucket/auth-at-edge/authorization-policy.json
   ```

3. Point the module to it and apply:

   ```hcl
   authorization_policy_bucket = "my-existing-bucket"
   user_pool_group_name        = "" # or users outside this group are refused first
   ```

To change the rules later, repeat step 2 only, or use the script to [give or deny people access](#give-or-deny-people-access). The module never creates or changes the bucket. It gives the functions `s3:GetObject` on that one object.

### The rules

A site is a top-level folder: `/banking/...` is site `banking`. Inside a folder listed in `nestedSiteFolders`, each subfolder is a site: `/Microsites/foo/...` is site `Microsites/foo`. Site and group names are case-sensitive, emails are not.

| Setting | Default | Meaning |
| --- | --- | --- |
| `formatVersion` | required | Always `1`. |
| `users` | `{}` | Email address to list of sites. Works before the user's first sign-in. |
| `groups` | `{}` | Group name to list of sites. |
| `groupNamesAreSites` | `true` | A Cognito group with the name of a site gives access to that site. |
| `openSites` | `[]` | Sites for every signed-in user. Signing in is still needed. |
| `deprecatedSites` | `[]` | Sites that are closed for everyone. |
| `denyUsers` | `[]` | Emails, usernames or `sub`s that are refused everywhere, whatever else grants them access. |
| `nestedSiteFolders` | `[]` | Folders whose subfolders are sites. |
| `rootFilesOpen` | `true` | Files outside any folder, such as `/index.html`, are for every signed-in user. |
| `errorPages` | `{}` | Your own pages to redirect to, as `forbidden` and `deprecated`. The folder they are in becomes open to every signed-in user. Without them, check-auth shows a built-in page. |
| `idpGroupsClaim` | `custom:idp_groups` | ID token claim with the groups from your identity provider. They work like Cognito groups. If the claim isn't there, nothing happens. |
| `allowUnverifiedEmail` | `false` | Also use email addresses that Cognito hasn't verified. Federated users don't need this. |

In `users` and `groups`, `"*"` means every site, and `"Microsites/*"` every site in that folder. Keys that start with `_` are ignored, so you can use them for comments.

A policy with a mistake, such as a misspelled setting, is rejected as a whole.

### Give or deny people access

`manage-access` changes the policy in S3 for one or more people. Build it into a single file, which you can share with anyone who manages access:

```sh
npm ci
npm run build:manage-access   # creates dist/manage-access.cjs
```

That file only needs Node.js 18 or later, and the AWS credentials of the person who runs it. It contains no credentials itself.

```sh
node manage-access.cjs give --bucket my-existing-bucket --site banking kate@example.com liam@example.com
node manage-access.cjs give --bucket my-existing-bucket --global kate@example.com
node manage-access.cjs deny --bucket my-existing-bucket --site banking kate@example.com
node manage-access.cjs deny --bucket my-existing-bucket --global kate@example.com
```

| Command | In the policy |
| --- | --- |
| `give --site` | Adds the site to the person in `users`. Removes them from `denyUsers`. |
| `give --global` | The same, with `"*"`: every site. |
| `deny --site` | Removes the site from the person in `users`. |
| `deny --global` | Removes the person from `users` and adds them to `denyUsers`, so nothing else gives them access either. |

It shows the changes and asks for confirmation, unless you add `--yes`. It checks the result with the code of check-auth, and the upload fails if someone else changed the policy in the meantime. See `--help` for the other options.

- **The policy must exist already.** The script doesn't create one.
- **Groups.** `deny --site` can't take away access that comes from a group. The script warns about the groups that give access to the site. Remove the person from the group, or use `deny --global`.
- **Someone with access to every site** can't be denied one site. Use `deny --global`, then give them the sites they need.
- **Permissions.** `s3:GetObject` and `s3:PutObject` on the policy. With `s3:ListBucket` on the bucket, the script can tell a missing policy from missing permissions. If the policy is encrypted with a customer managed key, also `kms:Decrypt` and `kms:GenerateDataKey`.

### Migrate Cognito groups and hard-coded rules

If an older check-auth decides access by Cognito group and by `exceptions` and `exceptionURLs` in its source, `migrate-to-authorization-policy.mjs` turns those rules into a policy:

| Old rule | In the policy |
| --- | --- |
| Member of a Cognito group with the name of a site | The user's email in `users`, with that site |
| Member of `Global_Access` | The user's email in `users`, with `"*"` |
| `exceptions` | `users` |
| `exceptionURLs` | `openSites` |
| `DeprecatedUrls.json`, if check-auth imports it | `deprecatedSites` |

It also sets `groupNamesAreSites` to `false`: from then on, only the policy decides. Run `npm ci` in the root of the repository first. Then:

1. Create the policy as a local file and read the report. Point `--check-auth` to the source of the version that is deployed today. The one in this repository no longer has the hard-coded rules.

   ```sh
   node terraform/scripts/migrate-to-authorization-policy.mjs \
     --user-pool-id us-east-1_AbCdEfGhI \
     --check-auth /path/to/old/check-auth/index.ts \
     --bucket my-existing-bucket \
     --out policy.json
   ```

2. Shortly before you deploy the new check-auth, run it again with `--upload` instead of `--out policy.json`, to include the latest group changes.

The script decides every user and site with both the old and the new rules, and lists who would lose or gain access. If anyone would lose access, it doesn't upload, unless you add `--allow-lost-access`. The usual reason is a user without an email address, or with one that Cognito hasn't verified. It can't look up the emails in `exceptions` that are in no group. For those it only tells you how many there are.

- **Existing policy.** Its rules are kept and the migrated ones added. So someone who left a group since an earlier upload is still in the policy. The report lists such entries, for you to remove. The previous version is saved in the current directory, and the upload fails if someone else changes the policy in the meantime.
- **Rate limits.** The script makes one Cognito request at a time, 4 per second, for up to 60 users each: 10,000 group members take about 45 seconds. That stays below [Cognito's quotas](https://docs.aws.amazon.com/cognito/latest/developerguide/quotas.html), which other tools in the AWS account share: `ListGroups` allows 5 requests per second per User Pool. If Cognito throttles it anyway, it waits, tries again, and continues more slowly. Lower the pace with `--max-rps`.
- **Permissions.** `cognito-idp:ListGroups` and `cognito-idp:ListUsersInGroup` on the User Pool. With `--bucket`, also `s3:ListBucket` on the bucket and `s3:GetObject` on the policy. With `--upload`, also `s3:PutObject`.

The policy and the saved previous version contain email addresses, so think twice before you commit them.

### When changes take effect

| Change | Effective |
| --- | --- |
| New policy uploaded | After about a minute on busy sites. Lambda@Edge runs many containers, and each one looks for changes at most every `authorization_policy_refresh_seconds`, in the background. The first request after that can still get the old rules. |
| New policy, no requests for a while | On the first request after `authorization_policy_max_age_seconds`. |
| Membership of a Cognito group | When the user's ID token is renewed (by default within an hour). |
| Groups or email from the identity provider | At the user's next sign-in through the identity provider. |

If S3 can't be reached or the new policy isn't valid, check-auth keeps using the last good one. A container that has none yet refuses access (503). Set `log_level = "error"` to log such problems. They appear in CloudWatch Logs in the region closest to the viewer.

### Keep users from changing their own claims

The policy trusts the `email` claim, and `custom:idp_groups` if you use it. With the OAuth scope `aws.cognito.signin.user.admin`, signed-in users can change their own attributes through the Cognito API, and so take over someone else's access. So with a policy:

- The scope is left out of the default `oauth_scopes`, and Terraform rejects it if you add it.
- The module also removes it from the allowed scopes of the User Pool Client. If it doesn't update your client (no distribution and no `aliases`), Terraform fails as long as the client allows the scope. For a client in another AWS account it can only warn.
- check-auth only uses the email address of a native user, including one linked to an external identity, if Cognito has verified it.

Two things are up to you:

- **Other clients of the same User Pool.** A user can change their attributes through any client that allows the scope and that they can sign in to. List the allowed scopes of each client with `aws cognito-idp list-user-pool-clients` and `aws cognito-idp describe-user-pool-client`, and remove the scope where it isn't needed.
- **Existing sessions.** Tokens from before the change may keep the scope until they expire (refresh tokens: 30 days by default). To end them, run `aws cognito-idp admin-user-global-sign-out` for your users. Signing in again through the identity provider also restores an email address that was changed.

Making `email` read-only for the client is not an alternative: Cognito can then no longer fill it from your identity provider.

### The bucket

- Anyone who can write the policy controls access to your sites. Limit who can, and turn on versioning so you can go back.
- Preferably use a bucket that isn't behind CloudFront. If it is, check-auth refuses requests for the policy, provided that the origin has no origin path.
- For a bucket in another AWS account, set `authorization_policy_bucket_region`, and allow the role `<name>-lambda-edge` to `s3:GetObject` in the bucket policy.

## Your own static site and template variables

In static site mode the module uploads `static_site_dir`, or the sample site if you leave it empty. Files whose name ends in `.tftpl` are [Terraform templates](https://developer.hashicorp.com/terraform/language/functions/templatefile). They are rendered and uploaded without the suffix, so `index.html.tftpl` becomes `index.html`. All other files are uploaded unchanged, even if they contain `${...}`.

```hcl
module "auth_at_edge" {
  source = "<path to this directory>"

  static_site_dir = "${path.module}/site"
  static_site_template_variables = {
    site_title = "Intranet"
  }
}
```

```html
<!-- site/index.html.tftpl -->
<title>${site_title}</title>
<a href="${sign_out_url}">Sign out</a>
```

Besides your own variables, every template can use `sign_out_url`, `cognito_auth_domain`, `user_pool_id` and `client_id`. A template that uses a variable that isn't defined fails the plan. Values are inserted without HTML escaping. To write a literal `${`, write `$${`. Changing a template, a file, or a variable uploads the changed files on the next `terraform apply`.

## Folder URLs

In static site mode, a path that ends with a slash gets `index.html` appended: `/banking/` serves `/banking/index.html`. S3 doesn't do this by itself, and CloudFront only does it for `/` (`default_root_object`). The address in the browser stays the same. The work is done by [`rewrite-trailing-slash`](../src/lambda-edge/rewrite-trailing-slash/index.ts), the same function as in the SAM deployment, after check-auth has allowed the request.

- It is off in SPA mode and with a custom origin. Set `rewrite_path_with_trailing_slash_to_index` to `true` or `false` to choose yourself.
- A path without the slash, such as `/banking`, is not rewritten. Link to `/banking/`.
- An [authorization policy](#authorization-policy) looks at the address that the user requested, before `index.html` is appended. This matters only for the page of a nested site folder itself: to open `/Microsites/` to everyone, list `"Microsites"` in `openSites`, and also `"Microsites/index.html"` if people link to that address. Neither opens the sites inside the folder.

## Changing configuration.json

The Lambda@Edge functions read their settings from a `configuration.json` file in their deployment package. The module builds it from its inputs: `http_headers`, `cookie_settings`, `log_level`, the redirect paths, and so on. Change those inputs to change the file.

For settings without an input of their own, use `lambda_edge_config_overrides`. Its keys are merged into the `configuration.json` of the authentication functions (check-auth, parse-auth, refresh-auth, sign-out):

```hcl
lambda_edge_config_overrides = {
  nonceLength = 32   # length of the nonce (default 16)
  nonceMaxAge = 3600 # seconds (default: Max-Age of the nonce cookie, or 1 day)
  pkceLength  = 64   # 43-128 (default 43)
}

# Or keep them in a JSON file:
# lambda_edge_config_overrides = jsondecode(file("${path.module}/configuration.overrides.json"))
```

The other overridable keys are `secretAllowedCharacters`, `nonceSigningSecret` and `jwks`, plus any key that your own changes to `src/lambda-edge` read. A setting that has its own input, such as `httpHeaders` or `redirectPathSignIn`, is rejected at plan time with the name of the input to use. Several of those inputs also configure CloudFront and Cognito, so overriding only the file would break sign-in.

Each change publishes new Lambda@Edge versions on the next `terraform apply`. To see the resulting file, run `terraform output -json lambda_edge_configuration` (in your own root configuration, pass the module output through as an output first). It contains secrets.

## Differences from the SAM deployment

- **Static site mode is the default** (`enable_spa_mode = false`), where the CloudFormation template defaults to SPA mode. A pre-existing User Pool Client therefore needs a client secret, unless you set `enable_spa_mode = true`.
- **Folder URLs work by default** in static site mode, where the CloudFormation template needs `RewritePathWithTrailingSlashToIndex="true"`. See [Folder URLs](#folder-urls).
- **Resource names** derive from `name` instead of the stack name. The Cognito domain prefix is `auth-<random hex>` instead of `auth-<stack id>`.
- **The sample React app is built locally**, by the machine that runs Terraform, instead of in a Lambda function. Its upload uses the standard AWS credential chain. If your provider block sets credentials that the AWS SDK can't find, such as `profile = "..."` or `assume_role`, export them (e.g. `AWS_PROFILE`), or set `deploy_sample_app = false`.
- **Changes to the sample app** are deployed by `terraform apply`. The sources are hashed, which fixes the SAM limitation described in [issue #96](https://github.com/aws-samples/cloudfront-authorization-at-edge/issues/96).
- **The JWKS** is fetched again on every plan. If Cognito ever rotates its signing keys, the next apply publishes new Lambda@Edge versions.
- **Stricter input checks.** Inconsistent combinations are rejected at plan time: a User Pool ARN without a client ID, aliases without a certificate, both a custom and an S3 origin, or a User Pool in another account without `user_pool_auth_domain`.
- **Small CloudFront modernisations.** The distribution uses HTTP/2, and custom origins use TLSv1.2. Buckets get an explicit public access block.
- **No access logs bucket without a distribution.** With `create_cloudfront_distribution = false`, no access logs bucket is created, even if requested.

## Secrets

The deployment packages contain `configuration.json`, which holds the nonce signing secret and, in static site mode, the client secret. Terraform writes them to `.build/` next to your root configuration, which is git-ignored. The Terraform state holds the same secrets, so use a remote backend with encryption and access control, for example S3.

## Using the module with your own CloudFront distribution

Set `create_cloudfront_distribution = false`. Use the function outputs in your distribution, and pass your distribution's domain names back through `aliases`, so the module registers the redirect URLs. This passing back is not a dependency cycle for Terraform. See [`examples/auth-only`](./examples/auth-only/main.tf).

## Destroying

```sh
terraform destroy
```

As with the SAM deployment, deleting the Lambda@Edge functions fails for a few hours after the distribution is gone, while CloudFront removes the function replicas:

```
InvalidParameterValueException: Lambda was unable to delete arn:aws:lambda:us-east-1:...:function:...:1 because it is a replicated function.
```

Wait a few hours and run `terraform destroy` again. Alternatively, set `lambda_edge_skip_destroy = true` before destroying. Terraform then forgets the functions instead of deleting them, and you delete them from us-east-1 yourself later.

## Testing

`npm test`, in the root of the repository, runs the unit tests of the authorization policy, the cookies, and the scripts. They need no AWS account.

The Terraform tests cover each deployment mode with mocked AWS and HTTP providers, so they need no AWS account. Build the Lambda@Edge functions first.

```sh
cd terraform
terraform init
terraform test
```

The module for existing environments has its own tests. Run the same commands in `terraform/existing-environment/module`.

## Migrating an existing SAM stack

There are two ways:

- **Keep the environment, and update it with Terraform.** Terraform takes over the live distribution and Lambda@Edge handlers, and updates them in place. The User Pool, its users, the domain name and the buckets stay as they are. You can move to the latest code or only change settings, and go back with one command. See [Update an existing environment](./existing-environment/README.md) and its [recovery steps](./existing-environment/RECOVERY.md).
- **Build a new environment with this module.** It creates new resources, and doesn't adopt those of the stack: the User Pool, and so its users, would be new. Deploy with Terraform alongside the stack, migrate users if needed, switch DNS, and then delete the stack. To keep a User Pool, pass it in with `user_pool_arn` and `user_pool_client_id`.
