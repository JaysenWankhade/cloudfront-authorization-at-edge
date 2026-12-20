# Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Replaces custom resource UserPoolClientUpdate: registers the redirect URLs (of the CloudFront distribution
# and of the aliases) with the User Pool Client, and removes them again on destroy or when they change.
# See helpers/user-pool-client-update/index.mjs for why this needs a Lambda function.

data "aws_iam_policy_document" "lambda_assume_role" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "user_pool_client_update" {
  statement {
    effect = "Allow"
    actions = [
      "cognito-idp:DescribeUserPoolClient",
      "cognito-idp:UpdateUserPoolClient",
    ]
    # Any User Pool in this account (and any region): when the User Pool (Client) changes,
    # the redirect URLs must be removed from the previous one as well
    resources = ["arn:${local.partition}:cognito-idp:*:${local.account_id}:userpool/*"]
  }
}

resource "aws_iam_role" "user_pool_client_update" {
  count = local.update_user_pool_client ? 1 : 0

  name                 = "${var.name}-user-pool-client-update"
  description          = "Execution role of the Auth@Edge User Pool Client update function"
  assume_role_policy   = data.aws_iam_policy_document.lambda_assume_role.json
  permissions_boundary = var.permissions_boundary_policy_arn != "" ? var.permissions_boundary_policy_arn : null
}

resource "aws_iam_role_policy_attachment" "user_pool_client_update_basic_execution" {
  count = local.update_user_pool_client ? 1 : 0

  role       = aws_iam_role.user_pool_client_update[0].name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "user_pool_client_update" {
  count = local.update_user_pool_client ? 1 : 0

  name   = "update-user-pool-client"
  role   = aws_iam_role.user_pool_client_update[0].id
  policy = data.aws_iam_policy_document.user_pool_client_update.json
}

data "archive_file" "user_pool_client_update" {
  count = local.update_user_pool_client ? 1 : 0

  type        = "zip"
  output_path = "${local.build_dir}/user-pool-client-update.zip"

  source {
    filename = "index.mjs"
    content  = file("${path.module}/helpers/user-pool-client-update/index.mjs")
  }
}

resource "aws_lambda_function" "user_pool_client_update" {
  count = local.update_user_pool_client ? 1 : 0

  function_name    = "${var.name}-UserPoolClientUpdate"
  description      = "Adds the Auth@Edge redirect URLs to the User Pool Client"
  role             = aws_iam_role.user_pool_client_update[0].arn
  handler          = "index.handler"
  runtime          = var.lambda_runtime
  timeout          = 60
  memory_size      = 128
  filename         = data.archive_file.user_pool_client_update[0].output_path
  source_code_hash = data.archive_file.user_pool_client_update[0].output_base64sha256

  depends_on = [
    aws_iam_role_policy_attachment.user_pool_client_update_basic_execution,
    aws_iam_role_policy.user_pool_client_update,
  ]
}

resource "aws_lambda_invocation" "user_pool_client_update" {
  count = local.update_user_pool_client ? 1 : 0

  function_name = aws_lambda_function.user_pool_client_update[0].function_name

  # Invoke on create, update (input changed) and destroy, so redirect URLs are also cleaned up
  lifecycle_scope = "CRUD"

  input = jsonencode({
    UserPoolArn                      = local.user_pool_arn
    UserPoolClientId                 = local.user_pool_client_id
    OAuthScopes                      = local.oauth_scopes
    CloudFrontDistributionDomainName = var.create_cloudfront_distribution ? aws_cloudfront_distribution.this[0].domain_name : ""
    RedirectPathSignIn               = var.redirect_path_sign_in
    RedirectPathSignOut              = var.redirect_path_sign_out
    AlternateDomainNames             = var.aliases
  })
}
