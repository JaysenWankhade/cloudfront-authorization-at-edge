# Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Reuse Auth@Edge with a pre-existing User Pool and Client (the Terraform version of
# example-serverless-app-reuse/reuse-with-existing-user-pool.yaml).
#
# For the sake of a self-contained example, the User Pool and Client are created here as well. You could instead
# use a pre-existing User Pool and Client from another Terraform configuration, and from another region.

terraform {
  required_version = ">= 1.9.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 3.5"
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
  default = "auth-at-edge-existing-pool"
}

variable "enable_spa_mode" {
  description = "false (the default) is static site mode, which requires a client secret; true is SPA mode."
  type        = bool
  default     = false
}

variable "oauth_scopes" {
  type    = list(string)
  default = ["phone", "email", "profile", "openid", "aws.cognito.signin.user.admin"]
}

resource "aws_cognito_user_pool" "this" {
  name                = var.name
  username_attributes = ["email"]

  admin_create_user_config {
    allow_admin_create_user_only = true
  }
}

resource "aws_cognito_user_pool_client" "this" {
  name                                 = var.name
  user_pool_id                         = aws_cognito_user_pool.this.id
  prevent_user_existence_errors        = "ENABLED"
  generate_secret                      = !var.enable_spa_mode
  allowed_oauth_scopes                 = var.oauth_scopes
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  supported_identity_providers         = ["COGNITO"]

  # This sentinel value is replaced by Auth@Edge with the CloudFront domain name (because the User Pool is in this
  # AWS account). Terraform must ignore the URLs from then on, or it would revert them.
  callback_urls = ["https://example.com/will-be-replaced"]
  logout_urls   = ["https://example.com/will-be-replaced"]

  lifecycle {
    ignore_changes = [callback_urls, logout_urls]
  }
}

resource "random_id" "domain" {
  byte_length = 8
}

resource "aws_cognito_user_pool_domain" "this" {
  domain       = "auth-${random_id.domain.hex}"
  user_pool_id = aws_cognito_user_pool.this.id
}

module "auth_at_edge" {
  source = "../.."

  name                = var.name
  enable_spa_mode     = var.enable_spa_mode
  oauth_scopes        = var.oauth_scopes
  user_pool_arn       = aws_cognito_user_pool.this.arn
  user_pool_client_id = aws_cognito_user_pool_client.this.id

  # For a User Pool in this AWS account the domain is looked up automatically when you leave this out. It is
  # passed here only because the domain is created in this same configuration, so it might not exist yet when
  # the lookup runs. For a User Pool in another AWS account, this is required.
  user_pool_auth_domain = "${aws_cognito_user_pool_domain.this.domain}.auth.${var.region}.amazoncognito.com"

  # For a User Pool in another AWS account, also provide the client secret (static site mode only):
  # user_pool_client_secret = "..."
}

output "website_url" {
  value = module.auth_at_edge.website_url
}

output "redirect_uris_sign_in" {
  value = module.auth_at_edge.redirect_uris_sign_in
}
