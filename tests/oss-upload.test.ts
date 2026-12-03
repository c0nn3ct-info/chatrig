import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildOssV1Authorization, type OssStsCredentials } from "../src/qwen/oss.js";

const CREDS: OssStsCredentials = {
  accessKeyId: "STS.testak",
  accessKeySecret: "testsecret",
  securityToken: "testtoken",
  bucket: "qwen-upload",
  region: "oss-ap-southeast-1",
  endpoint: "https://oss-accelerate.aliyuncs.com",
  filePath: "user/a b/c.png",
  fileUrl: "https://cdn.example/c.png",
  fileId: "file-1",
};

describe("buildOssV1Authorization", () => {
  it("builds a V1 authorization header, GMT date and virtual-hosted URL", () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const { authorization, date, url } = buildOssV1Authorization({
      method: "PUT",
      key: CREDS.filePath,
      credentials: CREDS,
      contentType: "image/png",
      now,
    });
    expect(date).toBe("Thu, 03 Dec 2026 12:00:00 GMT");
    expect(url).toBe("https://qwen-upload.oss-accelerate.aliyuncs.com/user/a%20b/c.png");
    expect(authorization).toMatch(/^OSS STS\.testak:[A-Za-z0-9+/=]+$/);

    const stringToSign = [
      "PUT",
      "",
      "image/png",
      date,
      `x-oss-security-token:testtoken\n/qwen-upload/${CREDS.filePath}`,
    ].join("\n");
    const expected = crypto.createHmac("sha1", "testsecret").update(stringToSign, "utf8").digest("base64");
    expect(authorization).toBe(`OSS STS.testak:${expected}`);
  });

  it("produces different signatures for different content types and dates", () => {
    const base = {
      method: "PUT",
      key: CREDS.filePath,
      credentials: CREDS,
      now: new Date("2026-12-03T12:00:00.000Z"),
    };
    const a = buildOssV1Authorization({ ...base, contentType: "image/png" });
    const b = buildOssV1Authorization({ ...base, contentType: "image/jpeg" });
    const c = buildOssV1Authorization({ ...base, contentType: "image/png", now: new Date("2026-12-04T12:00:00.000Z") });
    expect(a.authorization).not.toBe(b.authorization);
    expect(a.authorization).not.toBe(c.authorization);
  });
});
