variable "region" {
  description = "The AWS region to deploy to. The Lambda@Edge functions are always deployed to us-east-1."
  type        = string
  default     = "us-east-1"
}

variable "name" {
  description = "Name used for (or as prefix of) all named resources."
  type        = string
  default     = "auth-at-edge"
}

variable "email_address" {
  description = "The email address of the user to create in the Cognito User Pool. A temporary password is sent to it. Leave empty to skip user creation."
  type        = string
  default     = ""
}

variable "enable_spa_mode" {
  description = "false (the default) deploys the static site (static site mode); true deploys the sample React app (SPA mode)."
  type        = bool
  default     = false
}

variable "rewrite_path_with_trailing_slash_to_index" {
  description = "Append \"index.html\" to paths that end with a slash. Null means the module's default: on in static site mode, off in SPA mode."
  type        = bool
  default     = null
}

variable "user_pool_group_name" {
  description = "A group that users must be part of to access the site. Leave empty to grant access to every user in the User Pool."
  type        = string
  default     = ""
}

variable "log_level" {
  description = "Logging level of the Lambda@Edge functions: none, info, warn, error or debug. Warning! Logs sensitive data, use for development only."
  type        = string
  default     = "none"
}

variable "static_site_dir" {
  description = "The directory with your static site, uploaded in static site mode. Files ending in .tftpl are templates. Leave empty for the sample site."
  type        = string
  default     = ""
}

variable "static_site_template_variables" {
  description = "Variables for the static site templates (*.tftpl), e.g. { site_title = \"Intranet\" }."
  type        = any
  default     = {}
}

variable "lambda_edge_config_overrides" {
  description = "Settings to add to the configuration.json of the Lambda@Edge functions, for settings without an input of their own, e.g. { nonceLength = 32 }."
  type        = any
  default     = {}
}

variable "cookie_settings" {
  description = "Cookie settings per cookie type (idToken, accessToken, refreshToken, nonce). Leave out cookie types to use the defaults."
  type        = map(string)
  default     = {}
}

variable "http_headers" {
  description = "The HTTP headers to set on all responses. Null means the module's default headers."
  type        = map(string)
  default     = null
}

variable "oauth_scopes" {
  description = "The OAuth scopes to request. Null means the module's default, which depends on whether there is an authorization policy."
  type        = list(string)
  default     = null
}

variable "authorization_policy_bucket" {
  description = "The name of an existing S3 bucket that holds the authorization policy (which user may open which site). Leave empty to give every signed-in user access to everything."
  type        = string
  default     = ""
}

variable "authorization_policy_key" {
  description = "The key of the authorization policy in authorization_policy_bucket."
  type        = string
  default     = "auth-at-edge/authorization-policy.json"
}
