# Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# The Cognito User Pool, Client, Domain, Group and User. Only created when no pre-existing User Pool is provided.

resource "aws_cognito_user_pool" "this" {
  count = local.create_user_pool ? 1 : 0

  name                = var.name
  username_attributes = ["email"]

  admin_create_user_config {
    allow_admin_create_user_only = true
  }
}

resource "aws_cognito_user_pool_client" "this" {
  count = local.create_user_pool ? 1 : 0

  name                                 = var.name
  user_pool_id                         = aws_cognito_user_pool.this[0].id
  prevent_user_existence_errors        = "ENABLED"
  generate_secret                      = !var.enable_spa_mode
  allowed_oauth_scopes                 = local.oauth_scopes
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  supported_identity_providers         = ["COGNITO"]

  # Cognito requires at least one callback URL when OAuth is enabled. The real redirect URLs contain the CloudFront
  # domain name, which depends (via the Lambda@Edge configuration) on this client's ID. To break that cycle, the
  # client starts out with a sentinel URL that is swapped for the real ones by the user-pool-client-update helper
  # (see user_pool_client_update.tf), just like the CloudFormation template did.
  callback_urls = ["https://example.com/will-be-replaced"]
  logout_urls   = ["https://example.com/will-be-replaced"]

  lifecycle {
    ignore_changes = [callback_urls, logout_urls]
  }
}

# Replaces the domain prefix "auth-<stack id suffix>" of the CloudFormation template with a random suffix.
# Hexadecimal characters can't spell the words that Cognito doesn't allow in domain prefixes (aws, amazon, cognito).
resource "random_id" "user_pool_domain" {
  count = local.create_user_pool ? 1 : 0

  byte_length = 8
}

resource "aws_cognito_user_pool_domain" "this" {
  count = local.create_user_pool ? 1 : 0

  domain       = "auth-${random_id.user_pool_domain[0].hex}"
  user_pool_id = aws_cognito_user_pool.this[0].id
}

resource "aws_cognito_user_group" "this" {
  count = local.create_user_pool_group ? 1 : 0

  name         = var.user_pool_group_name
  user_pool_id = aws_cognito_user_pool.this[0].id
}

resource "aws_cognito_user" "this" {
  count = local.create_user ? 1 : 0

  user_pool_id             = aws_cognito_user_pool.this[0].id
  username                 = var.email_address
  desired_delivery_mediums = ["EMAIL"]

  attributes = {
    email = var.email_address
  }
}

resource "aws_cognito_user_in_group" "this" {
  count = local.attach_user_to_group ? 1 : 0

  user_pool_id = aws_cognito_user_pool.this[0].id
  group_name   = aws_cognito_user_group.this[0].name
  username     = aws_cognito_user.this[0].username
}

# Replaces custom resource UserPoolDomainLookup, for a pre-existing User Pool in this account (in any region)
data "aws_cognito_user_pool" "existing" {
  count = local.lookup_auth_domain ? 1 : 0

  region       = local.user_pool_region
  user_pool_id = local.user_pool_id

  lifecycle {
    postcondition {
      condition     = try(length(self.custom_domain) > 0, false) || try(length(self.domain) > 0, false)
      error_message = "User Pool ${local.user_pool_arn} does not have a domain set up yet. Configure a domain for it, or specify user_pool_auth_domain."
    }
  }
}

# Replaces custom resource ClientSecretRetrieval, for a pre-existing User Pool Client in this account (in any region)
data "aws_cognito_user_pool_client" "existing" {
  count = local.lookup_client_secret ? 1 : 0

  region       = local.user_pool_region
  user_pool_id = local.user_pool_id
  client_id    = var.user_pool_client_id

  lifecycle {
    postcondition {
      condition     = try(length(self.client_secret) > 0, false)
      error_message = "User Pool Client ${var.user_pool_client_id} is not set up with a client secret, which static site mode (enable_spa_mode = false) requires."
    }
  }
}
