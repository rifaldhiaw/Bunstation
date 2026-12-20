export interface StorageClient {
  write(key: string, data: Uint8Array): Promise<unknown>;
}

export interface StorageServiceOptions {
  bucket?: string;
  region?: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  prefix?: string;
  client?: StorageClient;
}

export class StorageService {
  private readonly client: StorageClient | null;
  private readonly bucketName: string | null;
  private readonly keyPrefix: string;

  constructor(options: StorageServiceOptions = {}) {
    const bucket = options.bucket ?? process.env.BUNSTATION_S3_BUCKET ?? "";
    const accessKeyId =
      options.accessKeyId ?? process.env.BUNSTATION_S3_ACCESS_KEY_ID ?? "";
    const secretAccessKey =
      options.secretAccessKey ??
      process.env.BUNSTATION_S3_SECRET_ACCESS_KEY ??
      "";
    const endpoint =
      options.endpoint ?? process.env.BUNSTATION_S3_ENDPOINT ?? "";
    const region = options.region ?? process.env.BUNSTATION_S3_REGION ?? "auto";
    const prefix =
      options.prefix ?? process.env.BUNSTATION_S3_PREFIX ?? "bunstation";
    this.keyPrefix = prefix.replace(/^\/+|\/+$/g, "");
    this.bucketName = bucket.trim() === "" ? null : bucket.trim();

    if (options.client !== undefined) {
      this.client = options.client;
    } else if (
      bucket.trim() !== "" &&
      accessKeyId.trim() !== "" &&
      secretAccessKey.trim() !== ""
    ) {
      this.client = new Bun.S3Client({
        accessKeyId,
        secretAccessKey,
        bucket: bucket.trim(),
        region,
        ...(endpoint.trim() === "" ? {} : { endpoint }),
      });
    } else {
      this.client = null;
    }
  }

  configured(): boolean {
    return this.client !== null && this.bucketName !== null;
  }

  bucket(): string | null {
    return this.bucketName;
  }

  keyFor(path: string): string {
    const clean = path.replace(/^\/+/, "");
    return this.keyPrefix === "" ? clean : `${this.keyPrefix}/${clean}`;
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    if (this.client === null) {
      throw new Error("Object storage is not configured");
    }
    await this.client.write(key, bytes);
  }
}
