import { expect } from "chai";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Interface, ParamType, sha256, toUtf8Bytes } from "ethers";
import { checkIntegrity } from "../scripts/lib/integrity.ts";
import { KuboFileStore, LocalFileStore, createStore } from "../scripts/lib/storage.ts";
import { deployFixture, networkHelpers } from "./helpers/setup.ts";

// Позаланцюгове сховище й перевірка цілісності (ЛР 2, крок 3) та вимога NFR-7: у стані контрактів немає великих даних.

const file = toUtf8Bytes("Звіт про ремонт: замінено підшипник, перевірено вібрацію.");

describe("перевірка цілісності файлу", () => {
  it("справжній файл проходить перевірку: SHA-256 файлу збігається з хешем у ланцюгу", () => {
    const result = checkIntegrity(sha256(file), file);
    expect(result.ok).to.equal(true);
    expect(result.actualHash).to.equal(result.expectedHash);
  });

  it("підмінений файл (змінено один біт) перевірку не проходить", () => {
    const forged = Uint8Array.from(file);
    forged[0] ^= 0x01;
    const result = checkIntegrity(sha256(file), forged);
    expect(result.ok).to.equal(false);
    expect(result.actualHash).to.not.equal(result.expectedHash);
  });

  it("файл, до якого дописано байт, і порожній файл перевірку не проходять", () => {
    expect(checkIntegrity(sha256(file), Uint8Array.from([...file, 0x20])).ok).to.equal(false);
    expect(checkIntegrity(sha256(file), new Uint8Array()).ok).to.equal(false);
  });

  it("регістр літер у шістнадцятковому хеші значення не має", () => {
    const hash = sha256(file);
    expect(checkIntegrity(`0x${hash.slice(2).toUpperCase()}`, file).ok).to.equal(true);
  });
});

describe("локальне сховище файлів", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "offchain-test-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("файл повертається без змін, ідентифікатор — local-<sha256>", async () => {
    const store = new LocalFileStore(dir);
    const id = await store.put(file);
    expect(id).to.equal(`local-${sha256(file).slice(2)}`);
    expect(Buffer.from(await store.get(id)).equals(Buffer.from(file))).to.equal(true);
  });

  it("зміна файлу в сховищі виявляється перевіркою цілісності", async () => {
    const store = new LocalFileStore(dir);
    const id = await store.put(file);
    const stored = await store.get(id);
    stored[stored.length - 1] ^= 0x01; // зловмисник змінив файл у сховищі
    expect(checkIntegrity(sha256(file), stored).ok).to.equal(false);
  });

  it("у ідентифікаторі береться лише ім'я файлу: вихід за межі каталогу неможливий", async () => {
    const store = new LocalFileStore(dir);
    await store.put(file);
    let failed = false;
    try {
      await store.get("../../../etc/passwd");
    } catch {
      failed = true; // файлу «passwd» у каталозі сховища немає
    }
    expect(failed).to.equal(true);
  });

  it("createStore без IPFS_API_URL дає локальне сховище, із IPFS_API_URL — вузол IPFS", () => {
    const previous = process.env.IPFS_API_URL;
    try {
      delete process.env.IPFS_API_URL;
      expect(createStore().kind).to.equal("local");
      process.env.IPFS_API_URL = "http://127.0.0.1:5001";
      expect(createStore().kind).to.equal("ipfs");
    } finally {
      if (previous === undefined) delete process.env.IPFS_API_URL;
      else process.env.IPFS_API_URL = previous;
    }
  });
});

/** Дістає вміст файлу з тіла multipart/form-data (поле «file»). */
function extractMultipartFile(body: Buffer, contentType: string): Buffer {
  const boundary = Buffer.from(`--${/boundary=(.+)$/.exec(contentType)![1]}`);
  const start = body.indexOf("\r\n\r\n") + 4;
  const end = body.indexOf(Buffer.concat([Buffer.from("\r\n"), boundary]), start);
  return body.subarray(start, end);
}

describe("сховище IPFS (вузол Kubo, імітований HTTP-сервером)", () => {
  let server: Server;
  let apiUrl: string;
  const stored = new Map<string, Buffer>();
  const requests: { url: string; method: string; field: string }[] = [];
  let failNext: "http" | "nohash" | null = null;

  before(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const url = new URL(req.url!, "http://localhost");
        const disposition = /name="([^"]+)"/.exec(body.toString("latin1"))?.[1] ?? "";
        requests.push({ url: req.url!, method: req.method!, field: disposition });

        if (failNext === "http") {
          failNext = null;
          res.writeHead(500).end();
        } else if (url.pathname === "/api/v0/add" && failNext === "nohash") {
          failNext = null;
          res.writeHead(200, { "content-type": "application/json" }).end("{}");
        } else if (url.pathname === "/api/v0/add") {
          const content = extractMultipartFile(body, req.headers["content-type"]!);
          const cid = `bafytest${sha256(content).slice(2, 34)}`;
          stored.set(cid, Buffer.from(content));
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ Name: cid, Hash: cid }));
        } else if (url.pathname === "/api/v0/cat") {
          const content = stored.get(url.searchParams.get("arg") ?? "");
          if (content) res.writeHead(200).end(content);
          else res.writeHead(500).end();
        } else {
          res.writeHead(404).end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it("файл додається методом add (cid-version=1, pin=true, поле «file») і читається методом cat без змін", async () => {
    const store = new KuboFileStore(`${apiUrl}/`); // кінцевий слеш у адресі ігнорується
    const cid = await store.put(file);
    expect(Buffer.from(await store.get(cid)).equals(Buffer.from(file))).to.equal(true);

    const add = requests.find((r) => r.url.startsWith("/api/v0/add"))!;
    expect(add.method).to.equal("POST");
    expect(add.url).to.equal("/api/v0/add?cid-version=1&pin=true");
    expect(add.field).to.equal("file");
    expect(requests.some((r) => r.url === `/api/v0/cat?arg=${cid}` && r.method === "POST")).to.equal(true);
  });

  it("перевірка цілісності працює й для файлу з IPFS", async () => {
    const store = new KuboFileStore(apiUrl);
    const cid = await store.put(file);
    expect(checkIntegrity(sha256(file), await store.get(cid)).ok).to.equal(true);
  });

  it("помилка вузла (HTTP 500) і відповідь без Hash перетворюються на помилки", async () => {
    const store = new KuboFileStore(apiUrl);
    failNext = "http";
    let message = "";
    try {
      await store.put(file);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).to.contain("HTTP 500");

    failNext = "nohash";
    message = "";
    try {
      await store.put(file);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).to.contain("Hash");

    message = "";
    try {
      await store.get("bafy-unknown");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).to.contain("HTTP 500");
  });
});

describe("великі дані не потрапляють у стан контрактів (NFR-7)", () => {
  /** Чи містить тип динамічний рядок або байти (string, bytes), у тому числі всередині структур і масивів. */
  function hasDynamicData(type: ParamType): boolean {
    if (type.baseType === "string" || type.baseType === "bytes") return true;
    if (type.baseType === "array") return hasDynamicData(type.arrayChildren!);
    if (type.baseType === "tuple") return type.components!.some(hasDynamicData);
    return false;
  }

  it("жодна функція читання не повертає string або bytes: у ланцюзі лише хеші (bytes32) і числа", async () => {
    const { passport, orders, warranty } = await networkHelpers.loadFixture(deployFixture);
    const offenders: string[] = [];
    for (const [name, contract] of Object.entries({ passport, orders, warranty })) {
      for (const fragment of contract.interface.fragments) {
        if (fragment.type !== "function") continue;
        const fn = fragment as import("ethers").FunctionFragment;
        if (fn.stateMutability !== "view" && fn.stateMutability !== "pure") continue;
        if (fn.outputs.some(hasDynamicData)) offenders.push(`${name}.${fn.name}`);
      }
    }
    // name() і symbol() — стандартні методи ERC-721 (короткі константи), інших рядків бути не повинно
    expect(offenders.sort()).to.deep.equal(["passport.name", "passport.symbol", "passport.tokenURI"].sort());
  });

  it("CID файлів передаються лише як вхідні параметри й потрапляють тільки в події", async () => {
    const { passport, orders } = await networkHelpers.loadFixture(deployFixture);
    for (const [contract, fnName] of [
      [passport, "mintPassport"],
      [orders, "publishPrediction"],
      [orders, "markDone"],
    ] as const) {
      const fn = (contract.interface as unknown as Interface).getFunction(fnName)!;
      expect(fn.inputs.some((input) => input.type === "string"), fnName).to.equal(true);
      expect(fn.outputs.some((output) => output.type === "string" || output.type === "bytes"), fnName).to.equal(false);
    }
  });
});
