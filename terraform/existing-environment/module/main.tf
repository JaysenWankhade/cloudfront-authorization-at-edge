# SPDX-License-Identifier: MIT-0

# Updates the Lambda@Edge handlers of an environment that was deployed with CloudFormation (or in any other way).
#
# The starting point is what pull.mjs downloaded: the code and configuration.json of the function versions that CloudFront
# uses. Handlers without changes are left out of Terraform altogether: CloudFront keeps using the version that was live.
# The others are imported, updated in place, and published as a new version. The old version stays, so undoing a change
# means pointing CloudFront to the old version again.

locals {
  baseline = jsondecode(file("${var.environment_dir}/baseline.json"))
  live     = local.baseline.handlers

  lambda_edge_src_dir = "${path.module}/../../../src/lambda-edge"
  source_dirs = {
    check_auth     = "check-auth"
    parse_auth     = "parse-auth"
    refresh_auth   = "refresh-auth"
    sign_out       = "sign-out"
    http_headers   = "http-headers"
    trailing_slash = "rewrite-trailing-slash"
  }
  authentication_handlers = ["check_auth", "parse_auth", "refresh_auth", "sign_out"]

  # A rollback is the same as having no changes
  update_code           = var.update_code && !var.rollback
  configuration_changes = { for k, v in var.configuration_changes : k => v if !var.rollback }
  authorization_policy  = var.rollback ? null : var.authorization_policy
  runtime               = var.rollback ? null : var.runtime

  # -------------------------------------------------------------------------------------------------------------------
  # configuration.json: the live one, plus what the new code needs, plus your changes
  # -------------------------------------------------------------------------------------------------------------------

  # Without live/, only a rollback is possible (see the validation of environment_dir)
  live_configuration = { for h in keys(local.live) : h => try(jsondecode(file("${var.environment_dir}/live/${h}/configuration.json")), {}) }
  live_settings      = try(local.live_configuration.check_auth, {})

  # Versions before 2.1.0 had no signOutUrl. They also gave cookies a domain, which later versions don't by default.
  is_before_2_1 = !contains(keys(local.live_settings), "signOutUrl")
  # Versions before 2.1.3 had no jwks: check-auth downloaded it at runtime. The new check-auth can't start without it.
  fetch_jwks = local.update_code && !contains(keys(local.live_settings), "jwks") && !can(local.configuration_changes.jwks)

  settings_for_new_code = { for k, v in {
    jwks                 = one([for r in data.http.jwks : jsondecode(r.response_body)])
    signOutUrl           = try(local.live.sign_out.path_patterns[0], null)
    cookieDomainFromHost = local.is_before_2_1 ? true : null
  } : k => v if local.update_code && v != null && !contains(keys(local.live_settings), k) }

  # Versions before 2.1.0 set the refresh token for the path /. The default is now the path of refresh-auth, except in SPA
  # mode. Browsers would keep the old cookie then, even after signing out.
  keep_refresh_token_path = (
    local.update_code && local.is_before_2_1 && try(local.live_settings.mode, null) == "staticSiteMode"
    && try(local.live_settings.cookieSettings.refreshToken, null) == null
  )

  policy_setting = { for k, v in {
    authorizationPolicy = try({
      bucket         = local.authorization_policy.bucket
      key            = local.authorization_policy.key
      region         = local.authorization_policy.region
      refreshSeconds = local.authorization_policy.refresh_seconds
      maxAgeSeconds  = local.authorization_policy.max_age_seconds
    }, null)
  } : k => v if v != null }

  # Settings that are maps themselves. These are changed per entry.
  map_settings = ["httpHeaders", "cookieSettings", "additionalCookies"]
  map_changes = merge(
    { for k in local.map_settings : k => local.configuration_changes[k] if can(keys(local.configuration_changes[k])) },
    { for k in ["cookieSettings"] : k => merge(
      { refreshToken = "Path=/; Secure; HttpOnly; SameSite=Lax" },
      try(local.configuration_changes[k], null),
    ) if local.keep_refresh_token_path },
  )

  new_configuration = {
    for h, live in local.live_configuration : h => merge(
      live,
      { for k, v in local.settings_for_new_code : k => v if contains(local.authentication_handlers, h) },
      # The other handlers have a small configuration.json. They only get changes to the settings that are in there.
      { for k, v in local.configuration_changes : k => v
        if !contains(local.map_settings, k) && (contains(local.authentication_handlers, h) || contains(keys(live), k))
      },
      { for k, changes in local.map_changes : k => merge(
        { for name, v in merge(try(live[k], null), {}) : name => v
          if !contains([for changed in keys(changes) : lower(changed)], lower(name))
        },
        { for name, v in changes : name => v if v != null }
        ) if contains(local.authentication_handlers, h) || contains(keys(live), k)
      },
      { for k, v in local.policy_setting : k => v if h == "check_auth" },
    )
  }

  changed_settings = {
    for h, new in local.new_configuration : h => sort([
      for k in setunion(keys(new), keys(local.live_configuration[h])) : k
      if jsonencode(try(new[k], null)) != jsonencode(try(local.live_configuration[h][k], null))
    ])
  }

  # What the new code needs, the live configuration.json lacks, and settings_for_new_code doesn't provide
  missing_settings = [
    for k in concat([
      "userPoolArn", "clientId", "oauthScopes", "cognitoAuthDomain", "redirectPathSignIn", "redirectPathSignOut", "redirectPathAuthRefresh",
      "mode", "httpHeaders", "logLevel", "nonceSigningSecret", "cookieCompatibility", "additionalCookies",
    ], can(local.live.sign_out.path_patterns[0]) ? [] : ["signOutUrl"]) : k
    if try(local.configuration_changes[k], local.live_settings[k], null) == null
  ]

  # Settings that must match something outside of configuration.json
  linked_settings = {
    redirectPathSignIn      = "the path_pattern of the parse_auth behavior in distribution.tf, and the callback URLs of the User Pool Client"
    redirectPathSignOut     = "the sign-out URLs of the User Pool Client"
    redirectPathAuthRefresh = "the path_pattern of the refresh_auth behavior in distribution.tf"
    signOutUrl              = "the path_pattern of the sign_out behavior in distribution.tf"
    userPoolArn             = "clientId, clientSecret, cognitoAuthDomain and jwks"
    clientId                = "userPoolArn and clientSecret. The client must have the callback and sign-out URLs of this environment"
    clientSecret            = "the secret of the User Pool Client"
    cognitoAuthDomain       = "the domain of the User Pool"
    jwks                    = "the signing keys of the User Pool"
    oauthScopes             = "the allowed scopes of the User Pool Client, for the scopes that you add"
  }
  changed_linked_settings = toset([
    for k, v in local.configuration_changes : k
    if contains(keys(local.linked_settings), k) && contains(keys(local.live_settings), k) && (
      k == "oauthScopes"
      ? length(setsubtract(v, local.live_settings[k])) > 0
      : jsonencode(v) != jsonencode(local.live_settings[k])
    )
  ])

  self_service_scope = "aws.cognito.signin.user.admin"
  oauth_scopes       = try(local.configuration_changes.oauthScopes, local.live_settings.oauthScopes, [])

  # -------------------------------------------------------------------------------------------------------------------
  # The handlers to update, and their deployment packages
  # -------------------------------------------------------------------------------------------------------------------

  runtimes = { for h, live in local.live : h => coalesce(local.runtime, local.update_code ? "nodejs24.x" : live.runtime) }

  updated_handlers = toset([
    for h, live in local.live : h
    if local.update_code || length(local.changed_settings[h]) > 0 || local.runtimes[h] != live.runtime
  ])

  # File name in the package => path
  code_files = {
    for h in local.updated_handlers : h => tomap(
      local.update_code
      ? { "bundle.js" = "${local.lambda_edge_src_dir}/${local.source_dirs[h]}/bundle.js" }
      : { for f in fileset("${var.environment_dir}/live/${h}", "**") : f => "${var.environment_dir}/live/${h}/${f}" if f != "configuration.json" }
    )
  }
}

data "http" "jwks" {
  count = local.fetch_jwks ? 1 : 0

  url = join("", [
    "https://cognito-idp.${split(":", local.live_settings.userPoolArn)[3]}.amazonaws.com/",
    "${split("/", local.live_settings.userPoolArn)[1]}/.well-known/jwks.json",
  ])

  lifecycle {
    postcondition {
      condition     = self.status_code == 200 && can(jsondecode(self.response_body).keys)
      error_message = "Failed to fetch the JWKS of the User Pool from ${self.url} (HTTP status ${self.status_code})."
    }
  }
}

data "archive_file" "handler" {
  for_each = local.updated_handlers

  type        = "zip"
  output_path = "${var.environment_dir}/.build/${each.key}.zip"

  dynamic "source" {
    for_each = local.code_files[each.key]
    content {
      filename = source.key
      content  = sensitive(file(source.value))
    }
  }

  source {
    filename = "configuration.json"
    content  = sensitive(jsonencode(local.new_configuration[each.key]))
  }
}

# The existing functions. They are imported (see main.tf of the environment), never created.
resource "aws_lambda_function" "handler" {
  for_each = local.updated_handlers

  region        = "us-east-1"
  function_name = local.live[each.key].function_name
  role          = local.live[each.key].role
  handler       = local.update_code ? "bundle.handler" : local.live[each.key].handler
  runtime       = local.runtimes[each.key]

  filename         = data.archive_file.handler[each.key].output_path
  source_code_hash = data.archive_file.handler[each.key].output_base64sha256
  publish          = true

  # Never delete a function. A handler that no longer has changes goes back to its live version, and Terraform forgets it.
  skip_destroy = true

  lifecycle {
    # Everything else stays the way it was deployed
    ignore_changes = [
      architectures, code_signing_config_arn, description, ephemeral_storage, kms_key_arn, logging_config, memory_size,
      reserved_concurrent_executions, role, tags, tags_all, timeout, tracing_config,
    ]
  }

  depends_on = [aws_iam_role_policy.authorization_policy]
}

# ---------------------------------------------------------------------------------------------------------------------
# Authorization policy
# ---------------------------------------------------------------------------------------------------------------------

# Without a valid policy, check-auth refuses everyone. So it must be in place before the new check-auth is.
data "aws_s3_object" "authorization_policy" {
  count = local.authorization_policy != null ? 1 : 0

  region        = local.authorization_policy.region
  bucket        = local.authorization_policy.bucket
  key           = local.authorization_policy.key
  download_body = true

  lifecycle {
    postcondition {
      condition     = try(jsondecode(base64decode(self.body_base64)).formatVersion == 1, false)
      error_message = "s3://${local.authorization_policy.bucket}/${local.authorization_policy.key} is not an authorization policy. Check it with terraform/scripts/validate-authorization-policy.mjs."
    }
  }
}

# Users can request the scope themselves, as long as the client allows it. This is a warning and not an error, because the
# live handlers may still request the scope: removing it from the client before the apply would break signing in.
data "aws_cognito_user_pool_client" "this" {
  count = local.authorization_policy != null && try(split(":", local.live_settings.userPoolArn)[4], null) == local.baseline.account_id ? 1 : 0

  region       = split(":", local.live_settings.userPoolArn)[3]
  user_pool_id = split("/", local.live_settings.userPoolArn)[1]
  client_id    = local.new_configuration.check_auth.clientId
}

check "user_pool_client_scopes" {
  assert {
    condition     = alltrue([for client in data.aws_cognito_user_pool_client.this : !contains(client.allowed_oauth_scopes, local.self_service_scope)])
    error_message = "The User Pool Client allows the OAuth scope ${local.self_service_scope}. With an authorization policy, users who can change their own email address could take over someone else's access. Remove the scope from the client, as soon as the live handlers no longer request it (step 3 of terraform/existing-environment/README.md)."
  }
}

data "aws_iam_policy_document" "authorization_policy" {
  count = local.authorization_policy != null ? 1 : 0

  statement {
    actions   = ["s3:GetObject"]
    resources = ["arn:${split(":", local.live.check_auth.role)[1]}:s3:::${local.authorization_policy.bucket}/${local.authorization_policy.key}"]
  }

  dynamic "statement" {
    for_each = local.authorization_policy.kms_key_arn != null ? [local.authorization_policy.kms_key_arn] : []
    content {
      actions   = ["kms:Decrypt"]
      resources = [statement.value]
    }
  }
}

resource "aws_iam_role_policy" "authorization_policy" {
  count = local.authorization_policy != null ? 1 : 0

  name   = "read-authorization-policy"
  role   = basename(local.live.check_auth.role)
  policy = data.aws_iam_policy_document.authorization_policy[0].json

  lifecycle {
    # When rolling back: remove the permission only after CloudFront has stopped using the new check-auth
    create_before_destroy = true
  }
}
