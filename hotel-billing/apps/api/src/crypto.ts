import { randomBytes, scrypt as _scrypt, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";
const scrypt = promisify(_scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashSecret(secret: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(secret, salt, 32);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

export async function verifySecret(secret: string, stored: string | null | undefined): Promise<boolean> {
  // Always do the hash work, even for unknown users, so timing does not reveal who exists.
  const [, saltHex, keyHex] = (stored ?? DUMMY).split("$");
  const key = await scrypt(secret, Buffer.from(saltHex!, "hex"), 32);
  const ok = timingSafeEqual(key, Buffer.from(keyHex!, "hex"));
  return ok && stored != null;
}
const DUMMY = `scrypt$${"00".repeat(16)}$${"00".repeat(32)}`;

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const randomToken = () => randomBytes(32).toString("base64url");
