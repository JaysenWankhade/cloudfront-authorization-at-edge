// SPDX-License-Identifier: MIT-0

/**
 * Authorization rules for the sites behind CloudFront: which signed-in user may open which site.
 *
 * The rules live in a JSON document, the authorization policy, that check-auth loads from S3 (see
 * authorization-policy-store.ts), so they can change without a deployment. This file only parses the policy and
 * makes decisions: it has no imports and does no I/O. terraform/scripts/validate-authorization-policy.mjs loads it
 * as is, to check a policy before it is uploaded, so keep it free of TypeScript-only syntax that Node.js can't strip
 * (enums, namespaces, parameter properties).
 *
 * A site is a top-level folder of the bucket (/banking/... is site "banking"), or, inside one of the
 * nestedSiteFolders, a folder one level down (/Microsites/foo/... is site "Microsites/foo").
 */

export const POLICY_FORMAT_VERSION = 1;

export const DEFAULT_IDP_GROUPS_CLAIM = "custom:idp_groups";

/** The claims of a verified ID token */
export type IdTokenClaims = Record<string, unknown>;

export interface CompiledPolicy {
  nestedSiteFolders: Set<string>;
  rootFilesOpen: boolean;
  openSites: Set<string>;
  deprecatedSites: Set<string>;
  groupNamesAreSites: boolean;
  groups: Map<string, Set<string>>;
  users: Map<string, Set<string>>;
  idpGroupsClaim: string;
  denyUsers: Set<string>;
  allowUnverifiedEmail: boolean;
  errorPages: { forbidden?: string; deprecated?: string };
  /** Paths that are never served, such as the policy document itself, should it live in the bucket behind CloudFront */
  reservedPaths: Set<string>;
  /** The error pages and their sites: open to every signed-in user, so redirecting to them can't loop */
  errorPagePaths: Set<string>;
  errorPageSites: Set<string>;
}

export type Decision =
  | {
      allowed: true;
      reason: "root-file" | "open-site" | "error-page" | "granted";
      site?: string;
    }
  | {
      allowed: false;
      reason:
        | "bad-request"
        | "reserved-path"
        | "denied-user"
        | "deprecated"
        | "not-granted";
      site?: string;
    };

export class PolicyValidationError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Invalid authorization policy: ${problems.join("; ")}`);
    this.name = "PolicyValidationError";
    this.problems = problems;
  }
}

const KNOWN_SETTINGS = new Set([
  "$schema",
  "formatVersion",
  "description",
  "nestedSiteFolders",
  "rootFilesOpen",
  "openSites",
  "deprecatedSites",
  "groupNamesAreSites",
  "groups",
  "users",
  "idpGroupsClaim",
  "denyUsers",
  "allowUnverifiedEmail",
  "errorPages",
]);

export function parsePolicy(
  json: string,
  options?: { reservedPaths?: Iterable<string> }
): CompiledPolicy {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (err) {
    throw new PolicyValidationError([
      `not valid JSON: ${(err as Error).message}`,
    ]);
  }
  return compilePolicy(raw, options);
}

/**
 * Checks the policy and turns it into lookup tables. Throws a PolicyValidationError that lists every problem:
 * a policy with a mistake in it is rejected as a whole, never applied in part.
 */
export function compilePolicy(
  raw: unknown,
  options: { reservedPaths?: Iterable<string> } = {}
): CompiledPolicy {
  if (!isPlainObject(raw)) {
    throw new PolicyValidationError(["the policy must be a JSON object"]);
  }
  const problems: string[] = [];

  for (const key of Object.keys(raw)) {
    // Keys that start with an underscore are free for comments
    if (!KNOWN_SETTINGS.has(key) && !key.startsWith("_")) {
      problems.push(`unknown setting "${key}"`);
    }
  }
  if (raw.formatVersion !== POLICY_FORMAT_VERSION) {
    problems.push(`formatVersion must be ${POLICY_FORMAT_VERSION}`);
  }

  const stringList = (name: string): string[] => {
    const value = raw[name];
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(isNonEmptyString)) {
      problems.push(`${name} must be a list of non-empty strings`);
      return [];
    }
    return value;
  };
  const flag = (name: string, defaultValue: boolean): boolean => {
    const value = raw[name];
    if (value === undefined) return defaultValue;
    if (typeof value !== "boolean") {
      problems.push(`${name} must be true or false`);
      return defaultValue;
    }
    return value;
  };

  const nestedSiteFolders = new Set(stringList("nestedSiteFolders"));
  for (const folder of nestedSiteFolders) {
    if (folder.includes("/") || !isValidSegment(folder) || folder === "*") {
      problems.push(
        `nestedSiteFolders: "${folder}" must be a single folder name, without slashes`
      );
    }
  }

  const sitePattern = (
    setting: string,
    site: string,
    allowEverything: boolean
  ) => {
    const problem = siteNameProblem(site, nestedSiteFolders, allowEverything);
    if (problem) problems.push(`${setting}: "${site}" ${problem}`);
    return site;
  };

  const openSites = new Set(
    stringList("openSites").map((s) => sitePattern("openSites", s, false))
  );
  const deprecatedSites = new Set(
    stringList("deprecatedSites").map((s) =>
      sitePattern("deprecatedSites", s, false)
    )
  );

  const grantMap = (name: string, normalizeKey: (key: string) => string) => {
    const result = new Map<string, Set<string>>();
    const value = raw[name];
    if (value === undefined) return result;
    if (!isPlainObject(value)) {
      problems.push(
        `${name} must be an object that maps names to lists of sites`
      );
      return result;
    }
    for (const [key, sites] of Object.entries(value)) {
      if (!Array.isArray(sites) || !sites.every(isNonEmptyString)) {
        problems.push(`${name}["${key}"] must be a list of site names`);
        continue;
      }
      // Keys that differ only in case (emails) are merged
      const normalizedKey = normalizeKey(key);
      const granted = result.get(normalizedKey) ?? new Set<string>();
      for (const site of sites) {
        granted.add(sitePattern(`${name}["${key}"]`, site, true));
      }
      result.set(normalizedKey, granted);
    }
    return result;
  };

  const groups = grantMap("groups", (key) => key);
  const users = grantMap("users", (key) => key.trim().toLowerCase());

  let idpGroupsClaim = DEFAULT_IDP_GROUPS_CLAIM;
  if (raw.idpGroupsClaim !== undefined) {
    if (typeof raw.idpGroupsClaim === "string") {
      idpGroupsClaim = raw.idpGroupsClaim;
    } else {
      problems.push(
        `idpGroupsClaim must be a string (an empty string turns it off)`
      );
    }
  }

  const reservedPaths = new Set(options.reservedPaths ?? []);

  const errorPages: CompiledPolicy["errorPages"] = {};
  const errorPagePaths = new Set<string>();
  const errorPageSites = new Set<string>();
  if (raw.errorPages !== undefined) {
    if (!isPlainObject(raw.errorPages)) {
      problems.push(`errorPages must be an object`);
    } else {
      for (const [kind, path] of Object.entries(raw.errorPages)) {
        if (kind !== "forbidden" && kind !== "deprecated") {
          problems.push(
            `errorPages: unknown page "${kind}" (use "forbidden" or "deprecated")`
          );
          continue;
        }
        const location =
          typeof path === "string" && isValidPath(path)
            ? locate(path, nestedSiteFolders)
            : undefined;
        if (!location || typeof path !== "string") {
          problems.push(
            `errorPages.${kind} must be a path that starts with a slash, such as "/error-pages/403.html"`
          );
          continue;
        }
        if (reservedPaths.has(path)) {
          problems.push(`errorPages.${kind} can't be the policy document`);
          continue;
        }
        if (
          location.site !== undefined &&
          (deprecatedSites.has(location.folder ?? location.site) ||
            matchesSite(deprecatedSites, location.site, location.folder))
        ) {
          problems.push(
            `errorPages.${kind} is in a deprecated site, so it could never be shown`
          );
          continue;
        }
        errorPages[kind] = path;
        errorPagePaths.add(path);
        if (location.site !== undefined) errorPageSites.add(location.site);
      }
    }
  }

  const policy: CompiledPolicy = {
    nestedSiteFolders,
    rootFilesOpen: flag("rootFilesOpen", true),
    openSites,
    deprecatedSites,
    groupNamesAreSites: flag("groupNamesAreSites", true),
    groups,
    users,
    idpGroupsClaim,
    denyUsers: new Set(
      stringList("denyUsers").map((u) => u.trim().toLowerCase())
    ),
    allowUnverifiedEmail: flag("allowUnverifiedEmail", false),
    errorPages,
    reservedPaths,
    errorPagePaths,
    errorPageSites,
  };

  if (problems.length) throw new PolicyValidationError(problems);
  return policy;
}

/**
 * Decides whether the signed-in user (the claims of their verified ID token) may request the URI.
 * The checks, in order:
 *   1. malformed paths (bad encoding, "." or ".." segments, empty segments) are refused,
 *   2. the policy document itself is never served,
 *   3. the error pages are open to every signed-in user,
 *   4. users in denyUsers are refused everything else,
 *   5. files in the root folder are open to every signed-in user, unless rootFilesOpen is false,
 *   6. deprecated sites are refused, for everyone,
 *   7. open sites are open to every signed-in user,
 *   8. otherwise one of the user's groups, or their email, must be granted the site.
 */
export function authorize(
  policy: CompiledPolicy,
  uri: string,
  claims: IdTokenClaims
): Decision {
  const path = decodePath(uri);
  if (path === undefined) return { allowed: false, reason: "bad-request" };
  if (policy.reservedPaths.has(path)) {
    return { allowed: false, reason: "reserved-path" };
  }
  const location = locate(path, policy.nestedSiteFolders);
  if (!location) return { allowed: false, reason: "bad-request" };
  const { site, folder } = location;

  if (
    policy.errorPagePaths.has(path) ||
    (site !== undefined && policy.errorPageSites.has(site))
  ) {
    return { allowed: true, reason: "error-page", site };
  }
  if (isDeniedUser(policy, claims)) {
    return { allowed: false, reason: "denied-user", site };
  }

  if (site === undefined) {
    if (policy.rootFilesOpen || hasGrant(policy, claims, (sites) => sites.has("*"))) {
      return { allowed: true, reason: "root-file" };
    }
    return { allowed: false, reason: "not-granted" };
  }

  if (
    policy.deprecatedSites.has(folder ?? site) ||
    matchesSite(policy.deprecatedSites, site, folder)
  ) {
    return { allowed: false, reason: "deprecated", site };
  }
  if (matchesSite(policy.openSites, site, folder)) {
    return { allowed: true, reason: "open-site", site };
  }
  if (
    hasGrant(
      policy,
      claims,
      (sites) => sites.has("*") || matchesSite(sites, site, folder),
      site
    )
  ) {
    return { allowed: true, reason: "granted", site };
  }
  return { allowed: false, reason: "not-granted", site };
}

/**
 * The groups of the user: their Cognito groups, plus, for federated users, the groups in the IdP groups claim.
 * For other users that claim can't come from an IdP, only from someone who wrote the attribute, so it doesn't count.
 */
export function userGroups(
  policy: CompiledPolicy,
  claims: IdTokenClaims
): string[] {
  const cognitoGroups = claims["cognito:groups"];
  return [
    ...(Array.isArray(cognitoGroups) ? cognitoGroups.filter(isNonEmptyString) : []),
    ...(policy.idpGroupsClaim && isFederated(claims)
      ? parseClaimList(claims[policy.idpGroupsClaim])
      : []),
  ];
}

/**
 * Reads a claim that holds a list. Cognito puts IdP attributes in the ID token as strings, so besides
 * a JSON array this accepts '["a","b"]', 'a,b', and '[a, b+c]': how Cognito writes multi-valued SAML attributes,
 * with each value form-encoded.
 */
export function parseClaimList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter(isNonEmptyString).map((v) => v.trim());
  if (typeof value !== "string") return [];
  let text = value.trim();
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parseClaimList(parsed);
    } catch {
      // Not JSON, such as [a, b]
    }
    text = text.replace(/^\[/, "").replace(/\]$/, "");
    return splitList(text).map(formDecode);
  }
  return splitList(text);
}

function splitList(text: string) {
  return text
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * The email address of the user, lowercased, if it may be used to look up grants: when Cognito marked it as
 * verified, or when the user signs in through a federated identity provider (such as Azure AD), which sets it.
 *
 * Cognito marks an email that a user changed themselves as unverified, which is why that matters. It doesn't help
 * for federated users: their email usually never is marked as verified. So they must not be able to change
 * their own attributes, which takes the OAuth scope aws.cognito.signin.user.admin. The Terraform module doesn't
 * allow that scope together with an authorization policy (see the README in terraform/).
 */
export function trustedEmail(
  policy: CompiledPolicy,
  claims: IdTokenClaims
): string | undefined {
  const email = claims.email;
  if (!isNonEmptyString(email)) return undefined;
  const verified =
    claims.email_verified === true || claims.email_verified === "true";
  if (verified || isFederated(claims) || policy.allowUnverifiedEmail) {
    return email.trim().toLowerCase();
  }
  return undefined;
}

/**
 * Whether this is a federated user: one that Cognito created at sign-in through an external identity provider.
 * Their username is "<provider name>_<user id>". The claim "identities" alone doesn't tell: a native user that is
 * linked to an external identity has it too, but may have a password, and with that can change their own attributes.
 */
function isFederated(claims: IdTokenClaims) {
  const username = claims["cognito:username"];
  let { identities } = claims;
  if (typeof identities === "string") {
    try {
      identities = JSON.parse(identities);
    } catch {
      return false;
    }
  }
  if (!isNonEmptyString(username) || !Array.isArray(identities)) return false;
  return identities.some(
    (identity) =>
      isNonEmptyString(identity?.providerName) &&
      username
        .toLowerCase()
        .startsWith(`${identity.providerName.toLowerCase()}_`)
  );
}

function formDecode(value: string) {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

function isDeniedUser(policy: CompiledPolicy, claims: IdTokenClaims) {
  if (!policy.denyUsers.size) return false;
  // Any email counts here, verified or not: a deny list must err on the side of denying
  return [claims.email, claims.sub, claims["cognito:username"]].some(
    (id) => isNonEmptyString(id) && policy.denyUsers.has(id.trim().toLowerCase())
  );
}

function hasGrant(
  policy: CompiledPolicy,
  claims: IdTokenClaims,
  grants: (sites: Set<string>) => boolean,
  site?: string
) {
  for (const group of userGroups(policy, claims)) {
    if (policy.groupNamesAreSites && site !== undefined && group === site) {
      return true;
    }
    const sites = policy.groups.get(group);
    if (sites && grants(sites)) return true;
  }
  const email = trustedEmail(policy, claims);
  const sites = email !== undefined ? policy.users.get(email) : undefined;
  return !!sites && grants(sites);
}

/** Whether the site is in the set, by name or through a "Folder/*" entry of its nested folder */
function matchesSite(sites: Set<string>, site: string, folder?: string) {
  return sites.has(site) || (folder !== undefined && sites.has(`${folder}/*`));
}

/**
 * Decodes the URI path (once, like S3 does) and refuses paths that S3, CloudFront or a browser might read
 * differently than this code: "." and ".." segments, empty segments (except a trailing slash), backslashes.
 */
export function decodePath(uri: string): string | undefined {
  let path: string;
  try {
    path = decodeURIComponent(uri);
  } catch {
    return undefined;
  }
  return isValidPath(path) ? path : undefined;
}

function isValidPath(path: string) {
  if (!path.startsWith("/") || /[\\\u0000-\u001f]/.test(path)) return false;
  const segments = path.slice(1).split("/");
  return segments.every(
    (segment, index) =>
      (segment === "" && index === segments.length - 1) ||
      isValidSegment(segment)
  );
}

function isValidSegment(segment: string) {
  return segment !== "" && segment !== "." && segment !== "..";
}

/**
 * Finds the site of a (decoded, valid) path:
 *   /index.html, /           -> no site: a file in the root folder
 *   /banking/, /banking/x/y  -> site "banking"
 *   /Microsites/foo, /Microsites/foo/x -> site "Microsites/foo" (if Microsites is a nested site folder)
 *   /Microsites/             -> site "Microsites": the nested site folder itself
 */
function locate(
  path: string,
  nestedSiteFolders: Set<string>
): { site?: string; folder?: string } | undefined {
  const segments = path.slice(1).split("/");
  if (segments.length === 1) return {};
  const [top, second] = segments;
  if (!nestedSiteFolders.has(top)) return { site: top };
  return { site: second ? `${top}/${second}` : top, folder: top };
}

function siteNameProblem(
  site: string,
  nestedSiteFolders: Set<string>,
  allowEverything: boolean
) {
  if (site === "*") {
    return allowEverything
      ? undefined
      : `(every site) is only allowed in groups and users`;
  }
  const segments = site.split("/");
  if (!segments.every(isValidSegment) || segments.length > 2) {
    return `must be a folder name such as "banking", or "<nested folder>/<name>", without leading or trailing slashes`;
  }
  if (segments.length === 2) {
    if (!nestedSiteFolders.has(segments[0])) {
      return `is in folder "${segments[0]}", which isn't listed in nestedSiteFolders, so it would never match`;
    }
    if (segments[1].includes("*") && segments[1] !== "*") {
      return `may only use "*" on its own, as in "${segments[0]}/*"`;
    }
  } else if (site.includes("*")) {
    return `may only use "*" on its own (everything) or as "<nested folder>/*"`;
  }
  return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
