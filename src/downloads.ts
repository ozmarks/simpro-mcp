import { createHash, randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";

// Short-lived in-memory store for files the server hands back to the client (rendered
// Simpro forms). A file is fetched from Simpro once and then delivered either as a one-time
// download URL or as base64 parts. Both read the same stored copy: Simpro stamps each render,
// so two fetches of one form differ by a few bytes and separately fetched parts wouldn't join.
//
// Process-wide singleton, like the rate limiter and the upload store: the HTTP transports
// rebuild the tools per request, and the server is single-instance by design.

export const DOWNLOAD_PATH_PREFIX = "/downloads/";

export interface StoredFile {
  filename: string;
  contentType: string;
  bytes: Buffer;
  sha256: string;
  expiresAt: number;
}

export interface DownloadStoreOptions {
  ttlMs: number;
  memoryBytes: number;
  now?: () => number;
}

export class DownloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DownloadError";
  }
}

export class DownloadStore {
  private readonly files = new Map<string, StoredFile>();
  private held = 0;
  private readonly now: () => number;

  constructor(private readonly opts: DownloadStoreOptions) {
    this.now = opts.now ?? Date.now;
  }

  get ttlMs(): number {
    return this.opts.ttlMs;
  }

  // Returns an unguessable id (256 bits, base64url) that doubles as the URL capability.
  put(filename: string, contentType: string, bytes: Buffer): { id: string; file: StoredFile } {
    this.sweep();
    if (bytes.length > this.opts.memoryBytes - this.held) {
      throw new DownloadError(
        `The server is holding too many downloads right now (${this.held} of ${this.opts.memoryBytes} bytes). Try again in a few minutes.`,
      );
    }
    const id = randomBytes(32).toString("base64url");
    const file: StoredFile = {
      filename,
      contentType,
      bytes,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      expiresAt: this.now() + this.opts.ttlMs,
    };
    this.files.set(id, file);
    this.held += bytes.length;
    return { id, file };
  }

  get(id: string): StoredFile | undefined {
    this.sweep();
    return this.files.get(id);
  }

  delete(id: string): void {
    const f = this.files.get(id);
    if (!f) return;
    this.held -= f.bytes.length;
    this.files.delete(id);
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, f] of this.files) if (f.expiresAt <= now) this.delete(id);
  }
}

// Splits a stored file into base64 parts that each fit the tool response budget.
export function partCount(size: number, partBytes: number): number {
  return Math.max(1, Math.ceil(size / partBytes));
}

export function partOf(bytes: Buffer, part: number, partBytes: number): string {
  return bytes.subarray(part * partBytes, (part + 1) * partBytes).toString("base64");
}

// Raw bytes per part: base64 grows 4/3, and the JSON envelope needs headroom.
export function partBytesFor(maxResultBytes: number): number {
  return Math.max(3 * 1024, Math.floor((maxResultBytes * 0.7) / 4) * 3);
}

// Path component → id, or undefined when the path isn't a download path.
export function downloadIdFromPath(pathname: string): string | undefined {
  if (!pathname.startsWith(DOWNLOAD_PATH_PREFIX)) return undefined;
  const id = pathname.slice(DOWNLOAD_PATH_PREFIX.length);
  return /^[A-Za-z0-9_-]{43}$/.test(id) ? id : "";
}

// Content-Disposition with an ASCII fallback plus RFC 5987 filename*.
export function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

// Serves GET/HEAD /downloads/{id}. One-time: a completed GET deletes the file. HEAD doesn't.
// No bearer: the 256-bit id is the capability, and it dies after one use or the TTL.
export function serveDownload(store: DownloadStore, method: string, pathname: string, res: ServerResponse): void {
  const notFound = (): void => {
    res
      .writeHead(404, { "Content-Type": "text/plain", "Cache-Control": "no-store" })
      .end("This download link has expired or was already used. Ask for the form again.\n");
  };
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain" }).end("Method not allowed\n");
    return;
  }
  const id = downloadIdFromPath(pathname);
  const file = id ? store.get(id) : undefined;
  if (!id || !file) return notFound();
  res.writeHead(200, {
    "Content-Type": file.contentType,
    "Content-Length": String(file.bytes.length),
    "Content-Disposition": contentDisposition(file.filename),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  res.end(file.bytes, () => store.delete(id));
}

let shared: DownloadStore | undefined;

export function sharedDownloadStore(opts: DownloadStoreOptions): DownloadStore {
  shared ??= new DownloadStore(opts);
  return shared;
}
