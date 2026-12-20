// SPDX-License-Identifier: MIT-0

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { parsePolicy } from "../../src/lambda-edge/shared/authorization";
import {
  PolicyFetchResult,
  PolicyStore,
} from "../../src/lambda-edge/shared/authorization-policy-store";

const policyWith = (site: string) =>
  JSON.stringify({ formatVersion: 1, openSites: [site] });

/** A store with a fake clock, and an S3 stand-in whose answers the test controls */
function setup() {
  let now = 1_000_000;
  const requests: (string | undefined)[] = [];
  const object = { body: policyWith("v1"), etag: '"1"' };
  let failure: Error | undefined;
  let hang = false;
  const logs: string[] = [];
  const log = (level: string) => (...args: unknown[]) =>
    logs.push(`${level}: ${args.map(String).join(" ")}`);

  const store = new PolicyStore({
    fetch: async (etag): Promise<PolicyFetchResult> => {
      requests.push(etag);
      if (hang) return new Promise(() => undefined);
      if (failure) throw failure;
      if (etag === object.etag) return { notModified: true };
      return { notModified: false, body: object.body, etag: object.etag };
    },
    compile: (body) => parsePolicy(body),
    refreshAfterMs: 60_000,
    maxAgeMs: 600_000,
    retryAfterMs: 5_000,
    checkTimeoutMs: 3_000,
    source: "s3://bucket/key",
    logger: { info: log("info"), warn: log("warn"), error: log("error") },
    now: () => now,
  });
  return {
    store,
    requests,
    logs,
    advance: (ms: number) => (now += ms),
    upload: (body: string, etag: string) => Object.assign(object, { body, etag }),
    fail: (err?: Error) => (failure = err),
    hang: (value: boolean) => (hang = value),
  };
}

const openSite = async (store: PolicyStore) => [...(await store.get()).openSites][0];
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("PolicyStore", () => {
  test("loads once, then answers from memory until refreshAfterMs has passed", async () => {
    const s = setup();
    assert.equal(await openSite(s.store), "v1");
    s.advance(59_000);
    assert.equal(await openSite(s.store), "v1");
    assert.deepEqual(s.requests, [undefined]);
  });

  test("after refreshAfterMs, answers from memory and checks in the background, with the ETag", async () => {
    const s = setup();
    await s.store.get();
    s.upload(policyWith("v2"), '"2"');
    s.advance(61_000);
    assert.equal(await openSite(s.store), "v1"); // not waiting for the check
    await settle();
    assert.deepEqual(s.requests, [undefined, '"1"']);
    assert.equal(await openSite(s.store), "v2");
  });

  test("an unchanged document (304) keeps the policy and counts as a check", async () => {
    const s = setup();
    await s.store.get();
    s.advance(61_000);
    await s.store.get();
    await settle();
    s.advance(30_000);
    await s.store.get();
    assert.deepEqual(s.requests, [undefined, '"1"']);
  });

  test("after maxAgeMs, a request waits for the check", async () => {
    const s = setup();
    await s.store.get();
    s.upload(policyWith("v2"), '"2"');
    s.advance(601_000);
    assert.equal(await openSite(s.store), "v2");
  });

  test("a failed check keeps the last good policy, and is retried after retryAfterMs, not sooner", async () => {
    const s = setup();
    await s.store.get();
    s.fail(new Error("S3 is down"));
    s.advance(601_000);
    assert.equal(await openSite(s.store), "v1");
    assert.equal(await openSite(s.store), "v1");
    assert.equal(s.requests.length, 2);
    s.advance(5_001);
    s.fail(undefined);
    s.upload(policyWith("v2"), '"2"');
    assert.equal(await openSite(s.store), "v2");
    assert.ok(s.logs.some((l) => l.startsWith("error: Failed to load")));
  });

  test("without any good policy, get() fails (so check-auth fails closed)", async () => {
    const s = setup();
    s.fail(new Error("AccessDenied"));
    await assert.rejects(s.store.get(), /AccessDenied/);
    await assert.rejects(s.store.get(), /AccessDenied/); // retry not due yet: no new request
    assert.equal(s.requests.length, 1);
    s.advance(5_001);
    s.fail(undefined);
    assert.equal(await openSite(s.store), "v1");
  });

  test("an invalid new document is ignored, and not downloaded again until it changes", async () => {
    const s = setup();
    await s.store.get();
    s.upload("{ not json", '"bad"');
    s.advance(601_000);
    assert.equal(await openSite(s.store), "v1");
    assert.ok(s.logs.some((l) => l.includes("Ignoring the new authorization policy")));
    s.advance(61_000);
    await s.store.get();
    await settle();
    assert.deepEqual(s.requests, [undefined, '"1"', '"bad"']);
    s.upload(policyWith("v3"), '"3"');
    s.advance(61_000);
    await s.store.get();
    await settle();
    assert.equal(await openSite(s.store), "v3");
  });

  test("an invalid first document fails, also when S3 later says it's unchanged", async () => {
    const s = setup();
    s.upload(JSON.stringify({ formatVersion: 1, typo: true }), '"bad"');
    await assert.rejects(s.store.get(), /unknown setting "typo"/);
    s.advance(5_001);
    await assert.rejects(s.store.get(), /unknown setting "typo"/);
    assert.deepEqual(s.requests, [undefined, '"bad"']);
  });

  test("a check that hangs (e.g. Lambda paused the container) is given up on after checkTimeoutMs", async () => {
    const s = setup();
    await s.store.get();
    s.hang(true);
    s.advance(61_000);
    await s.store.get(); // starts a background check that never finishes
    s.advance(1_000);
    await s.store.get(); // reuses the running check
    assert.equal(s.requests.length, 2);
    s.hang(false);
    s.upload(policyWith("v2"), '"2"');
    s.advance(3_000);
    await s.store.get(); // the hanging check is too old now: a new one starts
    await settle();
    assert.equal(s.requests.length, 3);
    assert.equal(await openSite(s.store), "v2");
  });

  test("concurrent requests share one check", async () => {
    const s = setup();
    const results = await Promise.all([s.store.get(), s.store.get(), s.store.get()]);
    assert.equal(new Set(results).size, 1);
    assert.equal(s.requests.length, 1);
  });
});
