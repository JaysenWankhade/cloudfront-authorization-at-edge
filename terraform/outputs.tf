# Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# The outputs of the CloudFormation template, plus a few that come in handy when using this as a module.

output "s3_bucket" {
  description = "(S3Bucket) The S3 bucket where the SPA (React, Angular, Vue, ...) or static site is uploaded to. Null if no bucket was created."
  value       = one(aws_s3_bucket.this[*].id)
}

output "website_url" {
  description = "(WebsiteUrl) URL of the CloudFront distribution."
  value       = var.create_cloudfront_distribution ? "https://${aws_cloudfront_distribution.this[0].domain_name}" : null
}

output "cloudfront_distribution" {
  description = "(CloudFrontDistribution) ID of the CloudFront distribution."
  value       = one(aws_cloudfront_distribution.this[*].id)
}

output "cloudfront_distribution_domain_name" {
  description = "Domain name of the CloudFront distribution."
  value       = one(aws_cloudfront_distribution.this[*].domain_name)
}

output "user_pool_id" {
  description = "(UserPoolId) The ID of the Cognito User Pool (created or pre-existing)."
  value       = local.user_pool_id
}

output "user_pool_arn" {
  description = "The ARN of the Cognito User Pool (created or pre-existing)."
  value       = local.user_pool_arn
}

output "client_id" {
  description = "(ClientId) Client ID to use to interact with the User Pool."
  value       = local.user_pool_client_id
}

output "client_secret" {
  description = "(ClientSecret) The client secret of the User Pool Client. Only set in static site mode."
  value       = var.enable_spa_mode ? null : local.client_secret
  sensitive   = true
}

output "cognito_auth_domain" {
  description = "(CognitoAuthDomain) The domain where the Cognito Hosted UI is served."
  value       = local.cognito_auth_domain
}

output "redirect_uris_sign_in" {
  description = "(RedirectUrisSignIn) The URIs that handle the redirect from Cognito after successful sign-in, as registered with the User Pool Client."
  value       = local.update_user_pool_client ? jsondecode(aws_lambda_invocation.user_pool_client_update[0].result).RedirectUrisSignIn : null
}

output "redirect_uris_sign_out" {
  description = "(RedirectUrisSignOut) The URIs that handle the redirect from Cognito after successful sign-out, as registered with the User Pool Client."
  value       = local.update_user_pool_client ? jsondecode(aws_lambda_invocation.user_pool_client_update[0].result).RedirectUrisSignOut : null
}

output "parse_auth_handler" {
  description = "(ParseAuthHandler) The Lambda function version ARN to use in Lambda@Edge for parsing the URL of the redirect from the Cognito hosted UI after successful sign-in."
  value       = aws_lambda_function.lambda_edge["parse_auth"].qualified_arn
}

output "check_auth_handler" {
  description = "(CheckAuthHandler) The Lambda function version ARN to use in Lambda@Edge for checking the presence of a valid JWT."
  value       = aws_lambda_function.lambda_edge["check_auth"].qualified_arn
}

output "http_headers_handler" {
  description = "(HttpHeadersHandler) The Lambda function version ARN to use in Lambda@Edge for setting HTTP security headers."
  value       = aws_lambda_function.lambda_edge["http_headers"].qualified_arn
}

output "refresh_auth_handler" {
  description = "(RefreshAuthHandler) The Lambda function version ARN to use in Lambda@Edge for getting new JWTs using the refresh token."
  value       = aws_lambda_function.lambda_edge["refresh_auth"].qualified_arn
}

output "sign_out_handler" {
  description = "(SignOutHandler) The Lambda function version ARN to use in Lambda@Edge for signing out."
  value       = aws_lambda_function.lambda_edge["sign_out"].qualified_arn
}

output "trailing_slash_handler" {
  description = "(TrailingSlashHandler) The Lambda function version ARN to use in Lambda@Edge for appending index.html to paths ending with a slash. Null if rewrite_path_with_trailing_slash_to_index is off."
  value       = try(aws_lambda_function.lambda_edge["trailing_slash"].qualified_arn, null)
}

output "lambda_edge_configuration" {
  description = "The configuration.json of the Lambda@Edge functions that handle authentication, including lambda_edge_config_overrides. Contains secrets. Show it with: terraform output -json lambda_edge_configuration"
  value       = local.lambda_edge_config_complete
  sensitive   = true
}

output "user_pool_client_update_handler" {
  description = "(UserPoolClientUpdateHandler) The ARN of the Lambda function that registers the redirect URLs with the User Pool Client. Null if it was not needed."
  value       = one(aws_lambda_function.user_pool_client_update[*].arn)
}
