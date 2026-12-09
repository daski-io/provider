import { getAddress, recoverMessageAddress, type Address, type Hex } from "viem";
import { assertExactKeys, SIGNED_ENVELOPE_KEYS, unsignedEnvelopeHash } from "./canonical.js";
import { trustsGatewaySigner } from "./gatewaySigners.js";
import type { SignedEnvelope } from "./types.js";

/** Key id the gateway uses for quote, intake, dispatch and status requests. */
export const GATEWAY_DISPATCH_KEY_ID = "gateway-dispatch";
const MAX_FUTURE_SKEW_SECONDS = 30;
const MAX_REQUEST_LIFETIME_SECONDS = 120;

/**
 * A request type's own freshness window: valid at most `maxRemainingSeconds`
 * ahead of now and issued at most `maxAgeSeconds` ago. Without one, a
 * request is valid at most 120 seconds, from its issue and from now.
 */
export interface RequestLifetime {
  maxRemainingSeconds: number;
  maxAgeSeconds: number;
}

export class GatewayEnvelopeError extends Error {
  constructor(readonly failure: "envelope" | "signature", message: string) {
    super(message);
    this.name = "GatewayEnvelopeError";
  }
}

const SECP256K1_HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * The single encoding the gateway's signer emits: lowercase 65-byte hex, low
 * s, v of 27 or 28. Any other encoding of the same signature would give the
 * same signer a different envelope hash, so it is refused.
 */
export function isCanonicalSignature(signature: unknown): signature is Hex {
  if (typeof signature !== "string" || !/^0x[0-9a-f]{130}$/.test(signature)) return false;
  const r = BigInt(`0x${signature.slice(2, 66)}`);
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = signature.slice(130);
  return r > 0n && s > 0n && s <= SECP256K1_HALF_ORDER && (v === "1b" || v === "1c");
}

/** Recover the EIP-191 signer of a gateway envelope's canonical unsigned body. */
export async function gatewayEnvelopeSigner(envelope: SignedEnvelope<unknown, 1 | 2>): Promise<Address> {
  if (!isCanonicalSignature(envelope.signature)) {
    throw new GatewayEnvelopeError("signature", "Gateway envelope signature is not canonical");
  }
  let digest: Hex;
  try {
    digest = unsignedEnvelopeHash(envelope as unknown as Record<string, unknown>);
  } catch {
    throw new GatewayEnvelopeError("envelope", "Gateway envelope is not canonical JSON");
  }
  try {
    return getAddress(await recoverMessageAddress({
      message: { raw: digest },
      signature: envelope.signature,
    }));
  } catch {
    throw new GatewayEnvelopeError("signature", "Gateway envelope signature is malformed");
  }
}

/**
 * Authenticate one gateway request (quote, intake, status or lifecycle
 * grant). Several envelope types share the gateway dispatch key, so the
 * artifact type, schema version, domain and lifetime are checked before the
 * signature is trusted and before any payload field is interpreted. Every
 * request lives at most 120 seconds except where its caller passes its own
 * `lifetime`: only a status query does (status reuse v1, statusReuse.ts).
 */
export async function verifyGatewayRequestEnvelope<T>(value: unknown, expected: {
  artifactType: string;
  payloadKeys: readonly string[];
  environment: string;
  chainId: number;
  /** The exact provider audience, or the accepted set for servicing calls. */
  audience: string | ReadonlySet<string>;
  /** The trusted signers: the role's current one, and the previous one during a rotation. */
  signers: readonly Address[];
  /** Defaults to `gateway-dispatch`; lifecycle grants use `gateway-lifecycle`. */
  signerKeyId?: string;
  /** Replaces the 120-second lifetime for this request type. */
  lifetime?: RequestLifetime;
}, now = Math.floor(Date.now() / 1_000)): Promise<SignedEnvelope<T>> {
  const label = expected.artifactType;
  try {
    assertExactKeys(value, SIGNED_ENVELOPE_KEYS, `${label} envelope`);
  } catch {
    throw new GatewayEnvelopeError("envelope", `${label} envelope fields are invalid`);
  }
  const envelope = value as SignedEnvelope<T>;
  const lifetime = expected.lifetime;
  if (
    envelope.artifactType !== expected.artifactType
    || envelope.schemaVersion !== 1
    || envelope.environment !== expected.environment
    || envelope.chainId !== expected.chainId
    || (typeof expected.audience === "string"
      ? envelope.audience !== expected.audience
      : !expected.audience.has(envelope.audience))
    || envelope.signerKeyId !== (expected.signerKeyId ?? GATEWAY_DISPATCH_KEY_ID)
    || !Number.isSafeInteger(envelope.issuedAt)
    || !Number.isSafeInteger(envelope.validBefore)
    || envelope.issuedAt > now + MAX_FUTURE_SKEW_SECONDS
    || envelope.validBefore <= now
    || envelope.validBefore <= envelope.issuedAt
    || (lifetime
      ? envelope.validBefore > now + lifetime.maxRemainingSeconds
        || envelope.issuedAt < now - lifetime.maxAgeSeconds
      : envelope.validBefore - envelope.issuedAt > MAX_REQUEST_LIFETIME_SECONDS
        || envelope.validBefore > now + MAX_REQUEST_LIFETIME_SECONDS)
    || typeof envelope.signature !== "string"
  ) throw new GatewayEnvelopeError("envelope", `${label} domain or lifetime is invalid`);
  try {
    assertExactKeys(envelope.payload, expected.payloadKeys, `${label} payload`);
  } catch {
    throw new GatewayEnvelopeError("envelope", `${label} payload fields are invalid`);
  }
  if (!trustsGatewaySigner(expected.signers, await gatewayEnvelopeSigner(envelope))) {
    throw new GatewayEnvelopeError("signature", `${label} signature is invalid`);
  }
  return envelope;
}
