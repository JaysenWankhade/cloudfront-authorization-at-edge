# SPDX-License-Identifier: MIT-0

variable "environment_dir" {
  description = "The directory that pull.mjs wrote, with baseline.json and live/. A rollback only needs baseline.json."
  type        = string

  validation {
    condition     = fileexists("${var.environment_dir}/baseline.json")
    error_message = "There is no baseline.json in ${var.environment_dir}. Create it with pull.mjs, or restore it from version control."
  }

  validation {
    condition     = var.rollback || try(alltrue([for h in keys(jsondecode(file("${var.environment_dir}/baseline.json")).handlers) : can(jsondecode(file("${var.environment_dir}/live/${h}/configuration.json")))]), true)
    error_message = "The live handlers are not in ${var.environment_dir}/live. They contain secrets, so they are not in version control. Download them with: node pull.mjs --dir <this directory>"
  }
}

variable "rollback" {
  description = "true ignores all other inputs: CloudFront goes back to the function versions in baseline.json. Undo it by setting it to false again."
  type        = bool
  default     = false
  nullable    = false
}

variable "update_code" {
  description = <<-EOT
    false: the handlers keep the code that was live when you ran pull.mjs.
    true: all handlers get the code in this repository (src/lambda-edge, built with webpack), on the current Node.js runtime.
    It is all or nothing on purpose. The handlers share cookies, and mixing versions breaks refreshing and signing out.
  EOT
  type        = bool
  default     = false
  nullable    = false

  validation {
    condition     = var.rollback || !var.update_code || alltrue([for h in keys(local.live) : fileexists("${local.lambda_edge_src_dir}/${local.source_dirs[h]}/bundle.js")])
    error_message = "Build the handlers first: run \"npm ci\" and \"npx webpack\" in the root of the repository."
  }

  validation {
    condition     = var.rollback || !var.update_code || length(setsubtract(local.authentication_handlers, keys(local.live))) == 0
    error_message = "The distribution doesn't use all four authentication handlers. Missing: ${join(", ", setsubtract(local.authentication_handlers, keys(local.live)))}."
  }

  validation {
    condition     = var.rollback || !var.update_code || length(local.missing_settings) == 0
    error_message = "The live configuration.json lacks settings that the new code needs. Add them to configuration_changes: ${join(", ", local.missing_settings)}."
  }

  validation {
    condition     = var.rollback || var.update_code || var.authorization_policy == null || can(local.live_settings.authorizationPolicy.bucket)
    error_message = "The live check-auth doesn't know about the authorization policy in authorization_policy. That needs update_code = true as well."
  }

  validation {
    condition     = var.rollback || !var.update_code || var.allow_all_signed_in_users || var.authorization_policy != null || can(local.live_settings.authorizationPolicy.bucket)
    error_message = "The new check-auth replaces the live one, including any access rules that were added to its code. Set authorization_policy to apply your rules. If every signed-in user may open everything, set allow_all_signed_in_users = true."
  }
}

variable "configuration_changes" {
  description = <<-EOT
    Changes to the live configuration.json, for example { logLevel = "error", httpHeaders = { "X-Frame-Options" = "SAMEORIGIN" } }.
    Settings that you don't mention keep their live value. In httpHeaders, cookieSettings and additionalCookies, the same goes
    for each entry: the example changes one header and leaves the others alone. Set an entry to null to remove it.
  EOT
  type        = any
  default     = {}
  nullable    = false

  validation {
    condition     = can(keys(var.configuration_changes)) && !can(var.configuration_changes.authorizationPolicy)
    error_message = "configuration_changes must be an object that maps settings to values. For authorizationPolicy, use the input authorization_policy."
  }
}

variable "confirmed_settings" {
  description = "Settings in configuration_changes that must match CloudFront or Cognito, and that you have also changed there."
  type        = set(string)
  default     = []
  nullable    = false

  validation {
    condition     = length(setsubtract(local.changed_linked_settings, var.confirmed_settings)) == 0
    error_message = "These settings must match something outside of configuration.json, or signing in breaks:\n${join("\n", [for k in setsubtract(local.changed_linked_settings, var.confirmed_settings) : "- ${k}: ${local.linked_settings[k]}"])}\nChange that first (or in the same apply), then add the settings to confirmed_settings."
  }
}

variable "authorization_policy" {
  description = <<-EOT
    Where check-auth finds the authorization policy, which says who may open which site (see "Authorization policy" in terraform/README.md).
    The bucket and the policy must exist already. The only addition is an inline policy on the role of the handlers, to read that one object.
    kms_key_arn is only needed for a policy that is encrypted with a customer managed key.
  EOT
  type = object({
    bucket          = string
    region          = string
    key             = optional(string, "auth-at-edge/authorization-policy.json")
    kms_key_arn     = optional(string)
    refresh_seconds = optional(number, 60)
    max_age_seconds = optional(number, 600)
  })
  default = null

  validation {
    condition     = var.rollback || var.authorization_policy == null || !contains(local.oauth_scopes, local.self_service_scope)
    error_message = "With the OAuth scope ${local.self_service_scope}, users can change their own email address, and so take over someone else's access. Remove the scope first, as described in step 3 of terraform/existing-environment/README.md. The setting in configuration_changes: oauthScopes = ${jsonencode([for s in local.oauth_scopes : s if s != local.self_service_scope])}"
  }
}

variable "allow_all_signed_in_users" {
  description = "Confirms that the new check-auth may let every signed-in user (in requiredGroup, if that is set) open everything. Only needed for update_code without authorization_policy."
  type        = bool
  default     = false
  nullable    = false
}

variable "runtime" {
  description = "The Lambda runtime for the handlers that are updated. Null means nodejs24.x for the code in this repository, and the live runtime for live code."
  type        = string
  default     = null
}
