# Recovery

For environments that are updated as described in [README.md](./README.md). All commands run in the environment directory, the one with `baseline.json`, unless it says otherwise.

| What you see | Go to |
| --- | --- |
| The site is broken, or people can't sign in, after an update | [Roll back](#roll-back) |
| The same, but Terraform, its state or this repository isn't available | [Roll back without Terraform](#roll-back-without-terraform) |
| `terraform apply` ended with an error | [An apply that failed](#an-apply-that-failed) |
| Every signed-in user gets a 503 page | [503 for everyone](#503-for-everyone) |
| The right people get a 403 page | [403 for the wrong people](#403-for-the-wrong-people) |
| One person is stuck, others aren't | [One visitor is stuck](#one-visitor-is-stuck) |
| The Terraform state is gone | [The state is lost](#the-state-is-lost) |
| Someone deployed the CloudFormation stack | [CloudFormation changed something](#cloudformation-changed-something) |

## Roll back

```sh
terraform apply -var rollback=true
```

This points CloudFront back to the function versions in `baseline.json`. It ignores all other inputs in `main.tf`, so it also works if the authorization policy is missing or a setting is wrong. Of the files that aren't in version control, it needs none. After a fresh checkout, run `terraform init` first.

Before you type `yes`, look at the plan:

- `aws_cloudfront_distribution.this` is updated. Only `lambda_arn` values change.
- Functions are listed as "to destroy". That is fine: Terraform forgets them and deletes nothing (`skip_destroy = true`).

CloudFront usually needs a few minutes to deploy this everywhere. Visitors stay signed in.

**Know this before you roll back:**

- **The old access rules apply again.** The old check-auth doesn't know the authorization policy. Someone whom you blocked only in the policy can get in again.
- **The scope on the User Pool Client.** If you removed `aws.cognito.signin.user.admin` from the client, but skipped `pull.mjs --refresh` in [step 3](./README.md#step-3-stop-using-the-self-service-scope), the old handlers still request it. Add it to the client again first, in the Cognito console, or nobody can sign in.
- **Only the handlers go back.** Changes that you made in `distribution.tf` stay. To undo these, restore the file from version control and apply.

### Check that it worked

```sh
aws cloudfront get-distribution --id E1234567890ABC --query "Distribution.[Status, DistributionConfig.DefaultCacheBehavior.LambdaFunctionAssociations.Items[].LambdaFunctionARN]"
```

The status must be `Deployed`, and the ARNs must be those in `baseline.json`. Then open the site in a private browser window: sign in, open a page, and sign out.

### Stay on the old versions for now

A plain `terraform apply`, by a colleague or a pipeline, moves forward to the new versions again. To prevent that, change the default in `main.tf` and commit it:

```hcl
variable "rollback" {
  # ...
  default = true
}
```

### Go forward again

Fix the cause, set the default of `rollback` back to `false`, and then [plan, check and apply](./README.md#plan-check-and-apply).

## Roll back without Terraform

You need `baseline.json`, which has the `version_arn` of each handler, and access to the CloudFront console. Without `baseline.json`, open the functions in the Lambda console (region us-east-1), and look at **Versions**. Take the one that was published before the update that broke the site, for every handler.

1. In the CloudFront console, open the distribution, then **Behaviors**.
2. Edit each behavior that uses a handler. Under **Function associations**, replace the ARN with the one from `baseline.json`:

   | Handler in `baseline.json` | Event | Behavior |
   | --- | --- | --- |
   | `check_auth` | Viewer request | Default (*), and those in its `path_patterns` |
   | `http_headers` | Origin response | Default (*), and those in its `path_patterns` |
   | `trailing_slash` | Origin request | Default (*), and those in its `path_patterns` |
   | `parse_auth`, `refresh_auth`, `sign_out` | Viewer request | Those in their `path_patterns` |

3. Save each one, and wait until the distribution shows that it is deployed. Change all of them: with a mix of old and new handlers, people get stuck when their session is renewed.

Afterwards, set `default = true` for the variable `rollback` in `main.tf`, as [above](#stay-on-the-old-versions-for-now). Otherwise the next apply undoes your work.

Use the console rather than `aws cloudfront update-distribution`. That command replaces the whole distribution, and an older AWS CLI silently drops settings that it doesn't know. For the same reason, don't send `distribution-config.backup.json` back to AWS. It is for looking things up.

## An apply that failed

The site still runs on the versions from before, unless CloudFront itself was already being updated. Terraform updates the functions first and CloudFront last.

1. Read the error, and fix the cause. Often it is a missing permission.
2. Run `terraform plan -out=plan.tfplan` and `check.mjs` again. The plan has only the steps that weren't done yet.
3. Run `terraform apply plan.tfplan`.

If the error was about CloudFront, first [check which versions are live](#check-that-it-worked). To stop instead of continuing, [roll back](#roll-back). That is always safe, also after half an apply.

## 503 for everyone

check-auth can't read the authorization policy, or the policy isn't valid. It refuses everyone then, rather than letting everyone in.

1. Check the policy. From the root of the repository:

   ```sh
   aws s3 cp s3://my-existing-bucket/auth-at-edge/authorization-policy.json policy.json
   node terraform/scripts/validate-authorization-policy.mjs policy.json
   ```

2. If it is missing or not valid, upload a good one. With versioning on the bucket, you can restore the previous version in the S3 console. This works within about a minute, without an apply.
3. If the policy is fine, check the permissions: the role of the handlers needs the inline policy `read-authorization-policy`, and the bucket policy or the KMS key may not refuse it.

Not solved quickly? [Roll back](#roll-back).

## 403 for the wrong people

The handlers work, but the policy doesn't give these people access. Add them to the policy and upload it, as described in [Authorization policy](../README.md#authorization-policy). No apply is needed. Keep in mind that site names are case-sensitive, and that changes in Cognito groups only count after the next token renewal.

## One visitor is stuck

Let them open the sign-out path of the site, `/signout` by default, and sign in again. If that doesn't help, let them delete the cookies of the site in their browser.

## The state is lost

Restore the state file from an earlier version, if it is in a bucket with versioning.

Otherwise run `terraform plan`. The `import` blocks in `main.tf` find the distribution and the functions again, so leave these blocks in place. The plan may say "to import" and "to change", and "1 to add" for the permission to read the authorization policy, which just overwrites the same permission. It must not create anything else. `check.mjs` verifies that.

## CloudFormation changed something

Run `terraform plan`. If CloudFormation put its own versions on the distribution, the plan shows that as a change of `lambda_arn`, and applying it restores yours. Also look in the Cognito console whether the client still has your redirect URLs, and whether the scope `aws.cognito.signin.user.admin` came back. Then [protect the stack](./README.md#the-cloudformation-stack).

## What never to delete

- The function versions in `baseline.json`. Without these, there is nothing to go back to. They can't be recreated either: AWS no longer accepts new functions on `nodejs14.x`.
- `baseline.json`, and the Terraform state.
- The CloudFormation stack.
