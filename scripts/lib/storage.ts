import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "ethers";

/**
 * Позаланцюгове сховище файлів (звіти, вхідні дані прогнозів, документація).
 * У ланцюг потрапляє лише хеш файлу (bytes32); ідентифікатор файлу (CID) — лише в подію.
 */
export interface FileStore {
  readonly kind: "ipfs" | "local";
  /** Зберігає файл і повертає його ідентифікатор. */
  put(data: Uint8Array): Promise<string>;
  /** Повертає файл за ідентифікатором. */
  get(id: string): Promise<Uint8Array>;
}

/** Локальне сховище у каталозі (для розробки без вузла IPFS): файл лежить у файловій системі, ідентифікатор — local-<sha256>. */
export class LocalFileStore implements FileStore {
  readonly kind = "local" as const;
  private readonly dir: string;

  // Поле оголошено явно (без «параметра-властивості»), щоб файл запускався Node.js напряму: оракул і API імпортують його без Hardhat.
  constructor(dir: string = path.resolve("offchain-storage")) {
    this.dir = dir;
  }

  async put(data: Uint8Array): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const id = `local-${sha256(data).slice(2)}`;
    await writeFile(path.join(this.dir, id), data);
    return id;
  }

  async get(id: string): Promise<Uint8Array> {
    return new Uint8Array(await readFile(path.join(this.dir, path.basename(id))));
  }
}

/** Вузол IPFS (Kubo): HTTP RPC API, POST /api/v0/add і POST /api/v0/cat (https://docs.ipfs.tech/reference/kubo/rpc/). */
export class KuboFileStore implements FileStore {
  readonly kind = "ipfs" as const;
  private readonly apiUrl: string;

  constructor(apiUrl: string) {
    this.apiUrl = apiUrl.replace(/\/+$/, "");
  }

  async put(data: Uint8Array): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([Buffer.from(data)]));
    const response = await fetch(`${this.apiUrl}/api/v0/add?cid-version=1&pin=true`, { method: "POST", body: form });
    if (!response.ok) throw new Error(`IPFS add: HTTP ${response.status}`);
    const result = (await response.json()) as { Hash?: string };
    if (!result.Hash) throw new Error("IPFS add: у відповіді немає поля Hash");
    return result.Hash;
  }

  async get(cid: string): Promise<Uint8Array> {
    const response = await fetch(`${this.apiUrl}/api/v0/cat?arg=${encodeURIComponent(cid)}`, { method: "POST" });
    if (!response.ok) throw new Error(`IPFS cat: HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }
}

/**
 * Якщо задано IPFS_API_URL (наприклад, http://127.0.0.1:5001) — IPFS, інакше локальний каталог offchain-storage/.
 * З IPFS нові файли зберігаються у вузлі Kubo, а файли, збережені раніше в локальному каталозі
 * (ідентифікатор local-<sha256>, на них уже посилаються записи в ланцюгу), і далі читаються з offchain-storage/.
 */
export function createStore(): FileStore {
  const api = process.env.IPFS_API_URL;
  if (!api) return new LocalFileStore();
  const kubo = new KuboFileStore(api);
  const local = new LocalFileStore();
  return {
    kind: "ipfs",
    put: (data) => kubo.put(data),
    get: (id) => (id.startsWith("local-") ? local.get(id) : kubo.get(id)),
  };
}
