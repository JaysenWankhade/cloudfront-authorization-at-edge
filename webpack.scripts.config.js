// Bundles the scripts that are meant to be shared: each becomes one file that only needs Node.js.
// Run it with: npm run build:manage-access

const path = require("path");
const TerserPlugin = require("terser-webpack-plugin");
const { BannerPlugin } = require("webpack");

module.exports = {
  mode: "production",
  target: "node18",
  entry: path.resolve(__dirname, "terraform/scripts/manage-access.mjs"),
  output: {
    // .cjs, so it also runs from a directory with a package.json that says "type": "module"
    filename: "manage-access.cjs",
    path: path.resolve(__dirname, "dist"),
  },
  module: {
    rules: [
      {
        test: /\.ts$/,
        loader: "ts-loader",
        options: {
          transpileOnly: true, // "npm test" checks the types
          compilerOptions: { module: "ES2022" },
        },
      },
    ],
  },
  optimization: {
    // Licenses stay in the file, as it is shared on its own
    minimizer: [new TerserPlugin({ extractComments: false })],
  },
  plugins: [
    new BannerPlugin(
      "Gives or denies people access to the sites behind CloudFront. For help, run: node manage-access.cjs --help\n" +
        "Generated from terraform/scripts/manage-access.mjs. It contains no passwords or keys."
    ),
  ],
  performance: { hints: false },
};
