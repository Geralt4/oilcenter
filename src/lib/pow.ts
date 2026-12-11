/*
 * Pure, client-safe SHA-256 Proof-of-Work and shared form-guard types.
 *
 * SAFE TO IMPORT FROM CLIENT COMPONENTS — no node:crypto, no database.
 * Uses a compact RFC 6234 SHA-256 implementation rather than crypto.subtle so it works identically
 * on HTTPS, localhost, and plain-HTTP LAN previews, with no Web Worker blob URLs (blocked by CSP
 * worker-src 'self') and no third-party code.
 */

export type ProtectedForm = 'contact' | 'oil-finder' | 'quote' | 'launch-signup';

export type FormChallenge = {
  /** Server-signed opaque token carrying the form id, nonce, salt, difficulty and timestamps. */
  token: string;
  /** Random hex salt for SHA-256(`${salt}:${counter}`). */
  salt: string;
  /** Required number of leading zero bits in the SHA-256 digest. */
  difficulty: number;
};

export const FORM_GUARD_FIELDS = {
  token: '_oc_t',
  pow: '_oc_p',
  /** Legacy honeypot kept for simple bots that still populate `website`. */
  honeypotWebsite: 'website',
  /** Secondary non-autofill decoy field kept non-zero-sized off-screen. */
  honeypotFax: 'fax_number',
} as const;

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const encoder = new TextEncoder();

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** Standard SHA-256 digest (32 bytes) of a UTF-8 string. */
export function sha256(input: string, scratchW?: Uint32Array): Uint8Array {
  const bytes = encoder.encode(input);
  const len = bytes.length;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[len] = 0x80;

  const view = new DataView(buf.buffer);
  const bitLen = len * 8;
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = scratchW ?? new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

/** True when the first `bits` bits of `digest` (most-significant bit first) are all 0. */
export function hasLeadingZeroBits(digest: Uint8Array, bits: number): boolean {
  if (bits <= 0) return true;
  if (bits > digest.length * 8) return false;
  const fullBytes = Math.floor(bits / 8);
  const remBits = bits % 8;
  for (let i = 0; i < fullBytes; i++) {
    if (digest[i] !== 0) return false;
  }
  if (remBits > 0) {
    const mask = (0xff << (8 - remBits)) & 0xff;
    if ((digest[fullBytes] & mask) !== 0) return false;
  }
  return true;
}

const MAX_POW_ITERATIONS = 5_000_000;
const CHUNK_SIZE = 2_048;

/**
 * Finds a decimal counter where SHA-256(`${salt}:${counter}`) has at least `difficulty` leading zero bits.
 * Yields to the event loop every CHUNK_SIZE hashes so typing and scrolling stay responsive.
 * Returns null if aborted before a solution is found.
 */
export async function solvePow(salt: string, difficulty: number, signal?: AbortSignal): Promise<string | null> {
  const w = new Uint32Array(64);
  for (let counter = 0; counter < MAX_POW_ITERATIONS; counter++) {
    if (counter > 0 && counter % CHUNK_SIZE === 0) {
      if (signal?.aborted) return null;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (signal?.aborted) return null;
    }
    const digest = sha256(`${salt}:${counter}`, w);
    if (hasLeadingZeroBits(digest, difficulty)) return String(counter);
  }
  return null;
}

/** Synchronous solver for tests. */
export function solvePowSync(salt: string, difficulty: number): string {
  const w = new Uint32Array(64);
  for (let counter = 0; counter < MAX_POW_ITERATIONS; counter++) {
    if (hasLeadingZeroBits(sha256(`${salt}:${counter}`, w), difficulty)) return String(counter);
  }
  throw new Error(`No PoW solution found within ${MAX_POW_ITERATIONS} iterations`);
}
