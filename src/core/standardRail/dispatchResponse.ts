import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canonicalHash } from "./canonical.js";
import type { ProviderStandardRailConfig } from "./config.js";
import { StatusAnswerMemory } from "./statusReuse.js";
import { terminalIdentity } from "./terminalIdentity.js";
import type { ProviderTransaction } from "./transactionStore.js";

export type PublicDispatchState = "submitted" | "working" | "completed" | "failed";

/** Gateway `operations` view. Lite publishes no fulfillment, support or recovery section. */
export interface OperationsObservation {
  schemaVersion: 1;
  revision: number;
  observedAt: number;
  fulfillment: null;
  support: null;
  recovery: null;
}

export interface TerminalAttestationPayload {
  taskId: string;
  dispatchHash: Hex;
  state: "completed" | "failed";
  resultHash: Hex;
  completedAt: number;
}

export interface DispatchSnapshot {
  taskId: string;
  dispatchHash: Hex;
  signature: Hex;
  state: PublicDispatchState;
  operations: OperationsObservation;
  terminalAttestation?: {
    payload: TerminalAttestationPayload;
    signature: Hex;
  };
}

/**
 * The two keys that sign answers about an order. `authorityAddress` and
 * `terminalAddress` must be exactly the addresses `authority()` and
 * `terminal()` sign with: status reuse compares them to tell whether an
 * earlier status answer was signed by the same keys, and never reuses one
 * signed by others. A signer that does not name both is still served,
 * signing every status answer afresh.
 */
export interface ProviderResponseSigner {
  readonly authorityAddress: Address;
  readonly terminalAddress: Address;
  authority(digest: Hex): Promise<Hex>;
  terminal(digest: Hex): Promise<Hex>;
}

export function providerResponseSigner(config: ProviderStandardRailConfig): ProviderResponseSigner {
  const authority = privateKeyToAccount(config.providerAuthorityPrivateKey);
  const terminal = privateKeyToAccount(config.terminalAttestationPrivateKey);
  return {
    authorityAddress: authority.address,
    terminalAddress: terminal.address,
    authority: (digest) => authority.signMessage({ message: { raw: digest } }),
    terminal: (digest) => terminal.signMessage({ message: { raw: digest } }),
  };
}

/** The signer for answers about one order, chosen by its listing version. */
export type ListingSigner = (listingManifestHash: Hex) => ProviderResponseSigner;

/**
 * Answers about an order carry the keys its checkout snapshot named: those of
 * the provider wallet recorded with its listing version. The current wallet
 * signs with the configured authority and terminal keys; an older version's
 * wallet signs both roles with its retained key. A version with no recorded
 * or retained key throws, which callers answer as unavailable, never with a
 * key the gateway would refuse.
 */
export function providerListingSigner(config: ProviderStandardRailConfig): ListingSigner {
  const current = providerResponseSigner(config);
  const retained = new Map<Address, ProviderResponseSigner>();
  for (const [address, key] of config.retainedSigningKeys) {
    const account = privateKeyToAccount(key);
    const sign = (digest: Hex) => account.signMessage({ message: { raw: digest } });
    retained.set(address, {
      authorityAddress: account.address,
      terminalAddress: account.address,
      authority: sign,
      terminal: sign,
    });
  }
  return (listingManifestHash) => {
    const wallet = config.listingWallets.get(listingManifestHash);
    if (wallet === config.terminalAttestationKey) return current;
    const signer = wallet ? retained.get(wallet) : undefined;
    if (!signer) throw new Error("Listing version's signing key is not available");
    return signer;
  };
}

/** The listing version a stored claim was admitted under. */
export const listingOf = (row: Pick<ProviderTransaction, "listing_manifest_hash">): Hex =>
  `0x${row.listing_manifest_hash.toString("hex")}` as Hex;

/**
 * The gateway state of a claim; no new wire state exists. A synchronous
 * `executing` claim is `working`. An external job is `submitted` while
 * queued and `working` while it starts, reconciles or polls, overdue or
 * not. Anything else fails closed rather than being signed.
 */
export function publicDispatchState(
  row: Pick<ProviderTransaction, "state" | "job_phase">,
): PublicDispatchState {
  if (row.state === "executing") return "working";
  if (row.state === "external_job") {
    if (row.job_phase === "queued") return "submitted";
    if (row.job_phase === "starting" || row.job_phase === "reconciling" || row.job_phase === "polling") {
      return "working";
    }
    throw new Error("External job phase is not servable");
  }
  if (row.state === "completed" || row.state === "failed") return row.state;
  throw new Error("Provider transaction state is not servable");
}

/** Whether a public state is terminal (carries a terminal attestation). */
export const isTerminalState = (state: PublicDispatchState): state is "completed" | "failed" =>
  state === "completed" || state === "failed";

/**
 * The persisted projection and its revision, observed at the database clock.
 * Anything but the reviewed all-null projection fails closed rather than
 * being signed.
 */
export function operationsObservation(row: ProviderTransaction): OperationsObservation {
  const projection = row.operations_projection as Record<string, unknown> | null;
  const observedAt = Number(row.observed_at);
  if (
    !projection || typeof projection !== "object" || Array.isArray(projection)
    || Object.keys(projection).sort().join() !== "fulfillment,recovery,support"
    || Object.values(projection).some((section) => section !== null)
    || !Number.isSafeInteger(row.operations_revision) || row.operations_revision < 0
    || !Number.isSafeInteger(observedAt) || observedAt <= 0
  ) throw new Error("Persisted operations projection is not servable");
  return {
    schemaVersion: 1,
    revision: row.operations_revision,
    observedAt,
    fulfillment: null,
    support: null,
    recovery: null,
  };
}

/**
 * The status path's memory of each order's last signed answer (status reuse
 * v1, statusReuse.ts), keyed by gateway audience, order and dispatch hash.
 * The dispatch path neither reads nor writes it.
 */
const statusAnswers = new StatusAnswerMemory();

/** Forget every remembered status answer, as a restart does. */
export function forgetStatusAnswers(): void {
  statusAnswers.clear();
}

/**
 * How a status read uses earlier answers. Every status read remembers the
 * answer it signs; with `reuse`, given only for a long-lived question, it
 * returns the order's last answer this process signed instead of signing when
 * the new read differs from it only in `operations.observedAt`: the fresh
 * read with the earlier observedAt and signatures, which is that answer byte
 * for byte.
 */
export interface StatusAnswerReuse {
  reuse: boolean;
}

/**
 * Where an order's status answer is remembered, and what it says apart from
 * the time of the read: `operations.observedAt` is the only value the read
 * itself stamps (the database clock); state, the operations revision and
 * projection and the terminal identity are stored. The addresses that sign
 * the answer count too, so an answer signed with another key is never reused.
 * A signer that does not name both addresses (a JavaScript fork's, say)
 * cannot show which keys signed an earlier answer: null, so its status reads
 * are signed afresh and nothing is remembered.
 */
function statusMemory(
  row: Pick<ProviderTransaction, "gateway_audience" | "order_id">,
  answer: Omit<DispatchSnapshot, "signature" | "terminalAttestation">,
  payload: TerminalAttestationPayload | null,
  signer: ProviderResponseSigner,
): { key: string; content: Hex } | null {
  const addresses: unknown[] = [signer.authorityAddress, signer.terminalAddress];
  if (!addresses.every((address) => typeof address === "string")) return null;
  const { observedAt: _observedAt, ...observed } = answer.operations;
  return {
    key: JSON.stringify([row.gateway_audience, row.order_id, answer.dispatchHash]),
    content: canonicalHash({
      taskId: answer.taskId,
      dispatchHash: answer.dispatchHash,
      state: answer.state,
      operations: observed,
      terminal: payload,
      signers: [signer.authorityAddress, signer.terminalAddress],
    }),
  };
}

/**
 * Sign the current snapshot of one task for the queried dispatch hash. Every
 * dispatch and status answer re-reads persisted state and stamps the
 * database clock as `observedAt`. A dispatch answer is always signed afresh,
 * and so is a status answer unless `status.reuse` finds that same answer
 * already signed; the memory keeps only its stamp and signatures.
 */
export async function signDispatchSnapshot(
  row: ProviderTransaction,
  dispatchHash: Hex,
  signer: ProviderResponseSigner,
  status?: StatusAnswerReuse,
): Promise<DispatchSnapshot> {
  const state = publicDispatchState(row);
  const operations = operationsObservation(row);
  const answer = { taskId: row.id, dispatchHash, state, operations };
  let payload: TerminalAttestationPayload | null = null;
  if (isTerminalState(state)) {
    const identity = terminalIdentity(row);
    payload = {
      taskId: row.id,
      dispatchHash,
      state: identity.state,
      resultHash: identity.resultHash,
      completedAt: identity.completedAt,
    };
  }
  const memory = status ? statusMemory(row, answer, payload, signer) : null;
  if (memory && status?.reuse) {
    const earlier = statusAnswers.recall(memory.key, memory.content);
    // The content hash covers the terminal payload, so a remembered terminal
    // signature is there exactly when this read is terminal.
    if (earlier && (payload === null) === (earlier.terminalSignature === null)) {
      return snapshot(
        { ...answer, operations: { ...operations, observedAt: earlier.observedAt } },
        payload, earlier.signature, earlier.terminalSignature,
      );
    }
  }
  const signature = await signer.authority(canonicalHash(answer));
  const terminalSignature = payload ? await signer.terminal(canonicalHash(payload)) : null;
  if (memory) {
    statusAnswers.remember(memory.key, {
      content: memory.content, observedAt: operations.observedAt, signature, terminalSignature,
    });
  }
  return snapshot(answer, payload, signature, terminalSignature);
}

/** One answer, its keys always in this order, so a rebuilt answer has the bytes of the one signed. */
function snapshot(
  answer: Omit<DispatchSnapshot, "signature" | "terminalAttestation">,
  payload: TerminalAttestationPayload | null,
  signature: Hex,
  terminalSignature: Hex | null,
): DispatchSnapshot {
  const { taskId, dispatchHash, state, operations } = answer;
  if (!payload || !terminalSignature) return { taskId, dispatchHash, signature, state, operations };
  return {
    taskId,
    dispatchHash,
    signature,
    state,
    operations,
    terminalAttestation: { payload, signature: terminalSignature },
  };
}
