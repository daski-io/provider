import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { recoverMessageAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Status reuse v1, the provider side, through the real status route, handler
 * and signing path over scripted claim rows. A long-lived question (more than
 * 120 s left, which only a gateway that accepts old observations sends) gets
 * the order's earlier signed answer, byte for byte, while nothing but
 * operations.observedAt changed. A short question is signed afresh, as
 * before. Every 200 status answer carries daski-status-reuse: 1.
 */

const NOW = Date.parse("2026-12-07T12:00:00Z") / 1_000;
const DAY = 86_400;
const ORDER_ID = "ord_00000000-0000-4000-8000-0000000000e1";
const OTHER_ORDER_ID = "ord_00000000-0000-4000-8000-0000000000e2";
const DISPATCH_HASH = `0x${"5e".repeat(32)}` as Hex;
const PAYER = `0x${"ab".repeat(20)}` as Address;

const h = vi.hoisted(() => ({
  query: null as unknown as (sql: string, params?: unknown[]) => Promise<unknown>,
  claims: new Map<string, Record<string, unknown>>(),
  // Every claim read stamps a later database time.
  reads: 0,
  signatures: 0,
  failSigning: false,
  failLookup: false,
  // When set, the next signature waits for it: a read that finishes late.
  hold: null as Promise<void> | null,
  held: false,
}));
vi.mock("../src/core/db/pool.js", () => ({
  pool: { query: (sql: string, params?: unknown[]) => h.query(sql, params), connect: vi.fn() },
  checkDatabase: async () => true,
}));

import { setProviderIdentityStatus, setRailStatus } from "../src/core/health.js";
import { createApp } from "../src/core/server.js";
import { clearServicesForTests, registerService } from "../src/core/serviceRegistry/registry.js";
import { canonicalHash } from "../src/core/standardRail/canonical.js";
import {
  forgetStatusAnswers,
  signDispatchSnapshot,
  type DispatchSnapshot,
  type ProviderResponseSigner,
} from "../src/core/standardRail/dispatchResponse.js";
import { answerDispatchStatus } from "../src/core/standardRail/dispatchStatus.js";
import type { ProviderTransaction } from "../src/core/standardRail/transactionStore.js";
import {
  STATUS_ANSWERS_KEPT,
  STATUS_QUERY_MAX_LIFETIME_SECONDS,
  STATUS_REUSE_HEADER,
  STATUS_REUSE_MIN_REMAINING_SECONDS,
  StatusAnswerMemory,
} from "../src/core/standardRail/statusReuse.js";
import { gatewayLifecycleCall, LIFECYCLE_HEADERS } from "./gatewayLifecycleWire.js";
import {
  acceptDispatchSnapshotAsGateway,
  gatewayQuoteRequest,
  providerAuthority,
  providerKey,
  signGatewayEnvelope,
} from "./gatewayWire.js";
import { echoService, gatewayListing, railConfig, railOutcome } from "./standardRailServiceFixture.js";

const otherKey = `0x${"4d".repeat(32)}` as Hex;
const result = { status: "completed" as const, message: "Echo completed." };
const frozen = (value: unknown) => Buffer.from(canonicalHash(value).slice(2), "hex");

/** A stored claim; `observed_at` is stamped by each read. */
function claim(orderId = ORDER_ID, overrides: Partial<ProviderTransaction> = {}): Record<string, unknown> {
  return {
    id: `task-${orderId.slice(-2)}`,
    gateway_audience: "https://gateway.example",
    order_id: orderId,
    dispatch_hash: Buffer.from(DISPATCH_HASH.slice(2), "hex"),
    payer: PAYER,
    service_slug: "dummy",
    skill_id: "echo",
    listing_manifest_hash: Buffer.from(railOutcome().listingManifestHash.slice(2), "hex"),
    state: "executing",
    result: null,
    result_hash: null,
    created_at: new Date((NOW - 900) * 1_000),
    completed_at: null,
    operations_revision: 0,
    operations_projection: { fulfillment: null, support: null, recovery: null },
    job_phase: null,
    ...overrides,
  };
}

function completed(orderId = ORDER_ID, answer: unknown = result, completedAt = NOW - 600) {
  return claim(orderId, {
    state: "completed",
    result: answer as ProviderTransaction["result"],
    result_hash: frozen(answer),
    completed_at: new Date(completedAt * 1_000),
  });
}

async function answerQuery(sql: string, params: unknown[] = []) {
  if (String(sql).includes("count(*)")) return { rows: [{ count: "0" }] };
  if (String(sql).includes("WHERE gateway_audience=$1 AND order_id=$2")) {
    if (h.failLookup) throw new Error("database unavailable");
    const stored = h.claims.get(String(params[1]));
    if (!stored) return { rows: [] };
    h.reads += 1;
    return { rows: [{ ...stored, gateway_audience: params[0], observed_at: String(NOW + h.reads) }] };
  }
  return { rows: [{ tokens: 1 }], rowCount: 1 };
}

/** A signer with one key for both roles unless `terminalKey` is given, counting every signature. */
function countingSigner(key: Hex, terminalKey: Hex = key): ProviderResponseSigner {
  const authority = privateKeyToAccount(key);
  const terminal = privateKeyToAccount(terminalKey);
  const signWith = (account: typeof authority) => async (digest: Hex) => {
    if (h.failSigning) throw new Error("signer unavailable");
    h.signatures += 1;
    const hold = h.hold;
    h.hold = null;
    if (hold) {
      h.held = true;
      await hold;
    }
    return account.signMessage({ message: { raw: digest } });
  };
  return {
    authorityAddress: authority.address,
    terminalAddress: terminal.address,
    authority: signWith(authority),
    terminal: signWith(terminal),
  };
}

const signer = countingSigner(providerKey);
let server: Server;
let origin: string;

beforeAll(async () => {
  server = createApp(railConfig(), { dispatch: { signer } }).listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  // Fake only the wall clock, so the server, promises and sockets run as usual.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1_000);
  forgetStatusAnswers();
  h.query = answerQuery;
  h.claims.clear();
  h.claims.set(ORDER_ID, claim());
  Object.assign(h, { reads: 0, signatures: 0, failSigning: false, failLookup: false, hold: null, held: false });
  clearServicesForTests();
  registerService(echoService());
  setProviderIdentityStatus(true);
  setRailStatus(true);
});

afterEach(() => {
  vi.useRealTimers();
});

/** A status question issued and valid until the given offsets from NOW, signed by the gateway. */
async function question(
  window: { issuedAt?: number; validBefore: number },
  payload: Record<string, unknown> = {},
  overrides: Partial<Parameters<typeof signGatewayEnvelope>[0]> = {},
) {
  const issuedAt = NOW + (window.issuedAt ?? 0);
  const validBefore = NOW + window.validBefore;
  return await signGatewayEnvelope({
    artifactType: "DispatchStatusQueryV1",
    issuedAt,
    validBefore,
    payload: { orderId: ORDER_ID, dispatchHash: DISPATCH_HASH, issuedAt, validBefore, ...payload },
    ...overrides,
  });
}

/** The gateway with status reuse: one question valid 30 days. */
const longLived = (payload: Record<string, unknown> = {}) => question({ validBefore: 30 * DAY }, payload);
/** The gateway without it: a question valid 60 seconds. */
const shortLived = (payload: Record<string, unknown> = {}) => question({ validBefore: 60 }, payload);

async function post(path: string, body: unknown, headers: Record<string, string> = {}, base = origin) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, reuse: response.headers.get(STATUS_REUSE_HEADER), text: await response.text() };
}

const poll = async (query: unknown) => post("/standard-rail/dispatch/status", { query });
const parse = (text: string) => JSON.parse(text) as DispatchSnapshot;

/**
 * Accepted as the gateway accepts it at the answer's own observation time:
 * signed by `authority`, its attestation by `terminal`, both over the
 * dispatch hash exactly as the answer spells it.
 */
async function expectSigned(answer: DispatchSnapshot, authority: Address = providerAuthority, terminal = authority) {
  await acceptDispatchSnapshotAsGateway({
    value: answer,
    dispatchHash: answer.dispatchHash,
    providerAuthorityKey: authority,
    providerTerminalAttestationKey: terminal,
    now: answer.operations.observedAt,
  });
}

describe("status questions under status reuse v1", () => {
  it("accepts a question valid up to 31 days and refuses one valid a second longer", async () => {
    expect(STATUS_QUERY_MAX_LIFETIME_SECONDS).toBe(31 * DAY);
    for (const validBefore of [60, 121, 30 * DAY, STATUS_QUERY_MAX_LIFETIME_SECONDS]) {
      const answer = await poll(await question({ validBefore }));
      expect([answer.status, answer.reuse], `valid ${validBefore} s`).toEqual([200, "1"]);
      await expectSigned(parse(answer.text));
    }
    const tooLong = await poll(await question({ validBefore: STATUS_QUERY_MAX_LIFETIME_SECONDS + 1 }));
    expect([tooLong.status, JSON.parse(tooLong.text), tooLong.reuse])
      .toEqual([400, { error: "dispatch_status_rejected", reason: "query_invalid" }, null]);
  });

  it("accepts a question issued up to 31 days ago and refuses an older one", async () => {
    const oldest = -STATUS_QUERY_MAX_LIFETIME_SECONDS;
    expect((await poll(await question({ issuedAt: oldest, validBefore: DAY }))).status).toBe(200);
    expect((await poll(await question({ issuedAt: -30 * DAY + 3_600, validBefore: 3_600 }))).status).toBe(200);
    const tooOld = await poll(await question({ issuedAt: oldest - 1, validBefore: DAY }));
    expect([tooOld.status, JSON.parse(tooOld.text), tooOld.reuse])
      .toEqual([400, { error: "dispatch_status_rejected", reason: "query_invalid" }, null]);
  });

  it("keeps every other check of the question, before any lookup", async () => {
    for (const query of [
      await question({ issuedAt: -DAY, validBefore: 0 }),
      await question({ issuedAt: 31, validBefore: DAY }),
      // Inverted and empty windows, each within the clock skew and unexpired.
      await question({ issuedAt: 10, validBefore: 5 }),
      await question({ issuedAt: 5, validBefore: 5 }),
      await question({ validBefore: DAY }, { validBefore: NOW + DAY + 1 }),
      await question({ validBefore: DAY }, {}, { audience: "https://other-provider.example" }),
      await question({ validBefore: DAY }, {}, { environment: "mainnet" }),
      await question({ validBefore: DAY }, {}, { chainId: 8453 }),
      await question({ validBefore: DAY }, {}, { artifactType: "ProviderQuoteRequestV1" }),
      await question({ validBefore: DAY }, {}, { signerKeyId: "gateway-lifecycle" }),
      await question({ validBefore: DAY }, { extra: true }),
    ]) {
      const answer = await poll(query);
      expect([answer.status, answer.reuse], answer.text).toEqual([400, null]);
    }
    const forged = await poll(await question({ validBefore: DAY }, {}, { privateKey: otherKey }));
    expect([forged.status, forged.reuse]).toEqual([401, null]);
    expect(h.reads).toBe(0);
  });

  it("marks every 200 status answer, and no other", async () => {
    expect((await poll(await shortLived())).reuse).toBe("1");
    expect((await poll(await longLived())).reuse).toBe("1");
    const malformed = await post("/standard-rail/dispatch/status", { query: {} });
    expect([malformed.status, malformed.reuse]).toEqual([400, null]);
    const conflict = await poll(await longLived({ dispatchHash: `0x${"5f".repeat(32)}` }));
    expect([conflict.status, conflict.reuse]).toEqual([409, null]);
    const noClaim = await poll(await longLived({ orderId: OTHER_ORDER_ID }));
    expect([noClaim.status, noClaim.reuse]).toEqual([404, null]);
    // A short question is always signed, so a signer outage shows.
    h.failSigning = true;
    const unsigned = await poll(await shortLived());
    expect([unsigned.status, unsigned.text, unsigned.reuse]).toEqual([503, "", null]);
    h.failSigning = false;
    h.failLookup = true;
    const unreadable = await poll(await longLived());
    expect([unreadable.status, unreadable.text, unreadable.reuse]).toEqual([503, "", null]);
  });

  it("keeps the 120-second lifetime for quote requests and lifecycle grants", async () => {
    const listing = gatewayListing();
    const quote = (validBefore: number) => gatewayQuoteRequest({
      listing, request: { message: "hello" }, payer: null, overrides: { issuedAt: NOW, validBefore: NOW + validBefore },
    });
    expect((await post("/standard-rail/quote", { request: await quote(60) })).status).toBe(200);
    for (const validBefore of [121, 30 * DAY]) {
      const refused = await post("/standard-rail/quote", { request: await quote(validBefore) });
      expect([refused.status, JSON.parse(refused.text)])
        .toMatchObject([401, { error: "quote_rejected", reason: "envelope" }]);
    }
    const read = (validBefore: number) => gatewayLifecycleCall({
      orderId: ORDER_ID, providerTaskId: "task-e1", action: "status", payer: PAYER,
      issuedAt: NOW, grant: { validBefore: NOW + validBefore },
    });
    expect((await post("/standard-rail/lifecycle", await read(120), LIFECYCLE_HEADERS)).status).toBe(200);
    for (const validBefore of [121, 30 * DAY]) {
      const refused = await post("/standard-rail/lifecycle", await read(validBefore), LIFECYCLE_HEADERS);
      expect([refused.status, JSON.parse(refused.text)])
        .toEqual([401, { error: "lifecycle_rejected", reason: "grant" }]);
    }
  });
});

describe("answers reused under status reuse v1", () => {
  it("signs an unchanged order once for repeated long-lived polls and returns the same bytes", async () => {
    const first = await poll(await longLived());
    expect(h.signatures).toBe(1);
    await expectSigned(parse(first.text));
    for (let read = 0; read < 3; read += 1) {
      const again = await poll(await longLived());
      expect([again.status, again.reuse, again.text]).toEqual([200, "1", first.text]);
    }
    // The claim was read every time; only the read time moved.
    expect(h.reads).toBe(4);
    expect(h.signatures).toBe(1);
    expect(parse(first.text).operations.observedAt).toBe(NOW + 1);
  });

  it("signs every short-lived question afresh, as before", async () => {
    const texts: string[] = [];
    for (let read = 0; read < 3; read += 1) texts.push((await poll(await shortLived())).text);
    expect(h.signatures).toBe(3);
    expect(new Set(texts).size).toBe(3);
    expect(texts.map((text) => parse(text).operations.observedAt)).toEqual([NOW + 1, NOW + 2, NOW + 3]);
  });

  it("signs a question with exactly 120 seconds left afresh, and reuses for one with 121", async () => {
    expect(STATUS_REUSE_MIN_REMAINING_SECONDS).toBe(120);
    await poll(await question({ validBefore: 120 }));
    await poll(await question({ validBefore: 120 }));
    expect(h.signatures).toBe(2);
    const reused = await poll(await question({ validBefore: 121 }));
    expect(h.signatures).toBe(2);
    expect(parse(reused.text).operations.observedAt).toBe(NOW + 2);
  });

  it("reuses the last answer a short question signed, and keeps nothing over a restart", async () => {
    const short = await poll(await shortLived());
    const long = await poll(await longLived());
    expect(h.signatures).toBe(1);
    expect(long.text).toBe(short.text);
    forgetStatusAnswers();
    expect((await poll(await longLived())).text).not.toBe(short.text);
    expect(h.signatures).toBe(2);
  });

  it("signs again when the state or the operations revision change, then reuses the new answer", async () => {
    const working = await poll(await longLived());
    h.claims.set(ORDER_ID, claim(ORDER_ID, { state: "external_job", job_phase: "queued" }));
    const submitted = await poll(await longLived());
    expect(h.signatures).toBe(2);
    expect(parse(submitted.text).state).toBe("submitted");
    h.claims.set(ORDER_ID, claim(ORDER_ID, { state: "external_job", job_phase: "queued", operations_revision: 1 }));
    const revised = await poll(await longLived());
    expect(h.signatures).toBe(3);
    expect(parse(revised.text).operations.revision).toBe(1);
    await expectSigned(parse(revised.text));
    expect((await poll(await longLived())).text).toBe(revised.text);
    expect(h.signatures).toBe(3);
    // Back to the first content: the memory holds only the latest answer.
    h.claims.set(ORDER_ID, claim());
    const back = await poll(await longLived());
    expect(h.signatures).toBe(4);
    expect(back.text).not.toBe(working.text);
    expect(parse(back.text).state).toBe("working");
  });

  it("reuses a terminal answer and its attestation while the order is unchanged", async () => {
    h.claims.set(ORDER_ID, completed());
    const first = await poll(await longLived());
    // The answer and its terminal attestation: two signatures.
    expect(h.signatures).toBe(2);
    const answer = parse(first.text);
    expect(answer.terminalAttestation?.payload).toEqual({
      taskId: "task-e1", dispatchHash: DISPATCH_HASH, state: "completed",
      resultHash: canonicalHash(result), completedAt: NOW - 600,
    });
    await expectSigned(answer);
    for (let read = 0; read < 3; read += 1) expect((await poll(await longLived())).text).toBe(first.text);
    expect(h.signatures).toBe(2);
    // A short question still gets a freshly signed answer with the same attestation payload.
    const fresh = parse((await poll(await shortLived())).text);
    expect(h.signatures).toBe(4);
    expect(fresh.terminalAttestation?.payload).toEqual(answer.terminalAttestation?.payload);
    expect(fresh.operations.observedAt).toBeGreaterThan(answer.operations.observedAt);
  });

  it("signs afresh when the terminal attestation's payload changes", async () => {
    h.claims.set(ORDER_ID, completed());
    const first = parse((await poll(await longLived())).text);
    expect(h.signatures).toBe(2);
    const other = { status: "completed" as const, message: "Other result." };
    h.claims.set(ORDER_ID, completed(ORDER_ID, other));
    const otherResult = parse((await poll(await longLived())).text);
    expect(h.signatures).toBe(4);
    expect(otherResult.terminalAttestation?.payload.resultHash).toBe(canonicalHash(other));
    expect(otherResult.terminalAttestation?.signature).not.toBe(first.terminalAttestation?.signature);
    h.claims.set(ORDER_ID, completed(ORDER_ID, other, NOW - 599));
    const otherTime = parse((await poll(await longLived())).text);
    expect(h.signatures).toBe(6);
    expect(otherTime.terminalAttestation?.payload.completedAt).toBe(NOW - 599);
    await expectSigned(otherTime);
  });

  it("echoes each question's dispatch hash casing, each answer signed and remembered for its own", async () => {
    const upper = `0x${DISPATCH_HASH.slice(2).toUpperCase()}` as Hex;
    const first = await poll(await longLived({ dispatchHash: upper }));
    const second = await poll(await longLived({ dispatchHash: DISPATCH_HASH }));
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(h.signatures).toBe(2);
    const [upperAnswer, lowerAnswer] = [parse(first.text), parse(second.text)];
    expect([upperAnswer.dispatchHash, lowerAnswer.dispatchHash]).toEqual([upper, DISPATCH_HASH]);
    await expectSigned(upperAnswer);
    await expectSigned(lowerAnswer);
    await expect(expectSigned({ ...upperAnswer, dispatchHash: DISPATCH_HASH })).rejects.toThrow();
    expect((await poll(await longLived({ dispatchHash: upper }))).text).toBe(first.text);
    expect((await poll(await longLived({ dispatchHash: DISPATCH_HASH }))).text).toBe(second.text);
    expect(h.signatures).toBe(2);
  });

  it("keeps each order's answers apart", async () => {
    h.claims.set(OTHER_ORDER_ID, claim(OTHER_ORDER_ID));
    const first = await poll(await longLived());
    const second = await poll(await longLived({ orderId: OTHER_ORDER_ID }));
    expect(h.signatures).toBe(2);
    expect(parse(second.text).taskId).toBe("task-e2");
    expect((await poll(await longLived())).text).toBe(first.text);
    expect((await poll(await longLived({ orderId: OTHER_ORDER_ID }))).text).toBe(second.text);
    expect(h.signatures).toBe(2);
  });
});

describe("answer reuse in the status handler", () => {
  const ask = async (signers: ProviderResponseSigner, config = railConfig()) => answerDispatchStatus(
    { query: await longLived() },
    { config, chainId: 84532, signers: () => signers },
  );

  it("signs afresh once the order's signing key changes", async () => {
    const before = await ask(signer);
    expect(await ask(signer)).toEqual(before);
    expect(h.signatures).toBe(1);
    const rotated = countingSigner(otherKey);
    const after = await ask(rotated);
    expect(h.signatures).toBe(2);
    const { taskId, dispatchHash, state, operations } = after;
    expect(await recoverMessageAddress({
      message: { raw: canonicalHash({ taskId, dispatchHash, state, operations }) }, signature: after.signature,
    })).toBe(rotated.authorityAddress);
    expect(await ask(rotated)).toEqual(after);
    expect(h.signatures).toBe(2);
    // The earlier key's answer is gone: the memory holds the order's latest answer only.
    expect((await ask(signer)).operations.observedAt).toBe(NOW + 5);
    expect(h.signatures).toBe(3);
  });

  it("signs afresh when only the terminal key changes, or only the authority key", async () => {
    h.claims.set(ORDER_ID, completed());
    const other = privateKeyToAccount(otherKey).address;
    const first = await ask(signer);
    expect(await ask(signer)).toEqual(first);
    expect(h.signatures).toBe(2);
    // Same authority key, new terminal key.
    const newTerminal = countingSigner(providerKey, otherKey);
    const terminalChanged = await ask(newTerminal);
    expect(h.signatures).toBe(4);
    await expectSigned(terminalChanged, providerAuthority, other);
    expect(await recoverMessageAddress({
      message: { raw: canonicalHash(terminalChanged.terminalAttestation!.payload) },
      signature: terminalChanged.terminalAttestation!.signature,
    })).toBe(other);
    expect(await ask(newTerminal)).toEqual(terminalChanged);
    expect(h.signatures).toBe(4);
    // Back to one key, then a new authority key with the same terminal key.
    await ask(signer);
    expect(h.signatures).toBe(6);
    const newAuthority = countingSigner(otherKey, providerKey);
    const authorityChanged = await ask(newAuthority);
    expect(h.signatures).toBe(8);
    await expectSigned(authorityChanged, other, providerAuthority);
    expect(await ask(newAuthority)).toEqual(authorityChanged);
    expect(h.signatures).toBe(8);
  });

  it("keeps the later observation when two reads of an order finish out of order", async () => {
    let release!: () => void;
    h.hold = new Promise<void>((resolve) => { release = resolve; });
    // The first read is stamped first, and its signature waits.
    const early = ask(signer);
    await vi.waitFor(() => expect(h.held).toBe(true));
    const late = await ask(signer);
    release();
    expect((await early).operations.observedAt).toBe(NOW + 1);
    expect(late.operations.observedAt).toBe(NOW + 2);
    const reused = await ask(signer);
    expect(h.signatures).toBe(2);
    expect(reused).toEqual(late);
  });

  it("never shares an answer between gateway audiences with the same order and dispatch hash", async () => {
    const other = { ...railConfig(), gatewayAudience: "https://gateway-2.example" };
    const first = await ask(signer);
    const second = await ask(signer, other);
    expect(h.signatures).toBe(2);
    expect(await ask(signer)).toEqual(first);
    expect(await ask(signer, other)).toEqual(second);
    expect(h.signatures).toBe(2);
  });

  it("rebuilds a reused answer with exactly the keys and bytes of the one signed", async () => {
    h.claims.set(ORDER_ID, completed());
    const first = await ask(signer);
    const again = await ask(signer);
    expect(h.signatures).toBe(2);
    expect(JSON.stringify(again)).toBe(JSON.stringify(first));
    expect(Object.keys(again)).toEqual(["taskId", "dispatchHash", "signature", "state", "operations", "terminalAttestation"]);
    await expectSigned(again);
  });

  it("leaves the memory alone on the dispatch path", async () => {
    const remembered = await ask(signer);
    const row = { ...claim(), observed_at: String(NOW + 50) } as unknown as ProviderTransaction;
    // Each dispatch answer is signed, never taken from the memory.
    const dispatched = await signDispatchSnapshot(row, DISPATCH_HASH, signer);
    expect(await signDispatchSnapshot(row, DISPATCH_HASH, signer)).toEqual(dispatched);
    expect(h.signatures).toBe(3);
    expect(dispatched.operations.observedAt).toBe(NOW + 50);
    // Nor written to it: the status answer kept is still the one the status
    // path signed, though the dispatch answers observed the order later.
    expect(await ask(signer)).toEqual(remembered);
    expect(h.signatures).toBe(3);
  });
});

describe("a signer that does not name its addresses", () => {
  it("is still served: every status answer signed afresh, none recalled or remembered", async () => {
    const named = countingSigner(providerKey);
    const unnamed = [
      { authority: named.authority, terminal: named.terminal },
      { authorityAddress: named.authorityAddress, authority: named.authority, terminal: named.terminal },
    ] as unknown as ProviderResponseSigner[];
    for (const dispatchSigner of unnamed) {
      const fork = createApp(railConfig(), { dispatch: { signer: dispatchSigner } }).listen(0, "127.0.0.1");
      try {
        await once(fork, "listening");
        const forkOrigin = `http://127.0.0.1:${(fork.address() as AddressInfo).port}`;
        const forkPoll = async () =>
          post("/standard-rail/dispatch/status", { query: await longLived() }, {}, forkOrigin);
        forgetStatusAnswers();
        h.signatures = 0;
        const remembered = await poll(await longLived());
        const answers = [await forkPoll(), await forkPoll()];
        for (const answer of answers) {
          expect([answer.status, answer.reuse]).toEqual([200, "1"]);
          await expectSigned(parse(answer.text));
        }
        expect(h.signatures).toBe(3);
        expect(new Set([remembered.text, ...answers.map((answer) => answer.text)]).size).toBe(3);
        // The answer the named signer remembered is still the one kept.
        expect((await poll(await longLived())).text).toBe(remembered.text);
        expect(h.signatures).toBe(3);
      } finally {
        await new Promise<void>((resolve) => fork.close(() => resolve()));
      }
    }
  });
});

describe("the memory of status answers", () => {
  const remembered = (observedAt: number, content: Hex = `0x${"01".repeat(32)}`) => ({
    content, observedAt, signature: `0x${"aa".repeat(65)}` as Hex, terminalSignature: null,
  });
  const ONE = `0x${"01".repeat(32)}` as Hex;
  const TWO = `0x${"02".repeat(32)}` as Hex;

  it("forgets the order read least recently beyond its bound", () => {
    const memory = new StatusAnswerMemory(2);
    memory.remember("a", remembered(1));
    memory.remember("b", remembered(2));
    expect(memory.recall("a", ONE)).toMatchObject({ observedAt: 1 });
    memory.remember("c", remembered(3));
    expect(memory.size).toBe(2);
    expect(memory.recall("b", ONE)).toBeNull();
    expect(memory.recall("a", ONE)).toMatchObject({ observedAt: 1 });
    expect(memory.recall("c", ONE)).toMatchObject({ observedAt: 3 });
  });

  it("keeps at most 10,000 orders by default", () => {
    expect(STATUS_ANSWERS_KEPT).toBe(10_000);
    const memory = new StatusAnswerMemory();
    for (let order = 0; order <= STATUS_ANSWERS_KEPT; order += 1) memory.remember(`order-${order}`, remembered(1));
    expect(memory.size).toBe(STATUS_ANSWERS_KEPT);
    expect(memory.recall("order-0", ONE)).toBeNull();
    expect(memory.recall(`order-${STATUS_ANSWERS_KEPT}`, ONE)).not.toBeNull();
  });

  it("answers only for the same content and keeps only the stamp and the signatures", () => {
    const memory = new StatusAnswerMemory();
    const answer = { ...remembered(1), state: "completed" };
    memory.remember("a", answer);
    answer.observedAt = 2;
    expect(memory.recall("a", TWO)).toBeNull();
    const recalled = memory.recall("a", ONE)!;
    expect(recalled).toEqual(remembered(1));
    expect(Object.isFrozen(recalled)).toBe(true);
  });

  it("never replaces an answer with one observed earlier", () => {
    const memory = new StatusAnswerMemory();
    memory.remember("a", remembered(20, ONE));
    memory.remember("a", remembered(10, TWO));
    expect(memory.recall("a", TWO)).toBeNull();
    expect(memory.recall("a", ONE)).toMatchObject({ observedAt: 20 });
    memory.remember("a", remembered(20, TWO));
    expect(memory.recall("a", TWO)).toMatchObject({ observedAt: 20 });
    memory.clear();
    expect(memory.size).toBe(0);
  });
});
