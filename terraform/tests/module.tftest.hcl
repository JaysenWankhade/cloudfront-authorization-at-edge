# Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Tests for the conditional logic of the module (the "Conditions" of the CloudFormation template).
# The AWS and HTTP providers are mocked, so no AWS account is needed:
#
#   npm ci && npm run build      # in the root of the repository: the Lambda@Edge bundles must exist
#   cd terraform && terraform init && terraform test

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "111111111111"
    }
  }
  mock_data "aws_region" {
    defaults = {
      region = "eu-west-1"
      name   = "eu-west-1"
    }
  }
  mock_data "aws_partition" {
    defaults = {
      partition  = "aws"
      dns_suffix = "amazonaws.com"
    }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{}"
    }
  }
  mock_data "aws_cognito_user_pool" {
    defaults = {
      domain        = "existing-domain"
      custom_domain = ""
    }
  }
  mock_data "aws_cognito_user_pool_client" {
    defaults = {
      client_secret = "existing-client-secret"
    }
  }
  mock_data "aws_s3_bucket" {
    defaults = {
      bucket_region = "ap-south-1"
    }
  }
  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam::111111111111:role/example"
    }
  }
  mock_resource "aws_cognito_user_pool" {
    defaults = {
      id  = "eu-west-1_Example"
      arn = "arn:aws:cognito-idp:eu-west-1:111111111111:userpool/eu-west-1_Example"
    }
  }
  mock_resource "aws_cognito_user_pool_client" {
    defaults = {
      id            = "exampleclientid"
      client_secret = "example-client-secret"
    }
  }
  mock_resource "aws_cloudfront_distribution" {
    defaults = {
      id          = "EDFDVBD6EXAMPLE"
      arn         = "arn:aws:cloudfront::111111111111:distribution/EDFDVBD6EXAMPLE"
      domain_name = "d111111abcdef8.cloudfront.net"
    }
  }
  mock_resource "aws_lambda_function" {
    defaults = {
      arn           = "arn:aws:lambda:us-east-1:111111111111:function:example"
      qualified_arn = "arn:aws:lambda:us-east-1:111111111111:function:example:1"
    }
  }
  mock_resource "aws_lambda_invocation" {
    defaults = {
      result = "{\"RedirectUrisSignIn\":[\"https://d111111abcdef8.cloudfront.net/parseauth\"],\"RedirectUrisSignOut\":[\"https://d111111abcdef8.cloudfront.net/\"]}"
    }
  }
}

mock_provider "http" {
  mock_data "http" {
    defaults = {
      status_code   = 200
      response_body = "{\"keys\":[{\"kid\":\"example\",\"kty\":\"RSA\",\"alg\":\"RS256\",\"e\":\"AQAB\",\"n\":\"example\",\"use\":\"sig\"}]}"
    }
  }
}

variables {
  # Building the React app runs a local-exec provisioner; only enabled in runs that plan
  deploy_sample_app = false
}

run "defaults_static_site_mode" {
  command = apply

  assert {
    condition     = length(aws_cognito_user_pool.this) == 1 && length(aws_cognito_user_pool_client.this) == 1 && length(aws_cognito_user_pool_domain.this) == 1
    error_message = "A User Pool, Client and Domain should be created"
  }
  assert {
    condition     = length(aws_cognito_user.this) == 0 && length(aws_cognito_user_group.this) == 0
    error_message = "No user or group should be created by default"
  }
  assert {
    condition     = length(aws_s3_bucket.this) == 1 && length(aws_cloudfront_distribution.this) == 1 && length(aws_cloudfront_origin_access_control.this) == 1
    error_message = "A bucket, Origin Access Control and distribution should be created"
  }
  assert {
    condition     = length(aws_s3_bucket.access_logs) == 0 && length(aws_cloudfront_distribution.this[0].logging_config) == 0
    error_message = "No access logging by default"
  }
  assert {
    condition     = keys(aws_lambda_function.lambda_edge) == ["check_auth", "http_headers", "parse_auth", "refresh_auth", "sign_out", "trailing_slash"]
    error_message = "The five authentication functions and the trailing slash function should be created"
  }
  assert {
    condition     = alltrue([for f in aws_lambda_function.lambda_edge : f.region == "us-east-1" && f.publish && f.timeout == 5])
    error_message = "Lambda@Edge functions must be in us-east-1, published, with a 5 second timeout"
  }
  assert {
    condition     = aws_lambda_function.lambda_edge["check_auth"].function_name == "auth-at-edge-CheckAuthHandler"
    error_message = "Unexpected function name"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["check_auth"].source : s.content if s.filename == "configuration.json"])).mode) == "staticSiteMode"
    error_message = "The configuration should be in static site mode by default"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["parse_auth"].source : s.content if s.filename == "configuration.json"])).dropAccessTokenCookie) == false
    error_message = "The access token cookie should be kept by default"
  }
  assert {
    condition     = aws_cognito_user_pool_client.this[0].generate_secret
    error_message = "Static site mode needs a client secret"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["parse_auth"].source : s.content if s.filename == "configuration.json"])).clientSecret) == "example-client-secret"
    error_message = "The client secret of the created client should be in the configuration"
  }
  assert {
    condition     = can(regex("^auth-[0-9a-f]{16}\\.auth\\.eu-west-1\\.amazoncognito\\.com$", nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["sign_out"].source : s.content if s.filename == "configuration.json"])).cognitoAuthDomain)))
    error_message = "The auth domain should be derived from the created User Pool Domain"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["refresh_auth"].source : s.content if s.filename == "configuration.json"])).jwks.keys[0].kid) == "example"
    error_message = "The fetched JWKS should be embedded in the configuration"
  }
  assert {
    condition     = length(nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["check_auth"].source : s.content if s.filename == "configuration.json"])).nonceSigningSecret)) == 16
    error_message = "The nonce signing secret should be 16 characters"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["http_headers"].source : s.content if s.filename == "configuration.json"]))) == jsondecode(jsonencode({ httpHeaders = var.http_headers, logLevel = "none" }))
    error_message = "The HTTP headers function should only get the headers and log level"
  }
  assert {
    condition     = [for b in aws_cloudfront_distribution.this[0].ordered_cache_behavior : b.path_pattern] == ["/parseauth", "/refreshauth", "/signout"]
    error_message = "Cache behaviors should be in the same order as in the CloudFormation template"
  }
  assert {
    condition     = length(aws_cloudfront_distribution.this[0].custom_error_response) == 0
    error_message = "Static site mode should not map 404 to index.html"
  }
  assert {
    condition     = length(aws_cloudfront_distribution.this[0].default_cache_behavior[0].lambda_function_association) == 3
    error_message = "The default behavior should have the check-auth, http-headers and trailing slash functions"
  }
  assert {
    condition     = length(aws_lambda_invocation.user_pool_client_update) == 1
    error_message = "The redirect URLs should be registered with the User Pool Client"
  }
  assert {
    condition     = jsondecode(aws_lambda_invocation.user_pool_client_update[0].input).CloudFrontDistributionDomainName == "d111111abcdef8.cloudfront.net"
    error_message = "The distribution domain name should be passed to the User Pool Client update"
  }
  assert {
    condition     = output.website_url == "https://d111111abcdef8.cloudfront.net" && output.redirect_uris_sign_in == ["https://d111111abcdef8.cloudfront.net/parseauth"]
    error_message = "Unexpected outputs"
  }
  assert {
    condition     = [for a in aws_cloudfront_distribution.this[0].default_cache_behavior[0].lambda_function_association : a.lambda_arn if a.event_type == "origin-request"] == [output.trailing_slash_handler]
    error_message = "The trailing slash function should rewrite requests to the origin, after check-auth"
  }
  assert {
    condition     = nonsensitive(output.client_secret) == "example-client-secret"
    error_message = "The client secret should be output in static site mode"
  }
}

run "spa_mode" {
  command = apply

  variables {
    enable_spa_mode = true
  }

  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["check_auth"].source : s.content if s.filename == "configuration.json"])).mode) == "spaMode"
    error_message = "The configuration should be in SPA mode"
  }
  assert {
    condition     = !aws_cognito_user_pool_client.this[0].generate_secret
    error_message = "SPA mode uses no client secret"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["parse_auth"].source : s.content if s.filename == "configuration.json"])).clientSecret) == ""
    error_message = "SPA mode puts no client secret in the configuration"
  }
  assert {
    condition     = length(aws_cloudfront_distribution.this[0].custom_error_response) == 1
    error_message = "SPA mode should map 404 to index.html"
  }
  assert {
    condition     = output.client_secret == null
    error_message = "No client secret output in SPA mode"
  }
  assert {
    condition     = output.trailing_slash_handler == null && length(aws_cloudfront_distribution.this[0].default_cache_behavior[0].lambda_function_association) == 2
    error_message = "No trailing slash function by default in SPA mode"
  }
}

run "trailing_slash_opt_out" {
  command = apply

  variables {
    rewrite_path_with_trailing_slash_to_index = false
  }

  assert {
    condition     = output.trailing_slash_handler == null && length(aws_cloudfront_distribution.this[0].default_cache_behavior[0].lambda_function_association) == 2
    error_message = "Setting the variable to false should leave out the trailing slash function"
  }
}

run "trailing_slash_opt_in_for_spa_mode" {
  command = apply

  variables {
    enable_spa_mode                           = true
    rewrite_path_with_trailing_slash_to_index = true
  }

  assert {
    condition     = output.trailing_slash_handler != null && length(aws_cloudfront_distribution.this[0].default_cache_behavior[0].lambda_function_association) == 3
    error_message = "Setting the variable to true should add the trailing slash function in SPA mode too"
  }
}

run "trailing_slash_off_for_custom_origin" {
  command = apply

  variables {
    custom_origin_domain_name = "origin.example.com"
  }

  assert {
    condition     = output.trailing_slash_handler == null && length(aws_cloudfront_distribution.this[0].default_cache_behavior[0].lambda_function_association) == 2
    error_message = "No trailing slash function by default with a custom origin, which may handle folders itself"
  }
}

run "spa_mode_deploys_react_app" {
  command = plan

  variables {
    enable_spa_mode   = true
    deploy_sample_app = true
  }

  assert {
    condition     = length(terraform_data.sample_react_app) == 1 && length(aws_s3_object.static_site) == 0
    error_message = "SPA mode should deploy the React app, not the static site"
  }
}

run "static_site_mode_uploads_sample_site" {
  command = apply

  variables {
    deploy_sample_app = true
  }

  assert {
    condition     = length(terraform_data.sample_react_app) == 0 && keys(aws_s3_object.static_site) == ["index.html", "styles.css"]
    error_message = "Static site mode should upload the sample static site, with the template uploaded as index.html"
  }
  assert {
    condition     = aws_s3_object.static_site["index.html"].content_type == "text/html; charset=utf-8" && aws_s3_object.static_site["styles.css"].content_type == "text/css; charset=utf-8"
    error_message = "Unexpected content types"
  }
  assert {
    condition     = strcontains(aws_s3_object.static_site["index.html"].content, "<a href=\"/signout\">Sign out</a>") && aws_s3_object.static_site["index.html"].source == null
    error_message = "The sample page should be rendered from its template, with the sign-out URL"
  }
  assert {
    condition     = aws_s3_object.static_site["styles.css"].content == null && endswith(aws_s3_object.static_site["styles.css"].source, "sample-static-site/styles.css")
    error_message = "Files that are not templates should be uploaded as they are"
  }
  assert {
    condition     = aws_s3_object.static_site["index.html"].cache_control == "public,max-age=60,stale-while-revalidate=2592000"
    error_message = "index.html should get a short cache lifetime"
  }
  assert {
    condition     = contains(keys(aws_lambda_function.lambda_edge), "trailing_slash")
    error_message = "The trailing slash function should be created"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["trailing_slash"].source : s.content if s.filename == "configuration.json"]))) == { logLevel = "none" }
    error_message = "The trailing slash function should only get the log level"
  }
  assert {
    condition     = length(aws_cloudfront_distribution.this[0].default_cache_behavior[0].lambda_function_association) == 3
    error_message = "The default behavior should also have the trailing slash function"
  }
}

run "static_site_own_dir_and_template_variables" {
  command = apply

  variables {
    deploy_sample_app              = true
    static_site_dir                = "tests/fixtures/static-site"
    static_site_template_variables = { site_title = "Intranet" }
    sign_out_url                   = "/logout"
  }

  assert {
    condition     = keys(aws_s3_object.static_site) == ["assets/config.json", "index.html"]
    error_message = "The files of static_site_dir should be uploaded, templates without their suffix"
  }
  assert {
    condition     = trimspace(aws_s3_object.static_site["index.html"].content) == "<title>Intranet</title><a href=\"/logout\">Sign out</a>"
    error_message = "The template should be rendered with the template variables and the built-in ones"
  }
  assert {
    condition     = aws_s3_object.static_site["assets/config.json"].content == null && aws_s3_object.static_site["assets/config.json"].source == "tests/fixtures/static-site/assets/config.json"
    error_message = "A file that is not a template should be uploaded as it is, even if it contains template syntax"
  }
  assert {
    condition     = aws_s3_object.static_site["assets/config.json"].content_type == "application/json; charset=utf-8"
    error_message = "Unexpected content type"
  }
}

run "static_site_template_variables_must_be_an_object" {
  command = plan

  variables {
    static_site_template_variables = ["not", "an", "object"]
  }

  expect_failures = [var.static_site_template_variables]
}

run "drop_access_token_cookie" {
  command = apply

  variables {
    drop_access_token_cookie = true
  }

  assert {
    condition = alltrue([
      for f in ["check_auth", "parse_auth", "refresh_auth", "sign_out"] :
      nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge[f].source : s.content if s.filename == "configuration.json"])).dropAccessTokenCookie) == true
    ])
    error_message = "The setting should be in the configuration of every authentication function"
  }
}

run "lambda_edge_config_overrides" {
  command = apply

  variables {
    lambda_edge_config_overrides = {
      nonceLength   = 32
      pkceLength    = 64
      customSetting = "custom"
    }
  }

  assert {
    condition = alltrue([
      for f in ["check_auth", "parse_auth", "refresh_auth", "sign_out"] :
      nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge[f].source : s.content if s.filename == "configuration.json"])).nonceLength) == 32 &&
      nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge[f].source : s.content if s.filename == "configuration.json"])).pkceLength) == 64 &&
      nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge[f].source : s.content if s.filename == "configuration.json"])).customSetting) == "custom"
    ])
    error_message = "The overrides should be in the configuration of every authentication function"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["check_auth"].source : s.content if s.filename == "configuration.json"])).mode) == "staticSiteMode"
    error_message = "The derived settings should still be there"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["http_headers"].source : s.content if s.filename == "configuration.json"]))) == jsondecode(jsonencode({ httpHeaders = var.http_headers, logLevel = "none" }))
    error_message = "The HTTP headers function should still only get the headers and log level"
  }
  assert {
    condition     = nonsensitive(output.lambda_edge_configuration).nonceLength == 32
    error_message = "The configuration output should include the overrides"
  }
}

run "lambda_edge_config_overrides_reject_settings_with_an_input" {
  command = plan

  variables {
    lambda_edge_config_overrides = {
      nonceLength        = 32
      redirectPathSignIn = "/callback"
    }
  }

  expect_failures = [var.lambda_edge_config_overrides]
}

run "lambda_edge_config_overrides_pkce_length" {
  command = plan

  variables {
    lambda_edge_config_overrides = {
      pkceLength = 42
    }
  }

  expect_failures = [var.lambda_edge_config_overrides]
}

run "authorization_policy_off_by_default" {
  command = apply

  assert {
    condition     = length(aws_iam_role_policy.authorization_policy) == 0 && length(data.aws_s3_bucket.authorization_policy) == 0
    error_message = "Without authorization_policy_bucket, there should be no permission for it and no lookup"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["check_auth"].source : s.content if s.filename == "configuration.json"])).authorizationPolicy) == null
    error_message = "Without authorization_policy_bucket, check-auth should not apply a policy"
  }
  assert {
    condition     = contains(aws_cognito_user_pool_client.this[0].allowed_oauth_scopes, "aws.cognito.signin.user.admin")
    error_message = "Without a policy, the default scopes should be those of the CloudFormation template"
  }
}

run "authorization_policy_in_existing_bucket" {
  command = apply

  variables {
    authorization_policy_bucket = "my-existing-bucket"
  }

  assert {
    condition = alltrue([
      for scopes in [
        tolist(aws_cognito_user_pool_client.this[0].allowed_oauth_scopes),
        jsondecode(aws_lambda_invocation.user_pool_client_update[0].input).OAuthScopes,
        nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["check_auth"].source : s.content if s.filename == "configuration.json"])).oauthScopes),
        nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["parse_auth"].source : s.content if s.filename == "configuration.json"])).oauthScopes),
      ] : toset(scopes) == toset(["phone", "email", "profile", "openid"])
    ])
    error_message = "With a policy, aws.cognito.signin.user.admin should not be requested, nor allowed by the client"
  }

  assert {
    condition = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["check_auth"].source : s.content if s.filename == "configuration.json"])).authorizationPolicy) == {
      bucket         = "my-existing-bucket"
      key            = "auth-at-edge/authorization-policy.json"
      region         = "ap-south-1"
      refreshSeconds = 60
      maxAgeSeconds  = 600
    }
    error_message = "check-auth should know where the policy is, in the region of the bucket"
  }
  assert {
    condition = (
      length(data.aws_iam_policy_document.authorization_policy[0].statement) == 1 &&
      data.aws_iam_policy_document.authorization_policy[0].statement[0].actions == toset(["s3:GetObject"]) &&
      data.aws_iam_policy_document.authorization_policy[0].statement[0].resources == toset(["arn:aws:s3:::my-existing-bucket/auth-at-edge/authorization-policy.json"])
    )
    error_message = "check-auth should be able to read that one object, and nothing else"
  }
  assert {
    condition     = length(aws_iam_role_policy.authorization_policy) == 1
    error_message = "The permission should be attached to the role of the functions"
  }
  assert {
    condition     = length(aws_s3_bucket.this) == 1 && aws_s3_bucket.this[0].bucket != "my-existing-bucket"
    error_message = "No bucket should be created for the policy"
  }
}

run "authorization_policy_with_all_settings" {
  command = apply

  variables {
    authorization_policy_bucket          = "other-account-bucket"
    authorization_policy_key             = "config/rules.json"
    authorization_policy_bucket_region   = "eu-central-1"
    authorization_policy_kms_key_arn     = "arn:aws:kms:eu-central-1:222222222222:key/example"
    authorization_policy_refresh_seconds = 30
    authorization_policy_max_age_seconds = 120
    oauth_scopes                         = ["openid", "email"]
  }

  assert {
    condition = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["check_auth"].source : s.content if s.filename == "configuration.json"])).authorizationPolicy) == {
      bucket         = "other-account-bucket"
      key            = "config/rules.json"
      region         = "eu-central-1"
      refreshSeconds = 30
      maxAgeSeconds  = 120
    }
    error_message = "The settings should be in the configuration"
  }
  assert {
    condition     = length(data.aws_s3_bucket.authorization_policy) == 0
    error_message = "With a region specified, the bucket should not be looked up"
  }
  assert {
    condition = (
      length(data.aws_iam_policy_document.authorization_policy[0].statement) == 2 &&
      data.aws_iam_policy_document.authorization_policy[0].statement[1].actions == toset(["kms:Decrypt"]) &&
      data.aws_iam_policy_document.authorization_policy[0].statement[1].resources == toset(["arn:aws:kms:eu-central-1:222222222222:key/example"])
    )
    error_message = "check-auth should be able to decrypt the policy"
  }
}

run "authorization_policy_rejects_self_service_scope" {
  command = plan

  variables {
    authorization_policy_bucket = "my-existing-bucket"
    oauth_scopes                = ["openid", "email", "aws.cognito.signin.user.admin"]
  }

  expect_failures = [var.oauth_scopes]
}

run "authorization_policy_with_updated_existing_client" {
  command = apply

  variables {
    authorization_policy_bucket = "my-existing-bucket"
    user_pool_arn               = "arn:aws:cognito-idp:eu-central-1:111111111111:userpool/eu-central-1_Existing"
    user_pool_client_id         = "existingclientid"
  }

  assert {
    condition     = !contains(jsondecode(aws_lambda_invocation.user_pool_client_update[0].input).OAuthScopes, "aws.cognito.signin.user.admin")
    error_message = "The scope should be removed from the pre-existing client"
  }
  assert {
    condition     = length(data.aws_cognito_user_pool_client.unmanaged) == 0
    error_message = "The module updates this client, so its current scopes don't matter"
  }
}

run "authorization_policy_rejects_unmanaged_client_with_self_service_scope" {
  command = plan

  variables {
    authorization_policy_bucket    = "my-existing-bucket"
    create_cloudfront_distribution = false
    user_pool_arn                  = "arn:aws:cognito-idp:eu-central-1:111111111111:userpool/eu-central-1_Existing"
    user_pool_client_id            = "existingclientid"
  }

  override_data {
    target = data.aws_cognito_user_pool_client.unmanaged[0]
    values = {
      allowed_oauth_scopes = ["openid", "aws.cognito.signin.user.admin"]
    }
  }

  expect_failures = [data.aws_cognito_user_pool_client.unmanaged[0]]
}

run "authorization_policy_accepts_unmanaged_client_without_that_scope" {
  command = plan

  variables {
    authorization_policy_bucket    = "my-existing-bucket"
    create_cloudfront_distribution = false
    user_pool_arn                  = "arn:aws:cognito-idp:eu-central-1:111111111111:userpool/eu-central-1_Existing"
    user_pool_client_id            = "existingclientid"
  }

  override_data {
    target = data.aws_cognito_user_pool_client.unmanaged[0]
    values = {
      allowed_oauth_scopes = ["openid", "email"]
    }
  }

  assert {
    condition     = length(data.aws_cognito_user_pool_client.unmanaged) == 1
    error_message = "The scopes of a client that the module doesn't update should be checked"
  }
}

run "authorization_policy_warns_about_client_in_other_account" {
  command = plan

  variables {
    authorization_policy_bucket = "my-existing-bucket"
    user_pool_arn               = "arn:aws:cognito-idp:eu-central-1:222222222222:userpool/eu-central-1_Other"
    user_pool_client_id         = "otherclientid"
    user_pool_client_secret     = "other-client-secret"
    user_pool_auth_domain       = "other.auth.eu-central-1.amazoncognito.com"
  }

  expect_failures = [check.authorization_policy_client_in_other_account]
}

run "authorization_policy_rejects_invalid_settings" {
  command = plan

  variables {
    authorization_policy_bucket          = "arn:aws:s3:::my-existing-bucket"
    authorization_policy_key             = "/auth-at-edge/authorization-policy.json"
    authorization_policy_bucket_region   = "eu-west-1"
    authorization_policy_refresh_seconds = 700
  }

  expect_failures = [
    var.authorization_policy_bucket,
    var.authorization_policy_key,
    var.authorization_policy_max_age_seconds,
  ]
}

run "user_and_group" {
  command = apply

  variables {
    email_address        = "user@example.com"
    user_pool_group_name = "admins"
  }

  assert {
    condition     = length(aws_cognito_user.this) == 1 && length(aws_cognito_user_group.this) == 1 && length(aws_cognito_user_in_group.this) == 1
    error_message = "The user and group should be created, and the user added to the group"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["check_auth"].source : s.content if s.filename == "configuration.json"])).requiredGroup) == "admins"
    error_message = "The group should be required in the configuration"
  }
}

run "existing_user_pool_in_this_account" {
  command = apply

  variables {
    user_pool_arn       = "arn:aws:cognito-idp:eu-central-1:111111111111:userpool/eu-central-1_Existing"
    user_pool_client_id = "existingclient"
    email_address       = "ignored@example.com"
    enable_spa_mode     = true
  }

  assert {
    condition     = length(aws_cognito_user_pool.this) == 0 && length(aws_cognito_user_pool_client.this) == 0 && length(aws_cognito_user.this) == 0
    error_message = "No Cognito resources should be created for a pre-existing User Pool"
  }
  assert {
    condition     = length(data.aws_cognito_user_pool.existing) == 1 && data.aws_cognito_user_pool.existing[0].region == "eu-central-1"
    error_message = "The domain should be looked up in the region of the User Pool"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["check_auth"].source : s.content if s.filename == "configuration.json"])).cognitoAuthDomain) == "existing-domain.auth.eu-central-1.amazoncognito.com"
    error_message = "The looked up domain should be in the configuration"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["check_auth"].source : s.content if s.filename == "configuration.json"])).clientId) == "existingclient"
    error_message = "The pre-existing client ID should be in the configuration"
  }
  assert {
    condition     = data.http.jwks.url == "https://cognito-idp.eu-central-1.amazonaws.com/eu-central-1_Existing/.well-known/jwks.json"
    error_message = "The JWKS should be fetched from the region of the User Pool"
  }
  assert {
    condition     = length(aws_lambda_invocation.user_pool_client_update) == 1 && length(data.aws_cognito_user_pool_client.existing) == 0
    error_message = "The redirect URLs should be added to the pre-existing client; no secret lookup in SPA mode"
  }
}

run "existing_user_pool_in_this_account_static_site_mode" {
  command = apply

  variables {
    user_pool_arn       = "arn:aws:cognito-idp:eu-central-1:111111111111:userpool/eu-central-1_Existing"
    user_pool_client_id = "existingclient"
    enable_spa_mode     = false
  }

  assert {
    condition     = length(data.aws_cognito_user_pool_client.existing) == 1
    error_message = "The client secret should be looked up"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["check_auth"].source : s.content if s.filename == "configuration.json"])).clientSecret) == "existing-client-secret"
    error_message = "The looked up client secret should be in the configuration"
  }
}

run "existing_user_pool_in_other_account_requires_domain" {
  command = plan

  variables {
    user_pool_arn       = "arn:aws:cognito-idp:eu-central-1:222222222222:userpool/eu-central-1_Other"
    user_pool_client_id = "otherclient"
    enable_spa_mode     = true
  }

  expect_failures = [var.user_pool_auth_domain]
}

run "existing_user_pool_in_other_account_static_site_mode_requires_secret" {
  command = plan

  variables {
    user_pool_arn         = "arn:aws:cognito-idp:eu-central-1:222222222222:userpool/eu-central-1_Other"
    user_pool_client_id   = "otherclient"
    user_pool_auth_domain = "login.example.com"
    enable_spa_mode       = false
  }

  expect_failures = [var.user_pool_client_secret]
}

run "existing_user_pool_in_other_account" {
  command = apply

  variables {
    user_pool_arn           = "arn:aws:cognito-idp:eu-central-1:222222222222:userpool/eu-central-1_Other"
    user_pool_client_id     = "otherclient"
    user_pool_auth_domain   = "login.example.com"
    user_pool_client_secret = "other-client-secret"
    enable_spa_mode         = false
  }

  assert {
    condition     = length(data.aws_cognito_user_pool.existing) == 0 && length(data.aws_cognito_user_pool_client.existing) == 0
    error_message = "Nothing can be looked up in another account"
  }
  assert {
    condition     = length(aws_lambda_invocation.user_pool_client_update) == 0 && length(aws_lambda_function.user_pool_client_update) == 0
    error_message = "A client in another account cannot be updated"
  }
  assert {
    condition     = nonsensitive(jsondecode(one([for s in data.archive_file.lambda_edge["check_auth"].source : s.content if s.filename == "configuration.json"])).clientSecret) == "other-client-secret"
    error_message = "The provided client secret should be in the configuration"
  }
}

run "user_pool_arn_requires_client_id" {
  command = plan

  variables {
    user_pool_arn = "arn:aws:cognito-idp:eu-central-1:111111111111:userpool/eu-central-1_Existing"
  }

  expect_failures = [var.user_pool_client_id]
}

run "lambda_edge_only" {
  command = apply

  variables {
    create_cloudfront_distribution = false
  }

  assert {
    condition     = length(aws_cloudfront_distribution.this) == 0 && length(aws_s3_bucket.this) == 0 && length(aws_cloudfront_origin_access_control.this) == 0
    error_message = "No distribution or bucket should be created"
  }
  assert {
    condition     = length(aws_lambda_invocation.user_pool_client_update) == 0
    error_message = "Without distribution and aliases, there are no redirect URLs to register"
  }
  assert {
    condition     = output.website_url == null && output.check_auth_handler != null
    error_message = "Unexpected outputs"
  }
}

run "lambda_edge_only_with_redirect_domains" {
  command = apply

  variables {
    create_cloudfront_distribution = false
    aliases                        = ["d222222abcdef8.cloudfront.net"]
  }

  assert {
    condition     = length(aws_lambda_invocation.user_pool_client_update) == 1
    error_message = "The aliases should be registered as redirect domains"
  }
  assert {
    condition = (
      jsondecode(aws_lambda_invocation.user_pool_client_update[0].input).CloudFrontDistributionDomainName == "" &&
      jsondecode(aws_lambda_invocation.user_pool_client_update[0].input).AlternateDomainNames == ["d222222abcdef8.cloudfront.net"]
    )
    error_message = "Unexpected input for the User Pool Client update"
  }
}

run "custom_origin" {
  command = apply

  variables {
    custom_origin_domain_name  = "origin.example.com"
    custom_origin_header_name  = "X-Origin-Verify"
    custom_origin_header_value = "secret"
  }

  assert {
    condition     = length(aws_s3_bucket.this) == 0 && length(aws_cloudfront_origin_access_control.this) == 0 && length(terraform_data.sample_react_app) == 0
    error_message = "No bucket, Origin Access Control or sample app for a custom origin"
  }
  assert {
    condition = anytrue([
      for o in aws_cloudfront_distribution.this[0].origin :
      o.origin_id == "protected-origin" && o.domain_name == "origin.example.com" && length(o.custom_origin_config) == 1 && length(o.custom_header) == 1
    ])
    error_message = "The custom origin should be configured, with the custom header"
  }
}

run "existing_s3_origin" {
  command = apply

  variables {
    s3_origin_domain_name = "my-bucket.s3.eu-west-1.amazonaws.com"
  }

  assert {
    condition     = length(aws_s3_bucket.this) == 0 && length(aws_cloudfront_origin_access_control.this) == 1
    error_message = "An Origin Access Control, but no bucket, should be created for an existing S3 origin"
  }
}

run "access_logs_bucket" {
  command = apply

  variables {
    create_cloudfront_access_logs_bucket = true
  }

  assert {
    condition     = length(aws_s3_bucket.access_logs) == 1 && length(aws_cloudfront_distribution.this[0].logging_config) == 1
    error_message = "An access logs bucket should be created and used"
  }
}

run "aliases_require_certificate" {
  command = plan

  variables {
    aliases = ["www.example.com"]
  }

  expect_failures = [var.acm_certificate_arn]
}

run "aliases" {
  command = apply

  variables {
    aliases             = ["www.example.com"]
    acm_certificate_arn = "arn:aws:acm:us-east-1:111111111111:certificate/example"
  }

  assert {
    condition     = aws_cloudfront_distribution.this[0].aliases == toset(["www.example.com"]) && aws_cloudfront_distribution.this[0].viewer_certificate[0].ssl_support_method == "sni-only"
    error_message = "The aliases and certificate should be configured"
  }
  assert {
    condition     = jsondecode(aws_lambda_invocation.user_pool_client_update[0].input).AlternateDomainNames == ["www.example.com"]
    error_message = "The aliases should be registered as redirect domains"
  }
}

run "example_auth_only_has_no_dependency_cycle" {
  command = plan

  module {
    source = "./examples/auth-only"
  }
}

run "example_complete_plans" {
  command = plan

  module {
    source = "./examples/complete"
  }
}
