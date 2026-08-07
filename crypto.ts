import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function configDirectory() {
  return process.env.CONFIG_DIR || path.join(process.cwd(), "work", "data");
}

function secretMaterial() {
  if (process.env.APP_SECRET) return process.env.APP_SECRET;
  const directory = configDirectory();
  const secretPath = path.join(directory, ".secret-key");
  fs.mkdirSync(directory, { recursive: true });
  if (!fs.existsSync(secretPath)) {
    fs.writeFileSync(secretPath, crypto.randomBytes(48).toString("base64url"), {
      mode: 0o600,
    });
  }
  try { fs.chmodSync(secretPath, 0o600); } catch { /* read-only filesystems fail later with a clearer error */ }
  return fs.readFileSync(secretPath, "utf8").trim();
}

function key() {
  return crypto.createHash("sha256").update(secretMaterial()).digest();
}

export function encryptSecret(value?: string) {
  if (!value) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, encrypted].map((part) => part.toString("base64url")).join(".");
}

export function decryptSecret(value?: string) {
  if (!value) return "";
  try {
    const [iv, tag, encrypted] = value.split(".").map((part) => Buffer.from(part, "base64url"));
    const decipher = crypto.createDecipheriv("aes-256-gcm", key(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}
