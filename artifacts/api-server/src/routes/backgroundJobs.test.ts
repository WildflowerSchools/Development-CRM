import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  keys: vi.fn(),
}));
vi.mock("../lib/backgroundJobs", () => ({ runDueBackgroundJobs: mocks.run }));
vi.mock("jose", async (original) => ({
  ...(await original<typeof import("jose")>()),
  createRemoteJWKSet: () => mocks.keys,
}));

import router, { BACKGROUND_JOBS_WAKE_PATH } from "./backgroundJobs";

const ours = {
  iss: "https://token.actions.githubusercontent.com",
  aud: "wfcrm-background-jobs",
  repository_id: "1299795544",
  ref: "refs/heads/main",
};
let github: CryptoKeyPair;
let server: Server;
let url: string;

const sign = (
  claims: Record<string, string> = {},
  { key = github.privateKey, expires = "5m" } = {},
) =>
  new SignJWT({ ...ours, ...claims })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuedAt()
    .setExpirationTime(expires)
    .sign(key);
const wake = (token?: string) =>
  fetch(url, {
    method: "POST",
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

beforeAll(async () => {
  github = await generateKeyPair("RS256");
  mocks.keys.mockImplementation(
    createLocalJWKSet({ keys: [await exportJWK(github.publicKey)] }),
  );
  const app = express().use("/api", router);
  server = await new Promise<Server>((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api${BACKGROUND_JOBS_WAKE_PATH}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  mocks.run.mockReset().mockResolvedValue({
    succeeded: ["stripe_sync"],
    failed: [],
    unfinished: [],
  });
});

it("runs the due jobs for our workflow on main", async () => {
  const res = await wake(await sign());
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    succeeded: ["stripe_sync"],
    failed: [],
    unfinished: [],
  });
});

it("refuses everyone else", async () => {
  const stranger = await generateKeyPair("RS256");
  const refused = [
    undefined,
    "not-a-token",
    await sign({}, { key: stranger.privateKey }),
    await sign({}, { expires: "-5m" }),
    await sign({ repository_id: "1" }),
    await sign({ ref: "refs/pull/1/merge" }),
    await sign({ aud: "someone-else" }),
    await sign({ iss: "https://example.com" }),
  ];
  for (const token of refused) expect((await wake(token)).status).toBe(401);
  expect(mocks.run).not.toHaveBeenCalled();
});
