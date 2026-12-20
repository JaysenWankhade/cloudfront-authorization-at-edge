# Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# The complete solution, the equivalent of deploying template.yaml with SAM:
# a Cognito User Pool with hosted UI, a private S3 bucket with a static site (or, in SPA mode, the sample React app),
# a CloudFront distribution, and the Lambda@Edge functions that protect it.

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

  # Tags for all resources (the CloudFormation counterpart: stack tags)
  default_tags {
    tags = {
      Application = "cloudfront-authorization-at-edge"
      Deployment  = var.name
    }
  }
}

module "auth_at_edge" {
  source = "../.."

  name                                      = var.name
  email_address                             = var.email_address
  enable_spa_mode                           = var.enable_spa_mode
  rewrite_path_with_trailing_slash_to_index = var.rewrite_path_with_trailing_slash_to_index
  user_pool_group_name                      = var.user_pool_group_name
  log_level                                 = var.log_level
  static_site_dir                           = var.static_site_dir
  static_site_template_variables            = var.static_site_template_variables
  lambda_edge_config_overrides              = var.lambda_edge_config_overrides
  cookie_settings                           = var.cookie_settings
  http_headers                              = var.http_headers
  oauth_scopes                              = var.oauth_scopes
  authorization_policy_bucket               = var.authorization_policy_bucket
  authorization_policy_key                  = var.authorization_policy_key

  # Every other input of the module (see ../../variables.tf) can be set here as well, for example:
  # aliases             = ["www.example.com"]
  # acm_certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/..."
}
