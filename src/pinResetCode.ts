import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function newPhoneCode(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), byte => alphabet[byte & 31]).join("");
}
export function displayPinCode(code: string): string {
  return code.slice(0, 4) + "-" + code.slice(4);
}
export function pinResetCode(key: Uint8Array, linkId: string, phoneCode: string): string {
  const bytes = hmac(sha256, key, utf8ToBytes("pin-reset:v1:" + linkId + ":" + phoneCode));
  let result = "";
  for (let bit = 0; bit < 40; bit += 5) {
    const i = bit >> 3;
    result += alphabet[(((bytes[i] << 8) | bytes[i + 1]) >> (11 - (bit & 7))) & 31];
  }
  return result;
}
export function matchesResetCode(input: string, expected: string): boolean {
  const code = input.replace(/[ -]/g, "");
  const normalized = /^[a-zA-Z2-7]{8}$/.test(code) ? code.toUpperCase() : "";
  let mismatch = normalized.length ^ expected.length;
  for (let i = 0; i < 8; i++) mismatch |= (normalized.charCodeAt(i) || 0) ^ expected.charCodeAt(i);
  return mismatch === 0;
}
