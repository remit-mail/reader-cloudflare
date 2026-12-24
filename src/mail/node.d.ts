declare module "node:net" {
  export function isIP(input: string): 0 | 4 | 6;
  const net: { connect(options: { host: string; port: number }): unknown };
  export default net;
}

declare module "node:tls" {
  const tls: { connect(options: { host: string; port: number; servername: string }): unknown };
  export default tls;
}

declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, callback: () => R): R;
    getStore(): T | undefined;
  }
}

declare module "node:buffer" {
  export class Buffer extends Uint8Array {
    static from(data: Uint8Array | ArrayBuffer | string, encoding?: "utf8"): Buffer;
    static concat(list: readonly Uint8Array[]): Buffer;
    toString(encoding?: "utf8"): string;
  }
}

declare module "node:crypto" {
  export interface Hash {
    update(data: Uint8Array): Hash;
    digest(encoding: "hex"): string;
  }
  export function createHash(algorithm: "sha256"): Hash;
}

declare module "node:stream" {
  export class Readable implements AsyncIterable<Uint8Array> {
    static fromWeb(stream: ReadableStream<Uint8Array>): Readable;
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array>;
  }
  export class Duplex {
    constructor(options: {
      read(): void;
      write(chunk: Uint8Array, encoding: string, done: () => void): void;
    });
    push(data: string): boolean;
  }
}
