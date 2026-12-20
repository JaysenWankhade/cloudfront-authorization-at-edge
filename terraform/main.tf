# Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition
  region     = data.aws_region.current.region

  # Location of the Lambda sources in this repository. The Lambda@Edge bundles are produced by "npm run build".
  repo_root_dir       = "${path.module}/.."
  lambda_edge_src_dir = "${local.repo_root_dir}/src/lambda-edge"

  # Local scratch directory for the deployment packages. They contain secrets (configuration.json), keep them out of version control.
  build_dir = "${path.root}/.build/${var.name}"

  # -------------------------------------------------------------------------------------------------------------------
  # Conditions. The comments name the corresponding condition in the CloudFormation template.
  # -------------------------------------------------------------------------------------------------------------------

  # CreateUserPoolAndClient
  create_user_pool = var.user_pool_arn == ""
  # CreateUser
  create_user = local.create_user_pool && var.email_address != ""
  # CreateUserPoolGroup
  create_user_pool_group = local.create_user_pool && var.user_pool_group_name != ""
  # AttachUserToPoolGroup
  attach_user_to_group = local.create_user && local.create_user_pool_group
  # NoExistingUserPoolProvidedOrExistingUserPoolIsInThisAccount
  user_pool_in_this_account = local.create_user_pool || try(split(":", var.user_pool_arn)[4], "") == local.account_id
  # UpdateUserPoolClient
  update_user_pool_client = (var.create_cloudfront_distribution || length(var.aliases) > 0) && local.user_pool_in_this_account
  # LookupAuthDomain (for a pre-existing User Pool; for a new one the domain is known)
  lookup_auth_domain = !local.create_user_pool && local.user_pool_in_this_account && var.user_pool_auth_domain == ""
  # LookupClientSecret (for a pre-existing User Pool Client; for a new one the secret is known)
  lookup_client_secret = !var.enable_spa_mode && !local.create_user_pool && local.user_pool_in_this_account && var.user_pool_client_secret == ""
  # CreateS3Bucket
  create_s3_bucket = var.create_cloudfront_distribution && var.custom_origin_domain_name == "" && var.s3_origin_domain_name == ""
  # UseS3Origin
  use_s3_origin = var.create_cloudfront_distribution && var.custom_origin_domain_name == ""
  # CustomOriginHeaderProvided
  custom_origin_header = var.custom_origin_header_name != "" && var.custom_origin_header_value != ""
  # CreateCloudFrontAccessLogsBucket
  create_access_logs_bucket = var.create_cloudfront_distribution && var.create_cloudfront_access_logs_bucket && var.cloudfront_access_logs_bucket == ""
  # RewritePathWithTrailingSlashToIndex. A custom origin may have its own way to handle folders, so there it is opt-in.
  rewrite_trailing_slash = (
    var.rewrite_path_with_trailing_slash_to_index != null
    ? var.rewrite_path_with_trailing_slash_to_index
    : !var.enable_spa_mode && var.custom_origin_domain_name == ""
  )
  # CreateSampleReactApp
  deploy_sample_react_app = local.create_s3_bucket && var.enable_spa_mode && var.deploy_sample_app
  # CreateSampleStaticSite
  deploy_sample_static_site = local.create_s3_bucket && !var.enable_spa_mode && var.deploy_sample_app
  # No CloudFormation counterpart: let check-auth apply the authorization policy in an existing S3 bucket
  use_authorization_policy = var.authorization_policy_bucket != ""

  # With this scope, users can change their own attributes (UpdateUserAttributes), and so the claims that the
  # authorization policy goes by: email, and the groups from the identity provider. It is never used with a policy.
  self_service_scope = "aws.cognito.signin.user.admin"
  oauth_scopes = var.oauth_scopes != null ? var.oauth_scopes : concat(
    ["phone", "email", "profile", "openid"],
    local.use_authorization_policy ? [] : [local.self_service_scope],
  )
  # A pre-existing client that this module doesn't update: its allowed scopes are not under our control
  unmanaged_user_pool_client = !local.create_user_pool && !local.update_user_pool_client

  # -------------------------------------------------------------------------------------------------------------------
  # Cognito User Pool details: either from the resources created here, or from the pre-existing User Pool
  # -------------------------------------------------------------------------------------------------------------------

  user_pool_arn       = local.create_user_pool ? aws_cognito_user_pool.this[0].arn : var.user_pool_arn
  user_pool_id        = local.create_user_pool ? aws_cognito_user_pool.this[0].id : split("/", var.user_pool_arn)[1]
  user_pool_region    = local.create_user_pool ? local.region : split(":", var.user_pool_arn)[3]
  user_pool_client_id = local.create_user_pool ? aws_cognito_user_pool_client.this[0].id : var.user_pool_client_id

  # Replaces custom resource UserPoolDomainLookup
  cognito_auth_domain = (
    var.user_pool_auth_domain != "" ? var.user_pool_auth_domain :
    local.create_user_pool ? "${aws_cognito_user_pool_domain.this[0].domain}.auth.${local.user_pool_region}.amazoncognito.com" :
    local.lookup_auth_domain ? (
      try(length(data.aws_cognito_user_pool.existing[0].custom_domain) > 0, false)
      ? data.aws_cognito_user_pool.existing[0].custom_domain
      : "${data.aws_cognito_user_pool.existing[0].domain}.auth.${local.user_pool_region}.amazoncognito.com"
    ) : ""
  )

  # Replaces custom resource ClientSecretRetrieval. Only static site mode uses a client secret.
  client_secret = var.enable_spa_mode ? "" : (
    var.user_pool_client_secret != "" ? var.user_pool_client_secret :
    local.create_user_pool ? aws_cognito_user_pool_client.this[0].client_secret :
    local.lookup_client_secret ? data.aws_cognito_user_pool_client.existing[0].client_secret : ""
  )

  # -------------------------------------------------------------------------------------------------------------------
  # Lambda@Edge configuration. Lambda@Edge does not support environment variables, so the functions read their
  # configuration from a configuration.json file next to bundle.js (see src/lambda-edge/shared/shared.ts).
  # The CloudFormation template injected that file with custom resource LambdaCodeUpdate; here it is simply
  # added to the deployment package.
  # -------------------------------------------------------------------------------------------------------------------

  # The configuration.json settings that are derived from an input variable, and that input. These can't be set
  # through var.lambda_edge_config_overrides, so each setting has one source, and CloudFront and Cognito stay in step.
  lambda_edge_config_inputs = {
    userPoolArn             = "user_pool_arn"
    clientId                = "user_pool_client_id"
    clientSecret            = "user_pool_client_secret"
    oauthScopes             = "oauth_scopes"
    cognitoAuthDomain       = "user_pool_auth_domain"
    redirectPathSignIn      = "redirect_path_sign_in"
    redirectPathSignOut     = "redirect_path_sign_out"
    signOutUrl              = "sign_out_url"
    redirectPathAuthRefresh = "redirect_path_auth_refresh"
    cookieSettings          = "cookie_settings"
    dropAccessTokenCookie   = "drop_access_token_cookie"
    mode                    = "enable_spa_mode"
    httpHeaders             = "http_headers"
    logLevel                = "log_level"
    cookieCompatibility     = "cookie_compatibility"
    additionalCookies       = "additional_cookies"
    requiredGroup           = "user_pool_group_name"
    authorizationPolicy     = "authorization_policy_bucket"
  }

  lambda_edge_config_complete = merge({
    userPoolArn             = local.user_pool_arn
    jwks                    = jsondecode(data.http.jwks.response_body)
    clientId                = local.user_pool_client_id
    clientSecret            = local.client_secret
    oauthScopes             = local.oauth_scopes
    cognitoAuthDomain       = local.cognito_auth_domain
    redirectPathSignIn      = var.redirect_path_sign_in
    redirectPathSignOut     = var.redirect_path_sign_out
    signOutUrl              = var.sign_out_url
    redirectPathAuthRefresh = var.redirect_path_auth_refresh
    cookieSettings          = var.cookie_settings
    dropAccessTokenCookie   = var.drop_access_token_cookie
    mode                    = var.enable_spa_mode ? "spaMode" : "staticSiteMode"
    httpHeaders             = var.http_headers
    logLevel                = var.log_level
    nonceSigningSecret      = random_password.nonce_signing_secret.result
    cookieCompatibility     = var.cookie_compatibility
    additionalCookies       = var.additional_cookies
    requiredGroup           = var.user_pool_group_name
    # Where check-auth finds the policy, not the policy itself: changing the rules must not need a deployment
    authorizationPolicy = local.use_authorization_policy ? {
      bucket         = var.authorization_policy_bucket
      key            = var.authorization_policy_key
      region         = var.authorization_policy_bucket_region != "" ? var.authorization_policy_bucket_region : data.aws_s3_bucket.authorization_policy[0].bucket_region
      refreshSeconds = var.authorization_policy_refresh_seconds
      maxAgeSeconds  = var.authorization_policy_max_age_seconds
    } : null
  }, var.lambda_edge_config_overrides)

  # The http-headers and trailing-slash functions only read these settings. They can't be overridden (see above).
  lambda_edge_configs = {
    complete = jsonencode(local.lambda_edge_config_complete)
    headers  = jsonencode({ httpHeaders = var.http_headers, logLevel = var.log_level })
    minimal  = jsonencode({ logLevel = var.log_level })
  }

  # The Lambda@Edge functions: key => function name suffix, source directory under src/lambda-edge, and configuration flavor
  lambda_edge_functions = merge(
    {
      check_auth   = { function_name = "CheckAuthHandler", source_dir = "check-auth", config = "complete" }
      parse_auth   = { function_name = "ParseAuthHandler", source_dir = "parse-auth", config = "complete" }
      refresh_auth = { function_name = "RefreshAuthHandler", source_dir = "refresh-auth", config = "complete" }
      sign_out     = { function_name = "SignOutHandler", source_dir = "sign-out", config = "complete" }
      http_headers = { function_name = "HttpHeadersHandler", source_dir = "http-headers", config = "headers" }
    },
    local.rewrite_trailing_slash ? {
      trailing_slash = { function_name = "TrailingSlashHandler", source_dir = "rewrite-trailing-slash", config = "minimal" }
    } : {}
  )
}

# The existing bucket with the authorization policy. Only looked up to find its region, which check-auth needs.
data "aws_s3_bucket" "authorization_policy" {
  count = local.use_authorization_policy && var.authorization_policy_bucket_region == "" ? 1 : 0

  bucket = var.authorization_policy_bucket
}

# Not requesting the scope is not enough: a user can request it themselves, as long as the client allows it.
# The module sets the allowed scopes of the clients that it creates or updates. Other clients must already be right.
data "aws_cognito_user_pool_client" "unmanaged" {
  count = local.use_authorization_policy && local.unmanaged_user_pool_client && local.user_pool_in_this_account ? 1 : 0

  region       = local.user_pool_region
  user_pool_id = local.user_pool_id
  client_id    = var.user_pool_client_id

  lifecycle {
    postcondition {
      condition     = !contains(self.allowed_oauth_scopes, local.self_service_scope)
      error_message = "User Pool Client ${var.user_pool_client_id} allows the OAuth scope ${local.self_service_scope}. With an authorization policy, users who can change their own email address could take over someone else's access. Remove the scope from the client."
    }
  }
}

check "authorization_policy_client_in_other_account" {
  assert {
    condition     = !(local.use_authorization_policy && !local.user_pool_in_this_account)
    error_message = "User Pool Client ${var.user_pool_client_id} is in another AWS account, so its allowed OAuth scopes can't be checked. Make sure that ${local.self_service_scope} is not one of them: users who can change their own email address could take over someone else's access."
  }
}

# Replaces custom resource NonceSigningSecret. Same length and character set as the CloudFormation custom resource used.
resource "random_password" "nonce_signing_secret" {
  length           = 16
  special          = true
  override_special = "-._~"
}

# Replaces custom resource FetchedJwks. The JWKS is embedded in the configuration of the Lambda@Edge functions,
# so they don't have to download it at runtime. It is fetched again on every plan; if Cognito rotates its keys,
# the next apply publishes new Lambda@Edge versions.
data "http" "jwks" {
  url = "https://cognito-idp.${local.user_pool_region}.${data.aws_partition.current.dns_suffix}/${local.user_pool_id}/.well-known/jwks.json"

  request_headers = {
    Accept = "application/json"
  }

  retry {
    attempts     = 3
    min_delay_ms = 1000
  }

  lifecycle {
    postcondition {
      condition     = self.status_code == 200 && can(jsondecode(self.response_body).keys)
      error_message = "Failed to fetch the JWKS of the User Pool from ${self.url} (HTTP status ${self.status_code})."
    }
  }
}
