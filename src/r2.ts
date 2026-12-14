import { randomBytes } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { contentDisposition } from "./downloads.js";

// Cloudflare R2 (S3-compatible) delivery for get_form, switched on by SIMPRO_DOWNLOAD_STORE=r2.
// The server uploads the PDF to a private bucket and returns a presigned GET URL, so the client
// downloads from Cloudflare and the server needs only outbound access (it can stay private,
// e.g. behind a gateway). Presigned URLs can be reused until they expire; the object is deleted
// after the TTL (best effort) and a bucket lifecycle rule should back that up.

export interface R2Config {
  endpoint: string; // https://<account>.r2.cloudflarestorage.com (or an override)
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export class R2Store {
  private readonly aws: AwsClient;

  constructor(private readonly cfg: R2Config) {
    this.aws = new AwsClient({
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      service: "s3",
      region: "auto",
    });
  }

  // forms/<128-bit random>/<filename>: unguessable even without the signature.
  static newKey(filename: string): string {
    return `forms/${randomBytes(16).toString("hex")}/${filename}`;
  }

  objectUrl(key: string): string {
    const path = key.split("/").map(encodeURIComponent).join("/");
    return `${this.cfg.endpoint}/${encodeURIComponent(this.cfg.bucket)}/${path}`;
  }

  async put(key: string, bytes: Buffer, contentType: string, filename: string): Promise<void> {
    const res = await this.aws.fetch(this.objectUrl(key), {
      method: "PUT",
      body: Uint8Array.from(bytes),
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": contentDisposition(filename),
        "Cache-Control": "no-store",
      },
    });
    if (!res.ok) {
      const detail = (await res.text()).match(/<Code>([^<]+)<\/Code>/)?.[1] ?? res.statusText;
      throw new Error(`Couldn't store the file in R2 (${res.status} ${detail}). Check the SIMPRO_R2_* settings.`);
    }
  }

  async presignGet(key: string, expiresSeconds: number): Promise<string> {
    const url = new URL(this.objectUrl(key));
    url.searchParams.set("X-Amz-Expires", String(Math.max(1, Math.min(604_800, Math.round(expiresSeconds)))));
    const signed = await this.aws.sign(url.toString(), { method: "GET", aws: { signQuery: true } });
    return signed.url;
  }

  async delete(key: string): Promise<void> {
    await this.aws.fetch(this.objectUrl(key), { method: "DELETE" });
  }
}

let shared: R2Store | undefined;

export function sharedR2Store(cfg: R2Config): R2Store {
  shared ??= new R2Store(cfg);
  return shared;
}
