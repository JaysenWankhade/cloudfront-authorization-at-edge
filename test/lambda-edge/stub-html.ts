// SPDX-License-Identifier: MIT-0

// Import this before shared.ts: that imports an HTML template, which only webpack knows how to do
import Module from "node:module";

const internals = Module as unknown as {
  _load: (request: string, ...rest: unknown[]) => unknown;
};
const load = internals._load;
internals._load = (request, ...rest) =>
  request.endsWith(".html")
    ? { __esModule: true, default: "" }
    : load(request, ...rest);
