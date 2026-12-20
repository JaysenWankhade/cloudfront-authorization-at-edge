# SPDX-License-Identifier: MIT-0

# Tests for the module, with mocked providers, so no AWS account is needed:
#
#   npm ci && npx webpack        # in the root of the repository: the Lambda@Edge bundles must exist
#   cd terraform/existing-environment/module && terraform init && terraform test
#
# fixtures/ has environments as pull.mjs writes them: one before version 2.1.0, one after 2.1.3, and one without live/.

mock_provider "aws" {
  mock_resource "aws_lambda_function" {
    defaults = {
      qualified_arn = "arn:aws:lambda:us-east-1:111111111111:function:updated:3"
    }
  }
  mock_data "aws_s3_object" {
    defaults = {
      body_base64 = "eyAiZm9ybWF0VmVyc2lvbiI6IDEgfQ==" # { "formatVersion": 1 }
    }
  }
  mock_data "aws_cognito_user_pool_client" {
    defaults = {
      allowed_oauth_scopes = ["openid", "email"]
    }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{}"
    }
  }
}

mock_provider "http" {
  mock_data "http" {
    defaults = {
      status_code   = 200
      response_body = "{\"keys\":[{\"kid\":\"fetched\"}]}"
    }
  }
}

variables {
  environment_dir = "./tests/fixtures/version-2.0"
}

run "without_changes_nothing_is_managed" {
  command = plan

  assert {
    condition     = length(output.import_ids) == 0 && length(aws_lambda_function.handler) == 0 && length(aws_iam_role_policy.authorization_policy) == 0
    error_message = "Without changes, Terraform must leave all functions alone"
  }
  assert {
    condition     = output.function_arns.check_auth == "arn:aws:lambda:us-east-1:111111111111:function:my-sites-CheckAuthHandler-ABC:2"
    error_message = "Without changes, CloudFront must keep the live version"
  }
}

run "changing_a_setting_keeps_the_live_code" {
  variables {
    configuration_changes = {
      httpHeaders       = { "x-frame-options" = "SAMEORIGIN", "Referrer-Policy" = null }
      additionalCookies = { theme = "dark" }
    }
  }

  assert {
    condition     = toset(keys(output.import_ids)) == toset(["check_auth", "parse_auth", "refresh_auth", "sign_out", "http_headers"])
    error_message = "Only the handlers that use the setting must be updated"
  }
  assert {
    condition     = output.function_arns.check_auth == "arn:aws:lambda:us-east-1:111111111111:function:updated:3" && endswith(output.function_arns.trailing_slash, "TrailingSlashHandler-ABC:2")
    error_message = "CloudFront must use the new version of updated handlers, and the live version of others"
  }
  assert {
    condition     = output.configuration.http_headers == { httpHeaders = { "x-frame-options" = "SAMEORIGIN" }, logLevel = "none" }
    error_message = "Headers must be changed one by one, whatever their case, and other settings must not be added"
  }
  assert {
    condition     = output.configuration.check_auth.additionalCookies.theme == "dark" && !contains(keys(output.configuration.check_auth), "jwks")
    error_message = "check-auth must get the change, and nothing that only the new code needs"
  }
  assert {
    condition     = alltrue([for f in aws_lambda_function.handler : f.runtime == "nodejs14.x" && f.skip_destroy && f.publish])
    error_message = "The runtime must stay, and Terraform may never delete a function"
  }
}

run "new_code_gets_the_settings_that_version_2_0_lacks" {
  command = plan

  variables {
    update_code               = true
    allow_all_signed_in_users = true
  }

  assert {
    condition     = length(output.import_ids) == 6 && alltrue([for f in aws_lambda_function.handler : f.runtime == "nodejs24.x"])
    error_message = "All handlers must get the new code and runtime"
  }
  assert {
    condition = alltrue([for h in ["check_auth", "parse_auth", "refresh_auth", "sign_out"] : (
      output.configuration[h].jwks.keys[0].kid == "fetched" && output.configuration[h].signOutUrl == "/signout" && output.configuration[h].cookieDomainFromHost
    )])
    error_message = "The authentication handlers must get jwks, signOutUrl and cookieDomainFromHost"
  }
  assert {
    condition     = output.configuration.sign_out.cookieSettings.refreshToken == "Path=/; Secure; HttpOnly; SameSite=Lax" && output.configuration.sign_out.cookieSettings.idToken == null
    error_message = "The refresh token cookie must keep its path, or signing out doesn't remove the one that browsers have"
  }
  assert {
    condition     = output.configuration.check_auth.nonceSigningSecret == "example-nonce-secret" && output.configuration.trailing_slash == { logLevel = "none" }
    error_message = "All other settings must keep their live value"
  }
}

run "your_own_cookie_settings_win" {
  command = plan

  variables {
    update_code               = true
    allow_all_signed_in_users = true
    configuration_changes     = { cookieSettings = { refreshToken = "Path=/mine; Secure", idToken = "Path=/; Secure" } }
  }

  assert {
    condition = output.configuration.check_auth.cookieSettings == {
      idToken = "Path=/; Secure", accessToken = null, refreshToken = "Path=/mine; Secure", nonce = null
    }
    error_message = "configuration_changes must win from what the module adds"
  }
}

run "new_code_leaves_settings_of_version_2_1_alone" {
  command = plan

  variables {
    environment_dir           = "./tests/fixtures/version-2.1"
    update_code               = true
    allow_all_signed_in_users = true
  }

  assert {
    condition     = length(data.http.jwks) == 0 && alltrue([for settings in output.changes : length(settings.settings) == 0])
    error_message = "A live configuration.json that is complete must not change"
  }
}

run "authorization_policy" {
  command = plan

  variables {
    update_code           = true
    configuration_changes = { oauthScopes = ["openid", "email"] }
    authorization_policy  = { bucket = "existing-bucket", region = "ap-south-1" }
  }

  assert {
    condition = output.configuration.check_auth.authorizationPolicy == {
      bucket = "existing-bucket", key = "auth-at-edge/authorization-policy.json", region = "ap-south-1", refreshSeconds = 60, maxAgeSeconds = 600
    }
    error_message = "check-auth must know where the policy is"
  }
  assert {
    condition     = !contains(keys(output.configuration.parse_auth), "authorizationPolicy") && length(aws_iam_role_policy.authorization_policy) == 1
    error_message = "Only check-auth needs the policy, and its role must be allowed to read it"
  }
}

run "rollback_ignores_everything_else" {
  command = plan

  variables {
    rollback              = true
    update_code           = true
    runtime               = "nodejs24.x"
    configuration_changes = { logLevel = "error" }
    authorization_policy  = { bucket = "existing-bucket", region = "ap-south-1" }
  }

  assert {
    condition     = length(output.import_ids) == 0 && alltrue([for arn in output.function_arns : endswith(arn, ":2")])
    error_message = "A rollback must point CloudFront to all live versions"
  }
  assert {
    condition     = length(data.aws_s3_object.authorization_policy) == 0 && length(data.http.jwks) == 0
    error_message = "A rollback may not depend on anything that could be broken"
  }
}

run "refuses_new_code_without_access_rules" {
  command = plan

  variables {
    update_code = true
  }

  expect_failures = [var.update_code]
}

run "refuses_a_policy_that_the_live_code_ignores" {
  command = plan

  variables {
    configuration_changes = { oauthScopes = ["openid", "email"] }
    authorization_policy  = { bucket = "existing-bucket", region = "ap-south-1" }
  }

  expect_failures = [var.update_code]
}

run "refuses_a_policy_with_the_self_service_scope" {
  command = plan

  variables {
    update_code          = true
    authorization_policy = { bucket = "existing-bucket", region = "ap-south-1" }
  }

  expect_failures = [var.authorization_policy]
}

run "warns_if_the_client_still_allows_the_self_service_scope" {
  command = plan

  variables {
    update_code           = true
    configuration_changes = { oauthScopes = ["openid", "email"] }
    authorization_policy  = { bucket = "existing-bucket", region = "ap-south-1" }
  }

  override_data {
    target = data.aws_cognito_user_pool_client.this
    values = {
      allowed_oauth_scopes = ["openid", "aws.cognito.signin.user.admin"]
    }
  }

  expect_failures = [check.user_pool_client_scopes]
}

run "refuses_an_invalid_policy" {
  command = plan

  variables {
    update_code           = true
    configuration_changes = { oauthScopes = ["openid", "email"] }
    authorization_policy  = { bucket = "existing-bucket", region = "ap-south-1" }
  }

  override_data {
    target = data.aws_s3_object.authorization_policy
    values = {
      body_base64 = "bm90IGpzb24="
    }
  }

  expect_failures = [data.aws_s3_object.authorization_policy]
}

run "refuses_linked_settings_until_confirmed" {
  command = plan

  variables {
    configuration_changes = { redirectPathSignIn = "/callback" }
  }

  expect_failures = [var.confirmed_settings]
}

run "accepts_confirmed_settings" {
  command = plan

  variables {
    configuration_changes = { redirectPathSignIn = "/callback" }
    confirmed_settings    = ["redirectPathSignIn"]
  }

  assert {
    condition     = output.configuration.parse_auth.redirectPathSignIn == "/callback" && !contains(keys(output.import_ids), "http_headers")
    error_message = "The authentication handlers must get the new path"
  }
}

run "refuses_an_environment_without_the_live_code" {
  command = plan

  variables {
    environment_dir = "./tests/fixtures/not-downloaded"
  }

  expect_failures = [var.environment_dir]
}

run "rolls_back_without_the_live_code" {
  command = plan

  variables {
    environment_dir      = "./tests/fixtures/not-downloaded"
    rollback             = true
    update_code          = true
    authorization_policy = { bucket = "existing-bucket", region = "ap-south-1" }
  }

  assert {
    condition     = endswith(output.function_arns.check_auth, "CheckAuthHandler-ABC:2") && length(output.import_ids) == 0
    error_message = "In an emergency, baseline.json must be enough"
  }
}

run "refuses_a_directory_without_baseline" {
  command = plan

  variables {
    environment_dir = "./tests/fixtures"
    rollback        = true
  }

  expect_failures = [var.environment_dir]
}
