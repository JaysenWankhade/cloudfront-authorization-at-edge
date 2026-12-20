# Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Wire the Auth@Edge functions into your own CloudFront distribution (the Terraform version of
# example-serverless-app-reuse/reuse-auth-only.yaml).
#
# The module only creates the Lambda@Edge functions and the User Pool (create_cloudfront_distribution = false).
# The distribution, its bucket and the content are yours. Passing the distribution's domain name back to the module
# (through "aliases") registers the right redirect URLs with the User Pool Client: no manual steps needed.

terraform {
  required_version = ">= 1.9.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0"
    }
  }
}

provider "aws" {
  region = var.region
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "name" {
  type    = string
  default = "auth-at-edge-auth-only"
}

variable "enable_spa_mode" {
  description = "false (the default) is static site mode; true is SPA mode, which also maps 404 responses to index.html."
  type        = bool
  default     = false
}

variable "price_class" {
  description = "CloudFront price class: PriceClass_100, PriceClass_200 or PriceClass_All."
  type        = string
  default     = "PriceClass_200"
}

module "auth_at_edge" {
  source = "../.."

  name                           = var.name
  enable_spa_mode                = var.enable_spa_mode
  create_cloudfront_distribution = false

  # The domain names that users use to visit your distribution. If you use aliases (custom domain names) on your
  # distribution, list those here instead of, or next to, the cloudfront.net domain name.
  aliases = [aws_cloudfront_distribution.this.domain_name]

  # Illustrates passing settings to the module; the defaults are illustrations only, adjust for your application
  http_headers = {
    "Content-Security-Policy-Report-Only" = "default-src 'none'; img-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; connect-src 'self' https://*.amazonaws.com https://*.amazoncognito.com"
    "Strict-Transport-Security"           = "max-age=31536000; includeSubdomains; preload"
    "Referrer-Policy"                     = "same-origin"
    "X-XSS-Protection"                    = "1; mode=block"
    "X-Frame-Options"                     = "DENY"
    "X-Content-Type-Options"              = "nosniff"
  }
}

resource "aws_s3_bucket" "this" {
  bucket_prefix = "${var.name}-"
}

resource "aws_cloudfront_origin_access_control" "this" {
  name                              = "${var.name}-oac"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

data "aws_iam_policy_document" "bucket_policy" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.this.arn}/*"]

    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.this.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "this" {
  bucket = aws_s3_bucket.this.id
  policy = data.aws_iam_policy_document.bucket_policy.json
}

resource "aws_cloudfront_distribution" "this" {
  enabled             = true
  default_root_object = "index.html"
  price_class         = var.price_class
  # aliases = [...] (also pass these to the module, see above)

  origin {
    origin_id                = "protected-origin"
    domain_name              = aws_s3_bucket.this.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.this.id
  }

  # Dummy origin for the paths that are handled by Lambda@Edge functions, keep this as-is
  origin {
    origin_id   = "dummy-origin"
    domain_name = "will-never-be-reached.org"

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "match-viewer"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id       = "protected-origin"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    forwarded_values {
      query_string = true
      cookies {
        forward = "none"
      }
    }

    lambda_function_association {
      event_type = "viewer-request"
      lambda_arn = module.auth_at_edge.check_auth_handler
    }

    lambda_function_association {
      event_type = "origin-response"
      lambda_arn = module.auth_at_edge.http_headers_handler
    }

    # In static site mode, append index.html to paths that end with a slash: S3 doesn't do that by itself
    dynamic "lambda_function_association" {
      for_each = var.enable_spa_mode ? [] : [1]
      content {
        event_type = "origin-request"
        lambda_arn = module.auth_at_edge.trailing_slash_handler
      }
    }
  }

  # One behavior per Auth@Edge path. The paths must match the module inputs (these are the defaults).
  dynamic "ordered_cache_behavior" {
    for_each = [
      { path = "/parseauth", lambda_arn = module.auth_at_edge.parse_auth_handler },
      { path = "/refreshauth", lambda_arn = module.auth_at_edge.refresh_auth_handler },
      { path = "/signout", lambda_arn = module.auth_at_edge.sign_out_handler },
    ]
    content {
      path_pattern           = ordered_cache_behavior.value.path
      target_origin_id       = "dummy-origin"
      viewer_protocol_policy = "redirect-to-https"
      allowed_methods        = ["GET", "HEAD"]
      cached_methods         = ["GET", "HEAD"]
      compress               = true

      forwarded_values {
        query_string = true
        cookies {
          forward = "none"
        }
      }

      lambda_function_association {
        event_type = "viewer-request"
        lambda_arn = ordered_cache_behavior.value.lambda_arn
      }
    }
  }

  # In SPA mode, 404's from S3 return index.html, to enable SPA routing
  dynamic "custom_error_response" {
    for_each = var.enable_spa_mode ? [1] : []
    content {
      error_code         = 404
      response_code      = 200
      response_page_path = "/index.html"
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}

output "website_url" {
  value = "https://${aws_cloudfront_distribution.this.domain_name}"
}

output "user_pool_id" {
  description = "Illustrates reading outputs of the module"
  value       = module.auth_at_edge.user_pool_id
}
