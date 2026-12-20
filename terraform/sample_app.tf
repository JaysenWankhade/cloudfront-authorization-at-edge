# Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Content for the S3 bucket that this module creates. Replaces custom resources StaticSite and ReactApp.
# Static site mode uploads var.static_site_dir, by default the sample site in sample-static-site/.
# SPA mode builds the sample React app from src/cfn-custom-resources/react-app, used as-is.

locals {
  static_site_dir = var.static_site_dir != "" ? var.static_site_dir : "${path.module}/sample-static-site"
  react_app_dir   = "${local.repo_root_dir}/src/cfn-custom-resources/react-app/react-app"

  # S3 key => file in static_site_dir. Templates (*.tftpl) are rendered, and uploaded without the suffix.
  static_site_files = local.deploy_sample_static_site ? {
    for f in fileset(local.static_site_dir, "**") : trimsuffix(f, ".tftpl") => f
  } : {}

  # Never add the client secret here: the rendered pages are not sensitive.
  static_site_template_variables = merge({
    sign_out_url        = var.sign_out_url
    cognito_auth_domain = local.cognito_auth_domain
    user_pool_id        = local.user_pool_id
    client_id           = local.user_pool_client_id
  }, var.static_site_template_variables)

  content_types = {
    css  = "text/css; charset=utf-8"
    html = "text/html; charset=utf-8"
    ico  = "image/vnd.microsoft.icon"
    js   = "application/javascript; charset=utf-8"
    json = "application/json; charset=utf-8"
    png  = "image/png"
    svg  = "image/svg+xml"
    txt  = "text/plain; charset=utf-8"
  }

  # The same Cache-Control values as the npm package s3-spa-upload (used by the CloudFormation custom resources) sets
  cache_control_one_min_swr_one_month = "public,max-age=60,stale-while-revalidate=2592000"
  cache_control_one_day_swr_one_month = "public,max-age=86400,stale-while-revalidate=2592000"
  cache_control_forever               = "public,max-age=31536000,immutable"

  react_app_source_files = local.deploy_sample_react_app ? sort(concat(
    tolist(fileset(local.react_app_dir, "src/**")),
    tolist(fileset(local.react_app_dir, "public/**")),
    ["package.json", "package-lock.json"],
  )) : []
}

# Static site mode: upload the pages, rendering the templates
resource "aws_s3_object" "static_site" {
  for_each = local.static_site_files

  bucket       = aws_s3_bucket.this[0].id
  key          = each.key
  content      = endswith(each.value, ".tftpl") ? templatefile("${local.static_site_dir}/${each.value}", local.static_site_template_variables) : null
  source       = endswith(each.value, ".tftpl") ? null : "${local.static_site_dir}/${each.value}"
  source_hash  = endswith(each.value, ".tftpl") ? null : filemd5("${local.static_site_dir}/${each.value}")
  content_type = lookup(local.content_types, lower(regex("[^.]*$", each.key)), "application/octet-stream")
  cache_control = (
    basename(each.key) == "index.html" ? local.cache_control_one_min_swr_one_month :
    contains(["css", "js"], lower(regex("[^.]*$", each.key))) ? local.cache_control_forever :
    contains(["png", "ico", "txt"], lower(regex("[^.]*$", each.key))) ? local.cache_control_one_day_swr_one_month :
    null
  )
}

# SPA mode: build the sample React app with the User Pool details, and upload it.
# The CloudFormation custom resource did this in a Lambda function; here it runs on the machine that runs Terraform,
# using Node.js and npm (which are needed to build the Lambda@Edge functions anyway). The upload uses the
# standard AWS credential chain (environment variables, AWS_PROFILE, ...): make sure it resolves to the same
# account that Terraform deploys to.
resource "terraform_data" "sample_react_app" {
  count = local.deploy_sample_react_app ? 1 : 0

  triggers_replace = {
    bucket        = aws_s3_bucket.this[0].id
    user_pool_id  = local.user_pool_id
    client_id     = local.user_pool_client_id
    auth_domain   = local.cognito_auth_domain
    configuration = sha256(jsonencode([var.redirect_path_sign_in, var.redirect_path_sign_out, var.sign_out_url, local.oauth_scopes, var.cookie_settings]))
    sources       = sha256(join(",", [for f in local.react_app_source_files : filesha256("${local.react_app_dir}/${f}")]))
    deploy_script = filesha256("${path.module}/scripts/deploy-react-app.mjs")
  }

  provisioner "local-exec" {
    command = "node \"${abspath("${path.module}/scripts/deploy-react-app.mjs")}\""

    environment = {
      REACT_APP_SOURCE_DIR   = abspath(local.react_app_dir)
      S3_BUCKET              = aws_s3_bucket.this[0].id
      AWS_REGION             = local.region
      USER_POOL_ARN          = local.user_pool_arn
      CLIENT_ID              = local.user_pool_client_id
      COGNITO_AUTH_DOMAIN    = local.cognito_auth_domain
      REDIRECT_PATH_SIGN_IN  = var.redirect_path_sign_in
      REDIRECT_PATH_SIGN_OUT = var.redirect_path_sign_out
      SIGN_OUT_URL           = var.sign_out_url
      OAUTH_SCOPES           = join(",", local.oauth_scopes)
      COOKIE_SETTINGS        = jsonencode(var.cookie_settings)
    }
  }

  depends_on = [
    aws_s3_bucket_server_side_encryption_configuration.this,
    aws_s3_bucket_public_access_block.this,
  ]
}
