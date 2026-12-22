import { createHmac } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const PERIOD_MS = 30_000;

const base32Decode = (encoded: string): Buffer => {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of encoded.replaceAll("=", "").toUpperCase()) {
    const index = BASE32.indexOf(char);
    if (index === -1) throw new Error(`"${char}" is not base32`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
};

const hotp = (key: Buffer, counter: number): string => {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", key).update(message).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, "0");
};

export class Authenticator {
  readonly #key: Buffer;
  #lastStep = 0;

  constructor(base32Secret: string) {
    this.#key = base32Decode(base32Secret);
  }

  async code(): Promise<string> {
    while (this.#lastStep + 1 > Math.floor(Date.now() / PERIOD_MS) + 1) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    const step = Math.max(Math.floor(Date.now() / PERIOD_MS), this.#lastStep + 1);
    this.#lastStep = step;
    return hotp(this.#key, step);
  }

  async currentStepCode(): Promise<string> {
    const stepOf = (now: number): number => Math.floor(now / PERIOD_MS);
    while (stepOf(Date.now()) <= this.#lastStep || Date.now() % PERIOD_MS > PERIOD_MS - 5_000) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    this.#lastStep = stepOf(Date.now());
    return hotp(this.#key, this.#lastStep);
  }
}
