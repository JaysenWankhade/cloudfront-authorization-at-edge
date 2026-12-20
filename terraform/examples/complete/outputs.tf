output "website_url" {
  description = "URL of the protected site."
  value       = module.auth_at_edge.website_url
}

output "s3_bucket" {
  description = "The S3 bucket that holds the site content."
  value       = module.auth_at_edge.s3_bucket
}

output "cloudfront_distribution" {
  description = "ID of the CloudFront distribution."
  value       = module.auth_at_edge.cloudfront_distribution
}

output "user_pool_id" {
  description = "ID of the Cognito User Pool."
  value       = module.auth_at_edge.user_pool_id
}

output "client_id" {
  description = "ID of the Cognito User Pool Client."
  value       = module.auth_at_edge.client_id
}

output "cognito_auth_domain" {
  description = "The domain of the Cognito Hosted UI."
  value       = module.auth_at_edge.cognito_auth_domain
}

output "redirect_uris_sign_in" {
  description = "The sign-in redirect URIs registered with the User Pool Client."
  value       = module.auth_at_edge.redirect_uris_sign_in
}
