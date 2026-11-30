import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256, toUtf8Bytes } from "ethers";
import { buildApp } from "../src/app.ts";
import type { ApiDeps, ChainReader, ModelInfo, PredictionEvent } from "../src/ports.ts";

const inputFile = toUtf8Bytes(JSON.stringify({ rows: [{ cycle: 1 }] }));
const docFile = toUtf8Bytes("документація");
const modelFile = toUtf8Bytes("файл моделі");
// версія моделі — SHA-256 її файлу (так само, як у справжній системі)
const V1 = sha256(modelFile);
const V2 = "0x" + "22".repeat(32);
const cardFile = toUtf8Bytes("картка");

const event: PredictionEvent = {
  cycle: 73, remainingCycles: 57, modelVersion: V1, inputHash: sha256(inputFile), inputCid: "cid-input", txHash: "0xtx", blockNumber: 12, timestamp: 1_700_000_000,
};
const registered = (over: Partial<ModelInfo> = {}): ModelInfo => ({
  version: V1, status: "Active", registeredAt: 1, registrar: "0xadmin", cardHash: sha256(cardFile), dataHash: "0x" + "00".repeat(32), modelCid: "cid-model", cardCid: "cid-card", ...over,
});

function deps(over: { chain?: Partial<ChainReader>; files?: Record<string, Uint8Array>; modelVersion?: string; modelDown?: boolean } = {}): ApiDeps {
  const files: Record<string, Uint8Array> = { "cid-input": inputFile, "cid-doc": docFile, "cid-model": modelFile, "cid-card": cardFile, ...over.files };
  const chain: ChainReader = {
    chainId: async () => 31337,
    maintenanceThreshold: async () => 30,
    passport: async (id) => (id === 1 ? { owner: "0xowner", issuer: "0xmaker", serialHash: "0xs", docHash: sha256(docFile), docCid: "cid-doc" } : null),
    latestPrediction: async () => ({ exists: true, cycle: 73, remainingCycles: 57, modelVersion: V1, inputHash: sha256(inputFile) }),
    predictionEvents: async () => [event],
    isFailed: async () => false,
    failure: async () => ({ recorded: false, cycle: 0 }),
    latestOrder: async () => null,
    agreement: async () => null,
    claim: async () => null,
    model: async (v) => (v === V1 ? registered({ version: V1, modelCid: "cid-model", cardCid: "cid-card", cardHash: sha256(cardFile) }) : registered({ version: v, status: "None", modelCid: null, cardCid: null })),
    modelVersions: async () => [V1],
    ...over.chain,
  };
  return {
    chain,
    model: {
      info: async () => {
        if (over.modelDown) throw new Error("сервіс недоступний");
        return { model_version: over.modelVersion ?? V1, model_kind: "rf", title: "Random Forest", test_rmse: 14.2 };
      },
      predict: async () => {
        if (over.modelDown) throw new Error("сервіс недоступний");
        return { remaining_cycles: 57.2, uncertainty_cycles: 15, interval90: [42, 72], model_version: over.modelVersion ?? V1, explanation_method: "shap", factors: [{ sensor: "s11", label: "P30", impact_cycles: -8.5 }] };
      },
    },
    simulator: { engines: async () => [{ unit: 41 }], action: async (unit, action, cycles) => ({ unit, action, cycles }) },
    files: {
      get: async (id) => { const f = files[id]; if (!f) throw new Error("файлу немає"); return f; },
      put: async (data) => { files["cid-uploaded"] = data; return "cid-uploaded"; },
    },
    journal: { entries: () => [{ key: "pred:1:73", status: "pending", ts: "a" }, { key: "pred:1:73", status: "confirmed", ts: "b" }, { key: "failure:1", status: "rejected", ts: "c" }] },
    passports: [{ tokenId: 1, unit: 41, serial: "ENG-1" }],
    contracts: { MaintenanceOrders: "0xorders" },
    networkName: "test",
  };
}

const get = async (d: ApiDeps, url: string) => (await buildApp(d)).inject({ method: "GET", url });

describe("API: службові", () => {
  it("GET /health відповідає ok", async () => {
    const r = await get(deps(), "/health");
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json(), { status: "ok" });
  });

  it("GET /api/config віддає мережу, адреси контрактів і паспорти", async () => {
    const body = (await get(deps(), "/api/config")).json();
    assert.equal(body.chainId, 31337);
    assert.equal(body.maintenanceThreshold, 30);
    assert.equal(body.contracts.MaintenanceOrders, "0xorders");
    assert.equal(body.passports[0].unit, 41);
  });

  it("OpenAPI-схема містить усі маршрути й описи", async () => {
    const spec = (await get(deps(), "/docs/json")).json();
    assert.match(spec.openapi, /^3\./);
    for (const p of ["/api/passports", "/api/passports/{tokenId}", "/api/passports/{tokenId}/predictions", "/api/passports/{tokenId}/decision", "/api/passports/{tokenId}/verify", "/api/models", "/api/oracle/journal"]) {
      assert.ok(spec.paths[p], `немає ${p} у схемі`);
    }
    assert.ok(spec.paths["/api/passports/{tokenId}"].get.summary);
  });
});

describe("API: паспорти", () => {
  it("список паспортів містить прогноз і статус версії моделі", async () => {
    const [p] = (await get(deps(), "/api/passports")).json();
    assert.equal(p.tokenId, 1);
    assert.equal(p.prediction.remainingCycles, 57);
    assert.equal(p.prediction.modelStatus, "Active");
    assert.deepEqual(p.failure, { recorded: false, cycle: 0 });
  });

  it("після відмови в підсумку є результат гарантійної перевірки з причиною", async () => {
    const claim = { outcome: "rejected" as const, reason: "WithinTolerance", amount: "2000000000000000" };
    const [p] = (await get(deps({ chain: { claim: async () => claim } }), "/api/passports")).json();
    assert.deepEqual(p.claim, claim);
  });

  it("невідомий паспорт — 404 зі зрозумілим кодом", async () => {
    const r = await get(deps(), "/api/passports/99");
    assert.equal(r.statusCode, 404);
    assert.equal(r.json().error.code, "passport_not_found");
  });

  it("некоректний tokenId — 400", async () => {
    const r = await get(deps(), "/api/passports/abc");
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.code, "bad_request");
  });

  it("аудит прогнозів віддає події з хешем транзакції й статусом моделі", async () => {
    const [e] = (await get(deps(), "/api/passports/1/predictions")).json();
    assert.equal(e.txHash, "0xtx");
    assert.equal(e.modelStatus, "Active");
    assert.equal(e.inputCid, "cid-input");
  });
});

describe("API: рішення", () => {
  it("рішення: прогноз із ланцюга, інтервал, чинники й ознака відтворюваності", async () => {
    const d = (await get(deps(), "/api/passports/1/decision")).json();
    assert.equal(d.remainingCycles, 57);
    assert.equal(d.txHash, "0xtx");
    assert.equal(d.explanation.available, true);
    assert.deepEqual(d.explanation.interval90, [42, 72]);
    assert.equal(d.explanation.factors[0].sensor, "s11");
    assert.equal(d.explanation.reproduced, true);
  });

  it("якщо модель на сервісі інша, reproduced = false", async () => {
    const d = (await get(deps({ modelVersion: V2 }), "/api/passports/1/decision")).json();
    assert.equal(d.explanation.reproduced, false);
    assert.equal(d.explanation.serviceModelVersion, V2);
  });

  it("підмінений файл вхідних даних: пояснення не будується", async () => {
    const forged = Uint8Array.from(inputFile);
    forged[forged.length - 2] ^= 1;
    const d = (await get(deps({ files: { "cid-input": forged } }), "/api/passports/1/decision")).json();
    assert.equal(d.explanation.available, false);
    assert.match(d.explanation.reason, /підмінено/);
  });

  it("сервіс моделі впав: рішення з ланцюга все одно віддається", async () => {
    const d = (await get(deps({ modelDown: true }), "/api/passports/1/decision")).json();
    assert.equal(d.remainingCycles, 57);
    assert.equal(d.explanation.available, false);
  });

  it("без прогнозу — 404 no_prediction", async () => {
    const r = await get(deps({ chain: { latestPrediction: async () => ({ exists: false, cycle: 0, remainingCycles: 0, modelVersion: "0x0", inputHash: "0x0" }) } }), "/api/passports/1/decision");
    assert.equal(r.statusCode, 404);
    assert.equal(r.json().error.code, "no_prediction");
  });
});

describe("API: перевірка цілісності", () => {
  const verify = async (d: ApiDeps) => (await buildApp(d)).inject({ method: "POST", url: "/api/passports/1/verify" });

  it("усе збігається: ok = true, усі перевірки пройдено", async () => {
    const body = (await verify(deps())).json();
    assert.equal(body.ok, true);
    assert.deepEqual(body.checks.map((c: { id: string }) => c.id), ["passport_doc", "prediction_input", "model_registered", "model_running", "model_file", "model_card"]);
    assert.ok(body.checks.every((c: { ok: boolean }) => c.ok));
  });

  it("підмінений файл вхідних даних: перевірка не пройдена, видно обидва хеші", async () => {
    const forged = Uint8Array.from(inputFile);
    forged[0] ^= 1;
    const body = (await verify(deps({ files: { "cid-input": forged } }))).json();
    const check = body.checks.find((c: { id: string }) => c.id === "prediction_input");
    assert.equal(body.ok, false);
    assert.equal(check.ok, false);
    assert.notEqual(check.actual, check.expected);
  });

  it("модель виведена з ужитку: перевірка реєстру не пройдена", async () => {
    const body = (await verify(deps({ chain: { model: async () => registered({ status: "Deprecated" }) } }))).json();
    assert.equal(body.checks.find((c: { id: string }) => c.id === "model_registered").ok, false);
    assert.equal(body.ok, false);
  });

  it("на сервісі інша модель, ніж у прогнозі: model_running не пройдено", async () => {
    const body = (await verify(deps({ modelVersion: V2 }))).json();
    assert.equal(body.checks.find((c: { id: string }) => c.id === "model_running").ok, false);
  });

  it("файл недоступний у сховищі: перевірка не пройдена з поясненням", async () => {
    const body = (await verify(deps({ files: { "cid-doc": undefined as unknown as Uint8Array } }))).json();
    const doc = body.checks.find((c: { id: string }) => c.id === "passport_doc");
    assert.equal(doc.ok, false);
    assert.match(doc.note, /недоступний/);
  });
});

describe("API: завантаження файлів", () => {
  it("звіт завантажується у сховище: повертається CID і SHA-256", async () => {
    const app = await buildApp(deps());
    const r = await app.inject({ method: "POST", url: "/api/files", headers: { "content-type": "application/octet-stream" }, payload: Buffer.from("звіт про ремонт") });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().cid, "cid-uploaded");
    assert.equal(r.json().hash, sha256(toUtf8Bytes("звіт про ремонт")));
  });

  it("файл можна скачати за CID, неіснуючий CID — 404", async () => {
    const app = await buildApp(deps());
    const ok = await app.inject({ method: "GET", url: "/api/files/cid-input" });
    assert.equal(ok.statusCode, 200);
    assert.equal(sha256(new Uint8Array(ok.rawPayload)), sha256(inputFile));
    assert.equal((await app.inject({ method: "GET", url: "/api/files/none" })).statusCode, 404);
  });

  it("порожній файл відхиляється", async () => {
    const app = await buildApp(deps());
    const r = await app.inject({ method: "POST", url: "/api/files", headers: { "content-type": "application/octet-stream" }, payload: Buffer.alloc(0) });
    assert.equal(r.statusCode, 400);
  });
});

describe("API: моделі, оракул, демонстрація", () => {
  it("реєстр моделей віддає версії зі статусом і CID", async () => {
    const [m] = (await get(deps(), "/api/models")).json();
    assert.equal(m.version, V1);
    assert.equal(m.status, "Active");
    assert.equal(m.modelCid, "cid-model");
  });

  it("журнал оракула: найновіші записи першими, ліміт працює", async () => {
    const all = (await get(deps(), "/api/oracle/journal")).json();
    assert.equal(all[0].key, "failure:1");
    const one = (await get(deps(), "/api/oracle/journal?limit=1")).json();
    assert.equal(one.length, 1);
    assert.equal((await get(deps(), "/api/oracle/journal?limit=0")).statusCode, 400);
  });

  it("статус оракула рахує операції за останнім станом кожного ключа", async () => {
    const s = (await get(deps(), "/api/oracle/status")).json();
    assert.equal(s.operations, 2);
    assert.deepEqual(s.counts, { confirmed: 1, rejected: 1 });
  });

  it("керування імітатором: дозволене лише для двигунів із паспортом", async () => {
    const app = await buildApp(deps());
    const ok = await app.inject({ method: "POST", url: "/api/simulator/41/advance", payload: { cycles: 5 } });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { unit: 41, action: "advance", cycles: 5 });
    const no = await app.inject({ method: "POST", url: "/api/simulator/42/advance" });
    assert.equal(no.statusCode, 404);
    const bad = await app.inject({ method: "POST", url: "/api/simulator/41/explode" });
    assert.equal(bad.statusCode, 400);
  });
});

describe("API: кеш підсумків паспортів", () => {
  const counted = (ttl: number) => {
    let reads = 0;
    const base = deps({ chain: { latestPrediction: async () => { reads++; return { exists: true, cycle: 73, remainingCycles: 57, modelVersion: V1, inputHash: sha256(inputFile) }; } } });
    return { d: { ...base, summaryTtlMs: ttl }, reads: () => reads };
  };

  it("без налаштування кеш вимкнено: кожен запит читає ланцюг", async () => {
    const { d, reads } = counted(0);
    const app = await buildApp(d);
    await app.inject("/api/passports");
    await app.inject("/api/passports");
    assert.equal(reads(), 2);
  });

  it("свіжий кеш не звертається до ланцюга повторно", async () => {
    const { d, reads } = counted(60_000);
    const app = await buildApp(d);
    await app.inject("/api/passports");
    await app.inject("/api/passports");
    await app.inject("/api/passports/1");
    assert.equal(reads(), 1);
  });

  it("мітка fresh скидає кеш, і стан читається заново", async () => {
    const { d, reads } = counted(60_000);
    const app = await buildApp(d);
    await app.inject("/api/passports");
    await app.inject(`/api/passports?fresh=${Date.now()}`);
    assert.equal(reads(), 2);
  });

  it("застарілий кеш віддається одразу, а оновлюється у фоні", async () => {
    const { d, reads } = counted(1);
    const app = await buildApp(d);
    await app.inject("/api/passports");
    await new Promise((r) => setTimeout(r, 10));
    const r = await app.inject("/api/passports");
    assert.equal(r.statusCode, 200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(reads(), 2);
  });

  it("одночасні запити не дублюють читання ланцюга", async () => {
    const { d, reads } = counted(60_000);
    const app = await buildApp(d);
    await Promise.all([app.inject("/api/passports"), app.inject("/api/passports"), app.inject("/api/passports")]);
    assert.equal(reads(), 1);
  });
});

describe("API: реєстрація нового паспорта (POST /api/passports)", () => {
  const SERIAL = "ENG-FD001-007-abc123";
  const serialHashOf = (s: string) => sha256(toUtf8Bytes(s));
  const body = { tokenId: 2, unit: 7, serial: SERIAL };

  // ланцюг знає паспорти №1 (із deps) і №2 (щойно випущений виробником)
  function withNewToken(over: { serialHash?: string; persisted?: unknown[] } = {}): ApiDeps {
    const base = deps();
    const passport = base.chain.passport;
    return {
      ...base,
      chain: {
        ...base.chain,
        passport: async (id) =>
          id === 2 ? { owner: "0xowner", issuer: "0xmaker", serialHash: over.serialHash ?? serialHashOf(SERIAL), docHash: "0xd", docCid: null } : passport(id),
      },
      simulator: { engines: async () => [{ unit: 41 }, { unit: 7 }], action: async () => ({}) },
      persistPassport: (p) => void over.persisted?.push(p),
    };
  }
  const post = (d: ApiDeps, payload: unknown) => buildApp(d).then((app) => app.inject({ method: "POST", url: "/api/passports", payload: payload as object }));

  it("реєструє паспорт: зберігає його, і він з'являється в списку", async () => {
    const persisted: unknown[] = [];
    const d = withNewToken({ persisted });
    const app = await buildApp(d);
    const r = await app.inject({ method: "POST", url: "/api/passports", payload: body });
    assert.equal(r.statusCode, 201);
    assert.deepEqual(r.json(), body);
    assert.deepEqual(persisted, [body]);
    const list = (await app.inject("/api/passports")).json();
    assert.deepEqual(list.map((p: { tokenId: number }) => p.tokenId), [1, 2]);
  });

  it("повторна реєстрація з тими самими даними не помилка (200), а нічого не дублює", async () => {
    const persisted: unknown[] = [];
    const app = await buildApp(withNewToken({ persisted }));
    await app.inject({ method: "POST", url: "/api/passports", payload: body });
    const again = await app.inject({ method: "POST", url: "/api/passports", payload: body });
    assert.equal(again.statusCode, 200);
    assert.equal(persisted.length, 1);
  });

  it("відхиляє токен, якого немає в ланцюгу (404)", async () => {
    const r = await post(withNewToken(), { ...body, tokenId: 9 });
    assert.equal(r.statusCode, 404);
    assert.equal(r.json().error.code, "passport_not_found");
  });

  it("відхиляє серійний номер, хеш якого не збігається з ланцюгом (400)", async () => {
    const r = await post(withNewToken({ serialHash: serialHashOf("ENG-FD001-007-інший") }), body);
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.code, "serial_hash_mismatch");
  });

  it("відхиляє серійний номер, де номер двигуна не збігається з вибраним (400)", async () => {
    const r = await post(withNewToken(), { ...body, unit: 8 });
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.code, "serial_unit_mismatch");
  });

  it("відхиляє серійний номер у неправильному форматі (400)", async () => {
    const r = await post(withNewToken(), { ...body, serial: "будь-що" });
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.code, "bad_serial");
  });

  it("відхиляє двигун, якого немає в наборі даних (400)", async () => {
    const d = withNewToken();
    d.simulator = { engines: async () => [{ unit: 41 }], action: async () => ({}) };
    const r = await post(d, body);
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.code, "unknown_engine");
  });

  it("не дає видати другий паспорт для двигуна, що вже має паспорт (409)", async () => {
    const d = withNewToken();
    d.passports.push({ tokenId: 5, unit: 7, serial: "ENG-FD001-007-zzz" });
    const r = await post(d, body);
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().error.code, "unit_taken");
  });

  it("не дає перепризначити зареєстрований токен іншому двигуну (409)", async () => {
    const r = await post(withNewToken(), { tokenId: 1, unit: 7, serial: SERIAL });
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().error.code, "token_taken");
  });

  it("не реєструє, якщо не вдалося зберегти (паспорт не потрапляє в список)", async () => {
    const d = withNewToken();
    d.persistPassport = () => { throw new Error("диск недоступний"); };
    const app = await buildApp(d);
    const r = await app.inject({ method: "POST", url: "/api/passports", payload: body });
    assert.ok(r.statusCode >= 500);
    assert.equal(d.passports.length, 1);
  });
});

describe("API: кеш екрана рішення й історії прогнозів", () => {
  /** Рахує звернення до ланцюга (прогноз, події) і до сервісу моделі (пояснення). */
  const counted = (ttl: number) => {
    const calls = { latest: 0, events: 0, predict: 0 };
    const base = deps();
    const d: ApiDeps = {
      ...base,
      summaryTtlMs: ttl,
      chain: {
        ...base.chain,
        latestPrediction: async (id) => { calls.latest++; return base.chain.latestPrediction(id); },
        predictionEvents: async (id) => { calls.events++; return base.chain.predictionEvents(id); },
      },
      model: { ...base.model, predict: async (unit, rows) => { calls.predict++; return base.model.predict(unit, rows); } },
    };
    return { d, calls };
  };

  it("без налаштування кеш вимкнено: кожен запит читає ланцюг і рахує пояснення", async () => {
    const { d, calls } = counted(0);
    const app = await buildApp(d);
    await app.inject("/api/passports/1/decision");
    await app.inject("/api/passports/1/decision");
    assert.deepEqual(calls, { latest: 2, events: 2, predict: 2 });
  });

  it("свіже рішення віддається з кешу: ні ланцюг, ні сервіс моделі повторно не питаються", async () => {
    const { d, calls } = counted(60_000);
    const app = await buildApp(d);
    const first = (await app.inject("/api/passports/1/decision")).json();
    const second = (await app.inject("/api/passports/1/decision")).json();
    assert.deepEqual(second, first);
    assert.deepEqual(calls, { latest: 1, events: 1, predict: 1 });
  });

  it("мітка fresh перечитує ланцюг, але пояснення того самого прогнозу не рахується вдруге", async () => {
    const { d, calls } = counted(60_000);
    const app = await buildApp(d);
    await app.inject("/api/passports/1/decision");
    const r = await app.inject(`/api/passports/1/decision?fresh=${Date.now()}`);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().explanation.available, true);
    assert.deepEqual(calls, { latest: 2, events: 2, predict: 1 });
  });

  it("новий цикл прогнозу дає нове пояснення", async () => {
    const { d, calls } = counted(60_000);
    let cycle = 73;
    const events = d.chain.predictionEvents;
    d.chain = {
      ...d.chain,
      latestPrediction: async () => ({ exists: true, cycle, remainingCycles: 57, modelVersion: V1, inputHash: sha256(inputFile) }),
      predictionEvents: async (id) => (await events(id)).map((e) => ({ ...e, cycle })),
    };
    const app = await buildApp(d);
    await app.inject("/api/passports/1/decision");
    cycle = 74;
    await app.inject(`/api/passports/1/decision?fresh=${Date.now()}`);
    assert.equal(calls.predict, 2);
  });

  it("помилка «ще немає прогнозу» не кешується", async () => {
    const { d } = counted(60_000);
    let exists = false;
    d.chain = { ...d.chain, latestPrediction: async () => ({ exists, cycle: 73, remainingCycles: 57, modelVersion: V1, inputHash: sha256(inputFile) }) };
    const app = await buildApp(d);
    assert.equal((await app.inject("/api/passports/1/decision")).statusCode, 404);
    exists = true;
    assert.equal((await app.inject("/api/passports/1/decision")).statusCode, 200);
  });

  it("історія прогнозів кешується, а fresh скидає її", async () => {
    const { d, calls } = counted(60_000);
    const app = await buildApp(d);
    await app.inject("/api/passports/1/predictions");
    await app.inject("/api/passports/1/predictions");
    assert.equal(calls.events, 1);
    await app.inject(`/api/passports/1/predictions?fresh=${Date.now()}`);
    assert.equal(calls.events, 2);
  });
});
