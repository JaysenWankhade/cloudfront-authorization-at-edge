# Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

locals {
  protected_origin_domain_name = (
    local.use_s3_origin
    ? (local.create_s3_bucket ? aws_s3_bucket.this[0].bucket_regional_domain_name : var.s3_origin_domain_name)
    : var.custom_origin_domain_name
  )

  access_logs_bucket = (
    var.cloudfront_access_logs_bucket != "" ? var.cloudfront_access_logs_bucket :
    local.create_access_logs_bucket ? aws_s3_bucket.access_logs[0].bucket_domain_name : null
  )

  enable_access_logs = var.cloudfront_access_logs_bucket != "" || local.create_access_logs_bucket

  # The paths that are handled by a Lambda@Edge function only, and never reach an origin.
  # A list, not a map, because the order of cache behaviors determines their precedence.
  lambda_edge_only_paths = [
    { path_pattern = var.redirect_path_sign_in, function = "parse_auth" },
    { path_pattern = var.redirect_path_auth_refresh, function = "refresh_auth" },
    { path_pattern = var.sign_out_url, function = "sign_out" },
  ]
}

resource "aws_cloudfront_origin_access_control" "this" {
  count = local.use_s3_origin ? 1 : 0

  name                              = "${var.name}-s3-origin"
  description                       = "Auth@Edge access to ${local.protected_origin_domain_name}"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_distribution" "this" {
  count = var.create_cloudfront_distribution ? 1 : 0

  enabled             = true
  comment             = "Auth@Edge (${var.name})"
  default_root_object = var.default_root_object != "" ? var.default_root_object : null
  web_acl_id          = var.web_acl_id != "" ? var.web_acl_id : null
  aliases             = length(var.aliases) > 0 ? var.aliases : null
  http_version        = "http2"
  price_class         = "PriceClass_All"

  origin {
    origin_id                = "protected-origin"
    domain_name              = local.protected_origin_domain_name
    origin_access_control_id = local.use_s3_origin ? aws_cloudfront_origin_access_control.this[0].id : null

    dynamic "s3_origin_config" {
      for_each = local.use_s3_origin ? [1] : []
      content {
        # With an Origin Access Control (instead of an Origin Access Identity), the OAI must be empty
        origin_access_identity = ""
      }
    }

    dynamic "custom_origin_config" {
      for_each = local.use_s3_origin ? [] : [1]
      content {
        http_port              = 80
        https_port             = 443
        origin_protocol_policy = "https-only"
        origin_ssl_protocols   = ["TLSv1.2"]
      }
    }

    dynamic "custom_header" {
      for_each = !local.use_s3_origin && local.custom_origin_header ? [1] : []
      content {
        name  = var.custom_origin_header_name
        value = var.custom_origin_header_value
      }
    }
  }

  # Requests for the paths handled by Lambda@Edge functions are answered at the edge. This origin is never reached.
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
      lambda_arn = aws_lambda_function.lambda_edge["check_auth"].qualified_arn
    }

    lambda_function_association {
      event_type = "origin-response"
      lambda_arn = aws_lambda_function.lambda_edge["http_headers"].qualified_arn
    }

    dynamic "lambda_function_association" {
      for_each = local.rewrite_trailing_slash ? [1] : []
      content {
        event_type = "origin-request"
        lambda_arn = aws_lambda_function.lambda_edge["trailing_slash"].qualified_arn
      }
    }
  }

  dynamic "ordered_cache_behavior" {
    for_each = local.lambda_edge_only_paths
    content {
      path_pattern           = ordered_cache_behavior.value.path_pattern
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
        lambda_arn = aws_lambda_function.lambda_edge[ordered_cache_behavior.value.function].qualified_arn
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

  dynamic "logging_config" {
    for_each = local.enable_access_logs ? [1] : []
    content {
      bucket = local.access_logs_bucket
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = length(var.aliases) == 0
    acm_certificate_arn            = length(var.aliases) > 0 ? var.acm_certificate_arn : null
    minimum_protocol_version       = length(var.aliases) > 0 ? var.minimum_protocol_version : null
    ssl_support_method             = length(var.aliases) > 0 ? var.ssl_support_method : null
  }

  depends_on = [aws_s3_bucket_ownership_controls.access_logs]
}
