# SPDX-License-Identifier: MIT-0

output "function_arns" {
  description = "Handler => the ARN of the function version that CloudFront must use: the live one, or the new one if the handler has changes."
  value = {
    for h, live in local.live : h => contains(local.updated_handlers, h) ? aws_lambda_function.handler[h].qualified_arn : live.version_arn
  }
}

output "import_ids" {
  description = "Handler => function name, for the import block: the functions that Terraform updates."
  value       = { for h in local.updated_handlers : h => local.live[h].function_name }
}

output "changes" {
  description = "What is different from the environment as it was when you ran pull.mjs, by handler."
  value = {
    for h in local.updated_handlers : h => {
      code     = local.update_code ? "src/lambda-edge/${local.source_dirs[h]}" : "live"
      runtime  = local.runtimes[h]
      settings = local.changed_settings[h]
    }
  }
}

output "configuration" {
  description = "The resulting configuration.json by handler. Contains secrets."
  value       = local.new_configuration
  sensitive   = true
}
