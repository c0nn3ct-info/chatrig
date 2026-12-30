import crypto from "node:crypto";

export interface OssStsCredentials {
  accessKeyId: string;
  accessKeySecret: string;
  securityToken: string;
  bucket: string;
  region: string;
  endpoint: string;
  filePath: string;
  fileUrl: string;
  fileId: string;
}

function encodeKey(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

// The STS endpoint hands out an oss-accelerate endpoint which rejects OSS4-HMAC-SHA256
// authorizations ("Unknown parameter in Authorization header"); V1 is accepted there.
export function buildOssV1Authorization(opts: {
  method: string;
  key: string;
  credentials: OssStsCredentials;
  contentType: string;
  now?: Date;
}): { authorization: string; date: string; url: string } {
  const date = (opts.now ?? new Date()).toUTCString();
  const canonicalizedHeaders = `x-oss-security-token:${opts.credentials.securityToken}\n`;
  const resource = `/${opts.credentials.bucket}/${opts.key}`;
  const stringToSign = [
    opts.method,
    "",
    opts.contentType,
    date,
    `${canonicalizedHeaders}${resource}`,
  ].join("\n");
  const signature = crypto
    .createHmac("sha1", opts.credentials.accessKeySecret)
    .update(stringToSign, "utf8")
    .digest("base64");
  const endpointHost = opts.credentials.endpoint.replace(/^https?:\/\//, "").replace(/\/$/, "");
  const url = `https://${opts.credentials.bucket}.${endpointHost}/${encodeKey(opts.key)}`;
  return {
    authorization: `OSS ${opts.credentials.accessKeyId}:${signature}`,
    date,
    url,
  };
}

export async function putObjectWithSts(
  credentials: OssStsCredentials,
  data: Buffer,
  contentType: string,
  signal?: AbortSignal,
): Promise<void> {
  const { authorization, date, url } = buildOssV1Authorization({
    method: "PUT",
    key: credentials.filePath,
    credentials,
    contentType,
  });
  const headers = {
    "content-type": contentType,
    date,
    "x-oss-security-token": credentials.securityToken,
    authorization,
  };

  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(120_000);
      const res = await fetch(url, {
        method: "PUT",
        headers,
        body: new Uint8Array(data),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (res.ok) return;
      const text = await res.text().catch(() => "");
      throw new Error(`OSS upload failed: HTTP ${res.status} ${text.slice(0, 400)}`);
    } catch (err) {
      signal?.throwIfAborted();
      lastError = err as Error;
      // HTTP-level failures are deterministic; only retry network/connect errors.
      if (lastError.message.startsWith("OSS upload failed: HTTP")) throw lastError;
    }
  }
  throw lastError ?? new Error("OSS upload failed");
}
