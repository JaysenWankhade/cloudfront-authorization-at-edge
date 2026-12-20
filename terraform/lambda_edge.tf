# Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# The Lambda@Edge functions.
#
# In the CloudFormation template these were deployed in three steps:
#   1. AWS::Serverless::Function resources in the stack's own region,
#   2. custom resource UsEast1Deployment, copying them to a second stack in us-east-1 (a CloudFront requirement),
#   3. custom resource LambdaCodeUpdate (one per function), downloading the code again, adding configuration.json,
#      and publishing a version.
# Terraform does all of that directly: the deployment package is assembled locally (bundle.js + configuration.json)
# and the functions are created in us-east-1 using the per-resource "region" argument of the AWS provider.

data "aws_iam_policy_document" "lambda_edge_assume_role" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["edgelambda.amazonaws.com", "lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "lambda_edge" {
  name                 = "${var.name}-lambda-edge"
  description          = "Execution role of the Auth@Edge Lambda@Edge functions"
  assume_role_policy   = data.aws_iam_policy_document.lambda_edge_assume_role.json
  permissions_boundary = var.permissions_boundary_policy_arn != "" ? var.permissions_boundary_policy_arn : null
}

resource "aws_iam_role_policy_attachment" "lambda_edge_basic_execution" {
  role       = aws_iam_role.lambda_edge.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

# Lets check-auth read the authorization policy: that one object, nothing else in the bucket.
data "aws_iam_policy_document" "authorization_policy" {
  count = local.use_authorization_policy ? 1 : 0

  statement {
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["arn:${local.partition}:s3:::${var.authorization_policy_bucket}/${var.authorization_policy_key}"]
  }

  dynamic "statement" {
    for_each = var.authorization_policy_kms_key_arn != "" ? [var.authorization_policy_kms_key_arn] : []

    content {
      effect    = "Allow"
      actions   = ["kms:Decrypt"]
      resources = [statement.value]
    }
  }
}

resource "aws_iam_role_policy" "authorization_policy" {
  count = local.use_authorization_policy ? 1 : 0

  name   = "read-authorization-policy"
  role   = aws_iam_role.lambda_edge.id
  policy = data.aws_iam_policy_document.authorization_policy[0].json
}

data "archive_file" "lambda_edge" {
  for_each = local.lambda_edge_functions

  type        = "zip"
  output_path = "${local.build_dir}/lambda-edge-${each.key}.zip"

  # The webpack bundle, unchanged. Marked sensitive only to keep the minified code out of the plan output.
  source {
    filename = "bundle.js"
    content = sensitive(
      fileexists("${local.lambda_edge_src_dir}/${each.value.source_dir}/bundle.js")
      ? file("${local.lambda_edge_src_dir}/${each.value.source_dir}/bundle.js")
      : ""
    )
  }

  source {
    filename = "configuration.json"
    content  = local.lambda_edge_configs[each.value.config]
  }

  lifecycle {
    precondition {
      condition     = fileexists("${local.lambda_edge_src_dir}/${each.value.source_dir}/bundle.js")
      error_message = "${abspath(local.lambda_edge_src_dir)}/${each.value.source_dir}/bundle.js does not exist. Build the Lambda@Edge functions first: run \"npm ci\" and \"npm run build\" in the root of the repository."
    }
  }
}

resource "aws_lambda_function" "lambda_edge" {
  for_each = local.lambda_edge_functions

  # CloudFront requires Lambda@Edge functions to be in us-east-1, regardless of the region of the other resources.
  region = "us-east-1"

  function_name    = "${var.name}-${each.value.function_name}"
  description      = "Auth@Edge ${each.value.function_name}"
  role             = aws_iam_role.lambda_edge.arn
  handler          = "bundle.handler"
  runtime          = var.lambda_runtime
  timeout          = 5
  memory_size      = 128
  filename         = data.archive_file.lambda_edge[each.key].output_path
  source_code_hash = data.archive_file.lambda_edge[each.key].output_base64sha256

  # CloudFront needs a numbered version. Every change of the code or configuration publishes a new one.
  publish = true

  skip_destroy = var.lambda_edge_skip_destroy

  depends_on = [
    aws_iam_role_policy_attachment.lambda_edge_basic_execution,
    aws_iam_role_policy.authorization_policy,
  ]
}
