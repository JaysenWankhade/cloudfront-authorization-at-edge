// SPDX-License-Identifier: MIT-0

/**
 * Keeps the authorization policy in memory, so deciding a request never waits for the network.
 *
 *  - For refreshAfterMs after a successful check, the copy in memory is used as is.
 *  - After that, the copy is still used, while a check runs in the background: a conditional GET, which costs
 *    little when nothing changed (HTTP 304). Lambda pauses the container between requests, so a background
 *    check may finish during a later request.
 *  - After maxAgeMs without a successful check, a request waits for the check before it is decided.
 *  - A failed check, or a new document that isn't valid, never replaces the copy in memory (the last good one):
 *    a broken upload doesn't lock everyone out, or let everyone in. Without any good copy, get() throws, and
 *    check-auth refuses access (fails closed).
 */

import { CompiledPolicy, parsePolicy } from "./authorization";
import { getS3Object } from "./s3-object";

export interface AuthorizationPolicyConfig {
  bucket: string;
  key: string;
  region: string;
  refreshSeconds?: number;
  maxAgeSeconds?: number;
}

export type PolicyFetchResult =
  | { notModified: true }
  | { notModified: false; body: string; etag?: string };

interface Logger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface PolicyStoreOptions {
  /** Fetches the document; etag is that of the last document fetched, for a conditional request */
  fetch: (etag: string | undefined) => Promise<PolicyFetchResult>;
  /** Parses and checks the document; throws if it isn't valid */
  compile: (body: string) => CompiledPolicy;
  refreshAfterMs: number;
  maxAgeMs: number;
  /** After a failed check, the time until the next attempt */
  retryAfterMs: number;
  /** A check that has been running this long is given up on, e.g. because Lambda paused the container meanwhile */
  checkTimeoutMs: number;
  /** For log messages: where the document comes from */
  source: string;
  logger: Logger;
  now?: () => number;
}

export class PolicyStore {
  private readonly options: PolicyStoreOptions;
  private readonly now: () => number;
  private policy?: CompiledPolicy;
  /** Time of the last successful check (HTTP 200 with a valid document, or 304) */
  private checkedAt = -Infinity;
  /** ETag of the last document fetched, valid or not, so an invalid one isn't downloaded over and over */
  private etag?: string;
  private nextAttemptAt = -Infinity;
  private lastError?: unknown;
  private attempt?: { id: number; startedAt: number; promise: Promise<void> };
  private attempts = 0;

  constructor(options: PolicyStoreOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  /** Starts loading the policy without waiting for it, e.g. during a cold start */
  prefetch() {
    this.get().catch(() => undefined);
  }

  async get(): Promise<CompiledPolicy> {
    const age = this.now() - this.checkedAt;
    if (this.policy && age < this.options.refreshAfterMs) {
      return this.policy;
    }
    if (this.policy && age < this.options.maxAgeMs) {
      this.check().catch(() => undefined); // in the background, errors are logged in check()
      return this.policy;
    }
    try {
      await this.check();
    } catch (err) {
      if (!this.policy) throw err;
      this.options.logger.warn(
        `Using the authorization policy as last loaded, ${Math.round(age / 1000)} seconds ago, because it could not be checked for changes:`,
        err
      );
    }
    if (!this.policy) {
      throw new Error(`No valid authorization policy at ${this.options.source}`);
    }
    return this.policy;
  }

  private check(): Promise<void> {
    const now = this.now();
    if (this.attempt && now - this.attempt.startedAt < this.options.checkTimeoutMs) {
      return this.attempt.promise;
    }
    if (now < this.nextAttemptAt) {
      return Promise.reject(this.lastError);
    }
    const id = ++this.attempts;
    const promise = this.load(id).then(
      () => {
        if (id !== this.attempts) return;
        this.attempt = undefined;
        this.lastError = undefined;
        this.nextAttemptAt = -Infinity;
      },
      (err) => {
        if (id !== this.attempts) throw err;
        this.attempt = undefined;
        this.lastError = err;
        this.nextAttemptAt = this.now() + this.options.retryAfterMs;
        this.options.logger.error(
          `Failed to load the authorization policy from ${this.options.source}:`,
          err
        );
        throw err;
      }
    );
    this.attempt = { id, startedAt: now, promise };
    return promise;
  }

  private async load(id: number) {
    const result = await this.options.fetch(this.etag);
    if (id !== this.attempts) return; // a newer attempt took over
    if (result.notModified) {
      this.checkedAt = this.now();
      if (!this.policy) {
        // Unchanged, but the document was not valid when it was fetched before
        throw this.lastError ?? new Error("The authorization policy is not valid");
      }
      return;
    }
    this.etag = result.etag;
    let policy: CompiledPolicy;
    try {
      policy = this.options.compile(result.body);
    } catch (err) {
      // Keep the last good policy, and don't download this document again until it changes
      this.checkedAt = this.now();
      if (this.policy) {
        this.options.logger.error(
          `Ignoring the new authorization policy at ${this.options.source} (ETag ${result.etag}), keeping the previous one:`,
          err
        );
        return;
      }
      throw err;
    }
    this.policy = policy;
    this.checkedAt = this.now();
    this.options.logger.info(
      `Loaded the authorization policy from ${this.options.source} (ETag ${result.etag})`
    );
  }
}

const DEFAULT_REFRESH_SECONDS = 60;
const DEFAULT_MAX_AGE_SECONDS = 600;
// Lambda@Edge gives a viewer request function 5 seconds in all. A request that waits for the policy waits for
// at most this long, so there's time left to answer it.
const CHECK_TIMEOUT_MS = 2500;

export function createS3PolicyStore(
  config: AuthorizationPolicyConfig,
  logger: Logger
) {
  // Should the document be in the bucket behind CloudFront, it is never served
  const reservedPaths = [`/${config.key}`];
  return new PolicyStore({
    fetch: async (etag) => {
      const res = await getS3Object({
        bucket: config.bucket,
        key: config.key,
        region: config.region,
        ifNoneMatch: etag,
        timeoutMs: CHECK_TIMEOUT_MS,
      });
      return res.status === 304
        ? { notModified: true }
        : { notModified: false, body: res.body.toString("utf8"), etag: res.etag };
    },
    compile: (body) => parsePolicy(body, { reservedPaths }),
    refreshAfterMs: (config.refreshSeconds ?? DEFAULT_REFRESH_SECONDS) * 1000,
    maxAgeMs: (config.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS) * 1000,
    retryAfterMs: 5000,
    checkTimeoutMs: CHECK_TIMEOUT_MS + 500,
    source: `s3://${config.bucket}/${config.key}`,
    logger,
  });
}
