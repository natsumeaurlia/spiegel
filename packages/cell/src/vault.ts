import type {
  SqlParam,
  VaultDriver,
  VaultHandle,
  VaultItemPayload,
} from "./types.ts";

export const vaultSchemaStatements: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS hv_item (
  id    BLOB    PRIMARY KEY,
  who   BLOB    NOT NULL,
  dek   BLOB    NOT NULL,
  body  BLOB    NOT NULL,
  until INTEGER NOT NULL
) WITHOUT ROWID, STRICT;`,
  "CREATE INDEX IF NOT EXISTS hv_item_who ON hv_item (who, until);",
  "CREATE INDEX IF NOT EXISTS hv_item_until ON hv_item (until);",
  `CREATE TABLE IF NOT EXISTS hv_open (
  at INTEGER NOT NULL, who BLOB NOT NULL, item BLOB NOT NULL,
  act INTEGER NOT NULL CHECK (act IN (1, 2, 3))
) STRICT;`,
];

export async function initVaultSchema(driver: VaultDriver): Promise<void> {
  for (const s of vaultSchemaStatements) await driver.run(s);
}

const PAD_BLOCK = 1024;
const IV_BYTES = 12;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return new Uint8Array(value);
  throw new Error("Expected binary BLOB value");
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function fromHex(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{32}$/i.test(hex)) return null;
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++)
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function padPayload(raw: Uint8Array): Uint8Array {
  const total = Math.ceil((raw.byteLength + 4) / PAD_BLOCK) * PAD_BLOCK;
  const out = new Uint8Array(total);
  crypto.getRandomValues(out);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, raw.byteLength, false);
  out.set(raw, 4);
  return out;
}

function unpadPayload(padded: Uint8Array): Uint8Array {
  if (padded.byteLength < 4) throw new Error("Corrupt vault payload");
  const view = new DataView(
    padded.buffer,
    padded.byteOffset,
    padded.byteLength,
  );
  const len = view.getUint32(0, false);
  if (4 + len > padded.byteLength) throw new Error("Corrupt vault length");
  return padded.subarray(4, 4 + len);
}

async function importKeys(masterKeyBytes: Uint8Array) {
  if (masterKeyBytes.byteLength !== 32) {
    throw new Error("Vault master key must be exactly 32 bytes");
  }
  const buf = toArrayBuffer(masterKeyBytes);
  const kek = await crypto.subtle.importKey("raw", buf, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  const mac = await crypto.subtle.importKey(
    "raw",
    buf,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return { kek, mac };
}

async function aesEncrypt(
  key: CryptoKey,
  plain: Uint8Array,
): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      key,
      toArrayBuffer(plain),
    ),
  );
  const packed = new Uint8Array(IV_BYTES + ct.byteLength);
  packed.set(iv, 0);
  packed.set(ct, IV_BYTES);
  return packed;
}

async function aesDecrypt(
  key: CryptoKey,
  packed: Uint8Array,
): Promise<Uint8Array> {
  if (packed.byteLength <= IV_BYTES) throw new Error("Corrupt ciphertext");
  const iv = packed.subarray(0, IV_BYTES);
  const ct = packed.subarray(IV_BYTES);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      key,
      toArrayBuffer(ct),
    ),
  );
}

export async function createVault(
  driver: VaultDriver,
  masterKeyBytes: Uint8Array,
): Promise<VaultHandle> {
  const { kek, mac } = await importKeys(masterKeyBytes);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });

  const hmacWho = async (ref: string): Promise<Uint8Array> =>
    new Uint8Array(
      await crypto.subtle.sign("HMAC", mac, toArrayBuffer(encoder.encode(ref))),
    );

  async function readAuthorized(
    actorRef: string,
    itemId: string,
    now: number,
    isVaultAdmin: boolean,
  ): Promise<{
    id: Uint8Array;
    actorMac: Uint8Array;
    dek: Uint8Array;
    body: Uint8Array;
  } | null> {
    const id = fromHex(itemId);
    if (!id) return null;
    const rows = await driver.run(
      "SELECT who, dek, body, until FROM hv_item WHERE id = ?",
      [id],
    );
    if (!rows.length) return null;
    const row = rows[0];
    if (Number(row.until) <= now) return null;
    const actorMac = await hmacWho(actorRef);
    const ownerMac = toBytes(row.who);
    if (!isVaultAdmin && !bytesEqual(ownerMac, actorMac)) return null;
    return {
      id,
      actorMac,
      dek: toBytes(row.dek),
      body: toBytes(row.body),
    };
  }

  return {
    async seal(whoRef, payload, now, ttlDays = 30) {
      const id = crypto.getRandomValues(new Uint8Array(16));
      const who = await hmacWho(whoRef);
      const rawDek = crypto.getRandomValues(new Uint8Array(32));
      const dekKey = await crypto.subtle.importKey(
        "raw",
        toArrayBuffer(rawDek),
        "AES-GCM",
        false,
        ["encrypt"],
      );
      const wrappedDek = await aesEncrypt(kek, rawDek);
      const padded = padPayload(encoder.encode(JSON.stringify(payload)));
      const body = await aesEncrypt(dekKey, padded);
      const until = now + Math.max(1, ttlDays) * 86_400_000;
      await driver.run(
        "INSERT INTO hv_item (id, who, dek, body, until) VALUES (?, ?, ?, ?, ?)",
        [id, who, wrappedDek, body, until] as SqlParam[],
      );
      return toHex(id);
    },

    async inspect(actorRef, itemId, now, isVaultAdmin = false) {
      const hit = await readAuthorized(actorRef, itemId, now, isVaultAdmin);
      if (!hit) return null;
      const rawDek = await aesDecrypt(kek, hit.dek);
      const dekKey = await crypto.subtle.importKey(
        "raw",
        toArrayBuffer(rawDek),
        "AES-GCM",
        false,
        ["decrypt"],
      );
      const plain = unpadPayload(await aesDecrypt(dekKey, hit.body));
      await driver.run(
        "INSERT INTO hv_open (at, who, item, act) VALUES (?, ?, ?, 1)",
        [now, hit.actorMac, hit.id],
      );
      return JSON.parse(decoder.decode(plain)) as VaultItemPayload;
    },

    async release(actorRef, itemId, now, commitToCell, isVaultAdmin = false) {
      const hit = await readAuthorized(actorRef, itemId, now, isVaultAdmin);
      if (!hit) return false;
      const rawDek = await aesDecrypt(kek, hit.dek);
      const dekKey = await crypto.subtle.importKey(
        "raw",
        toArrayBuffer(rawDek),
        "AES-GCM",
        false,
        ["decrypt"],
      );
      const plain = unpadPayload(await aesDecrypt(dekKey, hit.body));
      const payload = JSON.parse(decoder.decode(plain)) as VaultItemPayload;
      await commitToCell(payload);
      await driver.run("DELETE FROM hv_item WHERE id = ?", [hit.id]);
      await driver.run(
        "INSERT INTO hv_open (at, who, item, act) VALUES (?, ?, ?, 2)",
        [now, hit.actorMac, hit.id],
      );
      return true;
    },

    async purge(actorRef, itemId, now, isVaultAdmin = false) {
      const id = fromHex(itemId);
      if (!id) return false;
      const rows = await driver.run(
        "SELECT who, until FROM hv_item WHERE id = ?",
        [id],
      );
      if (!rows.length) return false;
      const actorMac = await hmacWho(actorRef);
      const ownerMac = toBytes(rows[0].who);
      if (
        !isVaultAdmin &&
        (Number(rows[0].until) <= now || !bytesEqual(ownerMac, actorMac))
      ) {
        return false;
      }
      await driver.run("DELETE FROM hv_item WHERE id = ?", [id]);
      await driver.run(
        "INSERT INTO hv_open (at, who, item, act) VALUES (?, ?, ?, 3)",
        [now, actorMac, id],
      );
      return true;
    },

    async sweepExpired(now) {
      const expired = await driver.run(
        "SELECT id FROM hv_item WHERE until <= ?",
        [now],
      );
      if (!expired.length) return 0;
      await driver.run("DELETE FROM hv_item WHERE until <= ?", [now]);
      return expired.length;
    },
  };
}
