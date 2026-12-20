# Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Each variable below corresponds to a parameter of the CloudFormation template (template.yaml).
# The CloudFormation parameter name is mentioned in each description.

variable "name" {
  description = <<-EOT
    Name used for (or as prefix of) all named resources: Lambda functions, IAM roles, the Cognito User Pool and the S3 buckets.
    Replaces the CloudFormation stack name and the "ResourceSuffix" parameter. Use a distinct value per deployment in the same AWS account.
  EOT
  type        = string
  default     = "auth-at-edge"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$", var.name))
    error_message = "name must be 1-30 characters long, contain only lowercase letters, digits and hyphens, and start and end with a letter or digit."
  }
}

variable "email_address" {
  description = "(EmailAddress) The email address of the user that will be created in the Cognito User Pool. Leave empty to skip user creation. Ignored when using a pre-existing User Pool."
  type        = string
  default     = ""
}

variable "redirect_path_sign_in" {
  description = "(RedirectPathSignIn) The URL path that should handle the redirect from Cognito after sign-in."
  type        = string
  default     = "/parseauth"
}

variable "redirect_path_sign_out" {
  description = "(RedirectPathSignOut) The URL path that should handle the redirect from Cognito after sign-out."
  type        = string
  default     = "/"
}

variable "redirect_path_auth_refresh" {
  description = "(RedirectPathAuthRefresh) The URL path that should handle the JWT refresh request."
  type        = string
  default     = "/refreshauth"
}

variable "sign_out_url" {
  description = "(SignOutUrl) The URL path that you can visit to sign-out."
  type        = string
  default     = "/signout"
}

variable "cookie_settings" {
  description = <<-EOT
    (CookieSettings) The settings for the cookies holding e.g. the JWTs, mapping cookie type (idToken, accessToken, refreshToken, nonce) to setting,
    e.g. { idToken = "Path=/; Secure; HttpOnly; Max-Age=1800; SameSite=Lax" }.
    Cookie types that are left out get a default setting that suits the value of "enable_spa_mode".
  EOT
  type        = map(string)
  default     = {}
}

variable "drop_access_token_cookie" {
  description = <<-EOT
    (DropAccessTokenCookie) Don't keep the access token in a cookie, and remove the cookie from browsers that have it. This makes the Cookie header smaller.
    This solution only uses the ID token. Leave this off if something else reads the access token cookie, such as AWS Amplify in your SPA (like the
    sample React app does), or Amazon Elasticsearch Service.
  EOT
  type        = bool
  default     = false
  nullable    = false
}

variable "oauth_scopes" {
  description = <<-EOT
    (OAuthScopes) The OAuth scopes to request the User Pool to add to the access token JWT. They also become the allowed scopes of the User Pool Client.
    Null means phone, email, profile and openid, plus, without an authorization policy, aws.cognito.signin.user.admin.
    With that last scope users can change their own attributes, such as their email address. As an authorization policy grants access by email,
    the two can't be combined.
  EOT
  type        = list(string)
  default     = null

  validation {
    condition     = try(length(var.oauth_scopes) > 0, true)
    error_message = "Specify at least one OAuth scope."
  }

  validation {
    condition     = var.authorization_policy_bucket == "" || !try(contains(var.oauth_scopes, "aws.cognito.signin.user.admin"), false)
    error_message = "Remove aws.cognito.signin.user.admin from oauth_scopes, or leave oauth_scopes out: with an authorization policy, users who can change their own email address could take over someone else's access."
  }
}

variable "http_headers" {
  description = "(HttpHeaders) The HTTP headers to set on all responses from CloudFront. Null means the default below."
  type        = map(string)
  nullable    = false
  default = {
    "Content-Security-Policy"   = "default-src 'none'; img-src 'self'; script-src 'self' https://code.jquery.com https://stackpath.bootstrapcdn.com; style-src 'self' 'unsafe-inline' https://stackpath.bootstrapcdn.com; object-src 'none'; connect-src 'self' https://*.amazonaws.com https://*.amazoncognito.com"
    "Strict-Transport-Security" = "max-age=31536000; includeSubdomains; preload"
    "Referrer-Policy"           = "same-origin"
    "X-XSS-Protection"          = "1; mode=block"
    "X-Frame-Options"           = "DENY"
    "X-Content-Type-Options"    = "nosniff"
  }
}

variable "enable_spa_mode" {
  description = <<-EOT
    (EnableSPAMode) The default, false, is static site mode: for a static site that won't interact with logout/refresh from JavaScript.
    Set to true for SPA mode: for a single page application (React, Angular, Vue, ...), which gets the sample React app.
    Note: the CloudFormation template defaults to SPA mode instead.
  EOT
  type        = bool
  default     = false
}

variable "create_cloudfront_distribution" {
  description = <<-EOT
    (CreateCloudFrontDistribution) Set to false to skip the creation of a CloudFront distribution and associated resources, such as the private S3 bucket and the sample app.
    This may be of use to you, if you just want to create the Lambda@Edge functions to use with your own CloudFront distribution.
  EOT
  type        = bool
  default     = true
}

variable "cookie_compatibility" {
  description = "(CookieCompatibility) Specify whether naming of cookies should be compatible with AWS Amplify (default) or Amazon Elasticsearch Service. In case of the latter, turn off SPA mode too: set enable_spa_mode to false."
  type        = string
  default     = "amplify"

  validation {
    condition     = contains(["amplify", "elasticsearch"], var.cookie_compatibility)
    error_message = "cookie_compatibility must be \"amplify\" or \"elasticsearch\"."
  }
}

variable "additional_cookies" {
  description = "(AdditionalCookies) One or more additional cookies to set after successful sign-in, mapping cookie names to values and settings, e.g. { cookieName1 = \"cookieValue1; HttpOnly; Secure\" }."
  type        = map(string)
  default     = {}
}

variable "user_pool_arn" {
  description = "(UserPoolArn) The ARN of an existing User Pool to use instead of creating a new one. If specified, user_pool_client_id must also be specified. The User Pool should have a domain configured."
  type        = string
  default     = ""

  validation {
    condition     = var.user_pool_arn == "" || can(regex("^arn:[^:]+:cognito-idp:[^:]+:[0-9]{12}:userpool/.+_.+$", var.user_pool_arn))
    error_message = "user_pool_arn must be a Cognito User Pool ARN, e.g. arn:aws:cognito-idp:eu-west-1:123456789012:userpool/eu-west-1_AbCdEfGhI."
  }
}

variable "user_pool_auth_domain" {
  description = <<-EOT
    (UserPoolAuthDomain) The auth domain of the existing User Pool, e.g. "my-domain.auth.<region>.amazoncognito.com".
    If left empty, it is looked up automatically. That lookup only works if the pre-existing User Pool is in the same AWS account, so if it isn't, you must specify this value.
  EOT
  type        = string
  default     = ""

  validation {
    condition = (
      var.user_pool_auth_domain != "" ||
      var.user_pool_arn == "" ||
      try(split(":", var.user_pool_arn)[4], "") == data.aws_caller_identity.current.account_id
    )
    error_message = "The User Pool in user_pool_arn is in another AWS account, so its domain cannot be looked up: specify user_pool_auth_domain."
  }
}

variable "user_pool_client_id" {
  description = <<-EOT
    (UserPoolClientId) The ID of an existing User Pool Client to use instead of creating a new one. If specified, user_pool_arn must also be specified.
    The solution's callback URLs are added to the pre-existing User Pool Client (but only if it's in the same AWS account).
  EOT
  type        = string
  default     = ""

  validation {
    condition     = (var.user_pool_arn == "") == (var.user_pool_client_id == "")
    error_message = "user_pool_arn and user_pool_client_id must either both be specified, or both be left empty."
  }
}

variable "user_pool_client_secret" {
  description = <<-EOT
    (UserPoolClientSecret) The client secret of the existing User Pool Client. Only used in static site mode (enable_spa_mode = false).
    If left empty, it is looked up automatically. That lookup only works if the pre-existing User Pool Client is in the same AWS account, so if it isn't, you must specify this value.
  EOT
  type        = string
  default     = ""
  sensitive   = true

  validation {
    condition = (
      var.enable_spa_mode ||
      var.user_pool_client_secret != "" ||
      var.user_pool_arn == "" ||
      try(split(":", var.user_pool_arn)[4], "") == data.aws_caller_identity.current.account_id
    )
    error_message = "The User Pool in user_pool_arn is in another AWS account, so the client secret cannot be looked up: specify user_pool_client_secret (needed in static site mode)."
  }
}

variable "user_pool_group_name" {
  description = <<-EOT
    (UserPoolGroupName) A group that users have to be part of to view the private site. Leave empty to grant access to every user in the User Pool.
    The group is created if the User Pool is also created. If the group is created and the default user is too (email_address), that user is added to the group.
  EOT
  type        = string
  default     = ""
}

variable "log_level" {
  description = "(LogLevel) Use for development: setting this to a value other than none turns on logging at that level. Warning! This will log sensitive data, use for development only."
  type        = string
  default     = "none"

  validation {
    condition     = contains(["none", "info", "warn", "error", "debug"], var.log_level)
    error_message = "log_level must be one of: none, info, warn, error, debug."
  }
}

variable "permissions_boundary_policy_arn" {
  description = "(PermissionsBoundaryPolicyArn) ARN of a permissions boundary policy to apply to all IAM roles, if your organisation uses those."
  type        = string
  default     = ""
}

variable "rewrite_path_with_trailing_slash_to_index" {
  description = <<-EOT
    (RewritePathWithTrailingSlashToIndex) Append "index.html" to paths that end with a slash ("/"), so /some/folder/ serves /some/folder/index.html.
    The default, null, turns this on in static site mode, because S3 doesn't do it by itself. It stays off in SPA mode, and with a custom origin.
    Note: in the CloudFormation template this is always off by default.
  EOT
  type        = bool
  default     = null
}

variable "web_acl_id" {
  description = "(WebACLId) AWS WAF Web ACL to associate with the distribution, if any. For WAFv2, specify the ARN of the Web ACL."
  type        = string
  default     = ""
}

variable "default_root_object" {
  description = "(DefaultRootObject) The object that CloudFront requests from your origin when a viewer requests the root URL of the distribution. Set to an empty string for none."
  type        = string
  default     = "index.html"
}

variable "s3_origin_domain_name" {
  description = <<-EOT
    (S3OriginDomainName) The S3 origin you want to front with CloudFront, as the bucket's region specific hostname: <bucket-name>.s3.<region>.amazonaws.com.
    If you specify neither this nor custom_origin_domain_name, and create_cloudfront_distribution is true, an S3 bucket is created for you.
  EOT
  type        = string
  default     = ""
}

variable "custom_origin_domain_name" {
  description = <<-EOT
    (CustomOriginDomainName) The custom (HTTPS) origin you want to front with CloudFront. For an existing S3 bucket (in non-website mode), use s3_origin_domain_name instead.
    If you specify neither this nor s3_origin_domain_name, and create_cloudfront_distribution is true, an S3 bucket is created for you.
  EOT
  type        = string
  default     = ""

  validation {
    condition     = var.custom_origin_domain_name == "" || var.s3_origin_domain_name == ""
    error_message = "Specify either custom_origin_domain_name or s3_origin_domain_name, not both."
  }
}

variable "custom_origin_header_name" {
  description = "(CustomOriginHeaderName) The name of a (secret) HTTP header that CloudFront sends to your custom origin. Also specify custom_origin_header_value. Only used with custom_origin_domain_name."
  type        = string
  default     = ""
}

variable "custom_origin_header_value" {
  description = "(CustomOriginHeaderValue) The value of the (secret) HTTP header that CloudFront sends to your custom origin. Also specify custom_origin_header_name. Only used with custom_origin_domain_name."
  type        = string
  default     = ""
  sensitive   = true
}

variable "create_cloudfront_access_logs_bucket" {
  description = "(CreateCloudFrontAccessLogsBucket) Set to true to create a CloudFront access logs bucket and deliver logs to it. Ignored if cloudfront_access_logs_bucket is specified."
  type        = bool
  default     = false
}

variable "cloudfront_access_logs_bucket" {
  description = <<-EOT
    (CloudFrontAccessLogsBucket) The pre-existing S3 bucket to store CloudFront access logs in, e.g. myawslogbucket.s3.amazonaws.com. This bucket must have ACLs enabled.
    Only used if create_cloudfront_distribution is true.
  EOT
  type        = string
  default     = ""
}

variable "aliases" {
  description = <<-EOT
    (Aliases) The custom domain names for the CloudFront distribution. Also provide acm_certificate_arn in this case.
    These domain names are also registered as redirect URLs in the User Pool Client. When create_cloudfront_distribution is false,
    list the domain names of your own CloudFront distribution here, so the right redirect URLs get configured for you.
  EOT
  type        = list(string)
  default     = []
}

variable "acm_certificate_arn" {
  description = "(AcmCertificateArn) The ARN of an existing ACM certificate (in us-east-1) to use for the CloudFront distribution. Required when specifying aliases."
  type        = string
  default     = ""

  validation {
    condition     = !(var.create_cloudfront_distribution && length(var.aliases) > 0 && var.acm_certificate_arn == "")
    error_message = "Specify acm_certificate_arn when specifying aliases for the CloudFront distribution."
  }
}

variable "minimum_protocol_version" {
  description = "(MinimumProtocolVersion) The minimum protocol version for the CloudFront distribution. Only used if you provide acm_certificate_arn."
  type        = string
  default     = "TLSv1.2_2021"

  validation {
    condition     = contains(["SSLv3", "TLSv1", "TLSv1_2016", "TLSv1.1_2016", "TLSv1.2_2018", "TLSv1.2_2019", "TLSv1.2_2021"], var.minimum_protocol_version)
    error_message = "minimum_protocol_version must be one of: SSLv3, TLSv1, TLSv1_2016, TLSv1.1_2016, TLSv1.2_2018, TLSv1.2_2019, TLSv1.2_2021."
  }
}

variable "ssl_support_method" {
  description = "(SslSupportMethod) How CloudFront serves HTTPS requests. Only used if you provide acm_certificate_arn."
  type        = string
  default     = "sni-only"

  validation {
    condition     = contains(["sni-only", "vip", "static-ip"], var.ssl_support_method)
    error_message = "ssl_support_method must be one of: sni-only, vip, static-ip."
  }
}

# ---------------------------------------------------------------------------------------------------------------------
# Variables without a CloudFormation counterpart
# ---------------------------------------------------------------------------------------------------------------------

variable "lambda_runtime" {
  description = "The Lambda runtime for all functions (the CloudFormation template sets this in its Globals section)."
  type        = string
  default     = "nodejs24.x"
}

variable "deploy_sample_app" {
  description = <<-EOT
    Upload the static site (static site mode: static_site_dir, by default the sample site) or the sample React app (SPA mode) to the S3 bucket that this module creates.
    Building the React app runs "npm ci" and "npm run build" on the machine that runs Terraform. Set to false to bring your own content.
  EOT
  type        = bool
  default     = true
}

variable "static_site_dir" {
  description = <<-EOT
    The directory to upload in static site mode (if deploy_sample_app is true). Leave empty for the sample site in sample-static-site/.
    A relative path is relative to the directory where you run Terraform, so pass e.g. "$${path.module}/site" from your own configuration.
    Files whose name ends in ".tftpl" are Terraform templates: they are rendered with static_site_template_variables and
    uploaded without the suffix (index.html.tftpl becomes index.html). Other files are uploaded as they are.
  EOT
  type        = string
  default     = ""
  nullable    = false
}

variable "static_site_template_variables" {
  description = <<-EOT
    Variables for the static site templates (the *.tftpl files in static_site_dir), e.g. { site_title = "Intranet" }.
    Besides these, every template can use sign_out_url, cognito_auth_domain, user_pool_id and client_id. Values here take precedence over those.
    Values are inserted as they are, without HTML escaping.
  EOT
  type        = any
  default     = {}
  nullable    = false

  validation {
    condition     = can(keys(var.static_site_template_variables))
    error_message = "static_site_template_variables must be an object, mapping variable names to values."
  }
}

variable "lambda_edge_config_overrides" {
  description = <<-EOT
    Settings to add to the configuration.json of the Lambda@Edge functions that handle authentication (check-auth, parse-auth, refresh-auth, sign-out).
    They are merged over the settings that the module derives from its other inputs. Use this for settings that have no input of their own:
    nonceLength, nonceMaxAge, pkceLength (43-128), secretAllowedCharacters, nonceSigningSecret, jwks, or keys that your own changes to the
    Lambda@Edge code read. For example { nonceLength = 32, nonceMaxAge = 3600 }, or jsondecode(file("configuration.overrides.json")).
    Settings that have an input of their own must be set through that input (e.g. httpHeaders through http_headers), because several of those
    also configure CloudFront and Cognito. Every change publishes new Lambda@Edge versions.
  EOT
  type        = any
  default     = {}
  nullable    = false

  validation {
    condition     = can(keys(var.lambda_edge_config_overrides))
    error_message = "lambda_edge_config_overrides must be an object, mapping configuration.json settings to values."
  }

  validation {
    condition     = try(length(setintersection(keys(var.lambda_edge_config_overrides), keys(local.lambda_edge_config_inputs))) == 0, true)
    error_message = "These configuration.json settings have an input of their own; set that instead: ${try(join(", ", [for k in sort(keys(var.lambda_edge_config_overrides)) : "${k} (${local.lambda_edge_config_inputs[k]})" if contains(keys(local.lambda_edge_config_inputs), k)]), "")}."
  }

  validation {
    condition     = try(var.lambda_edge_config_overrides.pkceLength >= 43 && var.lambda_edge_config_overrides.pkceLength <= 128, true)
    error_message = "pkceLength must be between 43 and 128 (RFC 7636)."
  }
}

variable "authorization_policy_bucket" {
  description = <<-EOT
    The name of an existing S3 bucket that holds the authorization policy: a JSON document that says which signed-in user may open which site
    (top-level folder). See "Authorization policy" in the README. The module only reads from this bucket, it doesn't create or change it.
    check-auth loads the document at runtime, so changing the rules needs no deployment.
    Leave empty to turn this off: then every signed-in user (in user_pool_group_name, if set) has access to everything.
  EOT
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = var.authorization_policy_bucket == "" || can(regex("^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$", var.authorization_policy_bucket))
    error_message = "authorization_policy_bucket must be the name of an S3 bucket (not an ARN or URL)."
  }
}

variable "authorization_policy_key" {
  description = "The key (path) of the authorization policy in authorization_policy_bucket. check-auth never serves this path, should the bucket also be the one behind CloudFront."
  type        = string
  default     = "auth-at-edge/authorization-policy.json"
  nullable    = false

  validation {
    condition     = length(var.authorization_policy_key) > 0 && alltrue([for s in split("/", var.authorization_policy_key) : !contains(["", ".", ".."], s)])
    error_message = "authorization_policy_key must be an object key such as \"auth-at-edge/authorization-policy.json\", without a leading slash or empty, \".\" or \"..\" segments."
  }
}

variable "authorization_policy_bucket_region" {
  description = "The region of authorization_policy_bucket. Leave empty to look it up, which needs access to the bucket. Specify it if the bucket is in another AWS account."
  type        = string
  default     = ""
  nullable    = false
}

variable "authorization_policy_kms_key_arn" {
  description = "The ARN of the KMS key that the authorization policy is encrypted with, if that is a customer managed key (SSE-KMS). The key policy must allow this account's IAM policies to grant access."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = var.authorization_policy_kms_key_arn == "" || can(regex("^arn:[^:]+:kms:[^:]+:[0-9]{12}:key/.+$", var.authorization_policy_kms_key_arn))
    error_message = "authorization_policy_kms_key_arn must be the ARN of a KMS key (not an alias)."
  }
}

variable "authorization_policy_refresh_seconds" {
  description = "How long check-auth uses its copy of the authorization policy before it checks S3 for changes (in the background)."
  type        = number
  default     = 60
  nullable    = false

  validation {
    condition     = var.authorization_policy_refresh_seconds >= 5 && var.authorization_policy_refresh_seconds <= 3600
    error_message = "authorization_policy_refresh_seconds must be between 5 and 3600."
  }
}

variable "authorization_policy_max_age_seconds" {
  description = "When the copy of the authorization policy hasn't been checked for this long, e.g. after a quiet period, a request waits for the check before it is decided."
  type        = number
  default     = 600
  nullable    = false

  validation {
    condition     = var.authorization_policy_max_age_seconds >= var.authorization_policy_refresh_seconds && var.authorization_policy_max_age_seconds <= 86400
    error_message = "authorization_policy_max_age_seconds must be at least authorization_policy_refresh_seconds, and at most 86400."
  }
}

variable "s3_force_destroy" {
  description = <<-EOT
    Delete all objects from the S3 buckets that this module creates when destroying them, so "terraform destroy" succeeds.
    (The CloudFormation sample app custom resources emptied the bucket on stack deletion in a similar way.)
  EOT
  type        = bool
  default     = true
}

variable "lambda_edge_skip_destroy" {
  description = <<-EOT
    Remove the Lambda@Edge functions from the Terraform state on destroy, instead of deleting them.
    CloudFront deletes the function replicas only hours after the functions are disassociated, and until then deleting them fails.
    Set this to true to let "terraform destroy" succeed; then delete the functions in us-east-1 yourself later.
  EOT
  type        = bool
  default     = false
}
