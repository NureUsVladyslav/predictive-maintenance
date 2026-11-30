import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { sha256 } from "ethers";
import Fastify, { type FastifyInstance } from "fastify";
import type { ApiDeps, Passport, PredictionEvent } from "./ports.ts";

const tokenParams = { type: "object", required: ["tokenId"], properties: { tokenId: { type: "integer", minimum: 1 } } } as const;
const passportRefSchema = { type: "object", properties: { tokenId: { type: "integer" }, unit: { type: "integer" }, serial: { type: "string" } } } as const;
const errorSchema = { type: "object", properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } } } } as const;

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface VerificationCheck {
  id: string;
  title: string;
  ok: boolean;
  expected?: string;
  actual?: string;
  note?: string;
}

/** Інтервал із відповіді сервісу моделі: нижня й верхня межа залишкового ресурсу. */
export async function buildApp(deps: ApiDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  // swagger має бути підключений до маршрутів, інакше вони не потраплять у схему OpenAPI
  await app.register(cors, { origin: true });
  await app.register(swagger, {
    openapi: {
      info: {
        title: "API системи предиктивного обслуговування",
        version: "1.0.0",
        description:
          "Читання стану з ланцюга й позаланцюгових сервісів (паспорти, прогнози, аудит, перевірка цілісності). " +
          "API не зберігає приватних ключів і не підписує транзакції: усі зміни стану користувач підписує гаманцем у веб-інтерфейсі.",
      },
      tags: [
        { name: "system", description: "Службові" },
        { name: "passports", description: "Паспорти агрегатів і рішення за прогнозами" },
        { name: "audit", description: "Аудит і перевірка цілісності" },
        { name: "models", description: "Версії моделей" },
        { name: "oracle", description: "Журнал оракула" },
        { name: "demo", description: "Керування імітатором (лише для демонстрації)" },
      ],
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.status(error.status).send({ error: { code: error.code, message: error.message } });
    const e = error as { validation?: unknown; statusCode?: number; message?: string };
    if (e.validation) return reply.status(400).send({ error: { code: "bad_request", message: e.message ?? "Некоректний запит" } });
    return reply.status(502).send({ error: { code: "upstream_error", message: e.message ?? "Помилка зовнішнього сервісу" } });
  });

  const findPassport = async (tokenId: number): Promise<Passport & { owner: string }> => {
    const known = deps.passports.find((p) => p.tokenId === tokenId);
    const onChain = await deps.chain.passport(tokenId);
    if (!known || !onChain) throw new HttpError(404, "passport_not_found", `Паспорта №${tokenId} немає`);
    return { ...known, owner: onChain.owner };
  };

  const summary = async (p: Passport) => {
    const [onChain, last, failed, order, agreement, failure, claim] = await Promise.all([
      deps.chain.passport(p.tokenId),
      deps.chain.latestPrediction(p.tokenId),
      deps.chain.isFailed(p.tokenId),
      deps.chain.latestOrder(p.tokenId),
      deps.chain.agreement(p.tokenId),
      deps.chain.failure(p.tokenId),
      deps.chain.claim(p.tokenId),
    ]);
    const model = last.exists ? await deps.chain.model(last.modelVersion) : null;
    return {
      tokenId: p.tokenId,
      unit: p.unit,
      serial: p.serial,
      owner: onChain?.owner ?? null,
      issuer: onChain?.issuer ?? null,
      failed,
      prediction: last.exists
        ? { cycle: last.cycle, remainingCycles: last.remainingCycles, modelVersion: last.modelVersion, modelStatus: model?.status ?? "None" }
        : null,
      order,
      agreement,
      failure,
      claim,
    };
  };

  // Кеш відповідей: читання стану з ланцюга повільне (секунди на публічному вузлі), а екрани опитують API постійно.
  // Свіжий запис віддається одразу, застарілий — теж одразу, але оновлення йде у фоні. Після транзакції сайт додає
  // ?fresh=<мітка часу>: більша за попередню мітка скидає всі кеші, і наступні запити бачать новий стан.
  type Summary = Awaited<ReturnType<typeof summary>>;
  const ttl = deps.summaryTtlMs ?? 0;
  let generation = 0;
  const caches: { clear(): void }[] = [];
  const makeCache = <T,>() => {
    const store = new Map<string, { value: T; at: number }>();
    const inflight = new Map<string, Promise<T>>();
    const load = (key: string, loader: () => Promise<T>): Promise<T> => {
      const running = inflight.get(key);
      if (running) return running;
      const started = generation;
      const run: Promise<T> = loader()
        .then((value) => {
          if (started === generation) store.set(key, { value, at: Date.now() });
          return value;
        })
        .finally(() => {
          if (inflight.get(key) === run) inflight.delete(key);
        });
      inflight.set(key, run);
      return run;
    };
    const cache = {
      clear() {
        store.clear();
        inflight.clear();
      },
      async get(key: string, loader: () => Promise<T>, fresh = 0): Promise<T> {
        if (ttl <= 0) return loader();
        if (fresh > generation) {
          generation = fresh;
          for (const c of caches) c.clear();
        }
        const hit = store.get(key);
        if (!hit) return load(key, loader);
        if (Date.now() - hit.at > ttl) void load(key, loader).catch(() => undefined);
        return hit.value;
      },
    };
    caches.push(cache);
    return cache;
  };
  const summaries = makeCache<Summary>();
  const decisions = makeCache<unknown>();
  const predictionLists = makeCache<unknown>();
  const cachedSummary = (p: Passport, fresh = 0): Promise<Summary> => summaries.get(String(p.tokenId), () => summary(p), fresh);
  // Пояснення (файл вхідних даних і SHAP) для одного циклу прогнозу не змінюється, тому рахується один раз на хвилину, а не на кожен запит
  const explanations = new Map<string, { value: unknown; at: number }>();
  const freshQuery = { type: "object", properties: { fresh: { type: "number", description: "Мітка часу останньої транзакції: скидає кеш підсумків" } } } as const;

  // --- службові ---

  app.get("/health", { schema: { tags: ["system"], summary: "Стан API", response: { 200: { type: "object", properties: { status: { type: "string" } } } } } }, async () => ({ status: "ok" }));

  app.get("/api/config", { schema: { tags: ["system"], summary: "Мережа, адреси контрактів і паспорти для веб-інтерфейсу" } }, async () => ({
    network: deps.networkName,
    chainId: await deps.chain.chainId(),
    maintenanceThreshold: await deps.chain.maintenanceThreshold(),
    rpcUrl: deps.rpcUrl ?? null,
    contracts: deps.contracts,
    passports: deps.passports,
  }));

  // --- паспорти ---

  app.get("/api/passports", { schema: { tags: ["passports"], summary: "Усі паспорти зі станом", querystring: freshQuery } }, async (request) => {
    const { fresh } = request.query as { fresh?: number };
    return Promise.all(deps.passports.map((p) => cachedSummary(p, fresh)));
  });

  app.get("/api/passports/:tokenId", { schema: { tags: ["passports"], summary: "Паспорт зі станом", params: tokenParams, querystring: freshQuery, response: { 404: errorSchema } } }, async (request) => {
    const { tokenId } = request.params as { tokenId: number };
    const { fresh } = request.query as { fresh?: number };
    const p = await findPassport(tokenId);
    return cachedSummary(p, fresh);
  });

  // Реєстрація паспорта, випущеного з інтерфейсу. Транзакцію (випуск) підписує виробник у гаманці, API лише
  // запам'ятовує, якому двигуну імітатора відповідає токен, і оракул починає публікувати для нього прогнози.
  // Підробити відповідність неможливо: серійний номер містить номер двигуна, а його хеш уже записано в ланцюгу.
  app.post(
    "/api/passports",
    {
      schema: {
        tags: ["passports"],
        summary: "Зареєструвати випущений паспорт: зв'язати токен із двигуном, щоб оракул почав публікувати прогнози",
        body: {
          type: "object",
          required: ["tokenId", "unit", "serial"],
          additionalProperties: false,
          properties: { tokenId: { type: "integer", minimum: 1 }, unit: { type: "integer", minimum: 1 }, serial: { type: "string", minLength: 1, maxLength: 64 } },
        },
        response: { 200: passportRefSchema, 201: passportRefSchema, 400: errorSchema, 404: errorSchema, 409: errorSchema },
      },
    },
    async (request, reply) => {
      const { tokenId, unit, serial } = request.body as Passport;
      const same = deps.passports.find((p) => p.tokenId === tokenId);
      if (same) {
        // повторний запит із тими самими даними не помилка: так сайт безпечно повторює реєстрацію після збою
        if (same.unit === unit && same.serial === serial) return reply.status(200).send(same);
        throw new HttpError(409, "token_taken", `Паспорт №${tokenId} уже зареєстровано для іншого двигуна`);
      }
      const inSerial = /^ENG-FD001-(\d{3})-[0-9A-Za-z]{1,16}$/.exec(serial);
      if (!inSerial) throw new HttpError(400, "bad_serial", "Серійний номер має вигляд ENG-FD001-<номер двигуна з трьох цифр>-<код>");
      if (Number(inSerial[1]) !== unit) throw new HttpError(400, "serial_unit_mismatch", "Номер двигуна в серійному номері не збігається з вибраним двигуном");
      if (deps.passports.some((p) => p.unit === unit)) throw new HttpError(409, "unit_taken", `Двигун ${unit} уже має паспорт`);
      const engines = (await deps.simulator.engines()) as { unit: number }[];
      if (!engines.some((e) => e.unit === unit)) throw new HttpError(400, "unknown_engine", `Двигуна ${unit} немає в наборі даних імітатора`);
      const onChain = await deps.chain.passport(tokenId);
      if (!onChain) throw new HttpError(404, "passport_not_found", `Паспорта №${tokenId} у ланцюгу немає`);
      if (sha256(new TextEncoder().encode(serial)) !== onChain.serialHash.toLowerCase()) {
        throw new HttpError(400, "serial_hash_mismatch", "Хеш серійного номера не збігається з записаним у ланцюгу: паспорт випущено для іншого агрегата");
      }
      // під час очікувань вище могла прийти така сама реєстрація: перевіряємо ще раз без пауз, і лише тоді записуємо
      if (deps.passports.some((p) => p.tokenId === tokenId || p.unit === unit)) throw new HttpError(409, "unit_taken", `Двигун ${unit} або паспорт №${tokenId} уже зареєстровано`);
      const passport: Passport = { tokenId, unit, serial };
      await deps.persistPassport?.(passport);
      deps.passports.push(passport);
      return reply.status(201).send(passport);
    },
  );

  app.get(
    "/api/passports/:tokenId/predictions",
    { schema: { tags: ["audit"], summary: "Аудит: історія прогнозів із подій ланцюга", params: tokenParams, querystring: freshQuery, response: { 404: errorSchema } } },
    async (request) => {
      const { tokenId } = request.params as { tokenId: number };
      const { fresh } = request.query as { fresh?: number };
      await findPassport(tokenId);
      return predictionLists.get(
        String(tokenId),
        async () => {
          const events = await deps.chain.predictionEvents(tokenId);
          // статуси версій моделі питаємо одночасно, а не по черзі
          const versions = [...new Set(events.map((e) => e.modelVersion))];
          const statuses = new Map(await Promise.all(versions.map(async (v) => [v, (await deps.chain.model(v)).status] as const)));
          return events.map((e) => ({ ...e, modelStatus: statuses.get(e.modelVersion) ?? "None" }));
        },
        fresh,
      );
    },
  );

  app.get(
    "/api/passports/:tokenId/decision",
    { schema: { tags: ["passports"], summary: "Екран рішення: прогноз із ланцюга, упевненість і головні чинники", params: tokenParams, querystring: freshQuery, response: { 404: errorSchema } } },
    async (request) => {
      const { tokenId } = request.params as { tokenId: number };
      const { fresh } = request.query as { fresh?: number };
      const p = await findPassport(tokenId);
      return decisions.get(String(tokenId), () => decide(p), fresh);
    },
  );

  const decide = async (p: Passport) => {
    const tokenId = p.tokenId;
    // три незалежні читання з ланцюга одночасно, а не по черзі
    const [last, events, order] = await Promise.all([deps.chain.latestPrediction(tokenId), deps.chain.predictionEvents(tokenId), deps.chain.latestOrder(tokenId)]);
    if (!last.exists) throw new HttpError(404, "no_prediction", "Для цього паспорта ще немає прогнозу");
    const event = latestEvent(events, last.cycle);
    const base = {
      tokenId,
      unit: p.unit,
      cycle: last.cycle,
      remainingCycles: last.remainingCycles,
      modelVersion: last.modelVersion,
      inputHash: last.inputHash,
      txHash: event?.txHash ?? null,
      blockNumber: event?.blockNumber ?? null,
      order,
    };
    // Пояснення відтворюється з тих самих вхідних даних, що опубліковані в ланцюгу (їхній хеш перевіряється)
    if (!event) return { ...base, explanation: { available: false, reason: "Подію прогнозу не знайдено" } };
    const key = `${tokenId}:${last.cycle}:${last.modelVersion}:${last.inputHash}`;
    const known = ttl > 0 ? explanations.get(key) : undefined;
    if (known && Date.now() - known.at < 60_000) return { ...base, explanation: known.value };
    try {
      const bytes = await deps.files.get(event.inputCid);
      if (sha256(bytes) !== last.inputHash) {
        return { ...base, explanation: { available: false, reason: "Хеш файлу вхідних даних не збігається з ланцюгом: файл підмінено" } };
      }
      const input = JSON.parse(new TextDecoder().decode(bytes)) as { rows: unknown[] };
      const result = await deps.model.predict(p.unit, input.rows);
      const explanation = {
        available: true,
        method: result.explanation_method,
        uncertaintyCycles: result.uncertainty_cycles,
        interval90: result.interval90,
        factors: result.factors,
        // чи дає модель, що працює зараз, той самий результат, що записаний у ланцюгу
        reproduced: result.model_version === last.modelVersion && Math.round(result.remaining_cycles) === last.remainingCycles,
        serviceModelVersion: result.model_version,
      };
      if (ttl > 0) {
        explanations.set(key, { value: explanation, at: Date.now() });
        if (explanations.size > 200) explanations.delete(explanations.keys().next().value as string);
      }
      return { ...base, explanation };
    } catch (error) {
      return { ...base, explanation: { available: false, reason: `Сервіс моделі недоступний: ${(error as Error).message}` } };
    }
  };

  // --- аудит і цілісність ---

  app.post(
    "/api/passports/:tokenId/verify",
    { schema: { tags: ["audit"], summary: "Перевірка цілісності: хеші в ланцюгу ↔ файли у сховищі ↔ модель", params: tokenParams, response: { 404: errorSchema } } },
    async (request) => {
      const { tokenId } = request.params as { tokenId: number };
      await findPassport(tokenId);
      const checks: VerificationCheck[] = [];
      const onChain = await deps.chain.passport(tokenId);
      const last = await deps.chain.latestPrediction(tokenId);

      if (onChain?.docCid) {
        checks.push(await hashCheck("passport_doc", "Документація паспорта", onChain.docHash, deps.files, onChain.docCid));
      }
      if (last.exists) {
        const event = latestEvent(await deps.chain.predictionEvents(tokenId), last.cycle);
        if (event) checks.push(await hashCheck("prediction_input", `Вхідні дані прогнозу (цикл ${last.cycle})`, last.inputHash, deps.files, event.inputCid));
        const model = await deps.chain.model(last.modelVersion);
        checks.push({
          id: "model_registered",
          title: "Версія моделі зареєстрована й діюча",
          ok: model.status === "Active",
          expected: "Active",
          actual: model.status,
          note: model.status === "Deprecated" ? "Версію виведено з ужитку" : undefined,
        });
        try {
          const info = await deps.model.info();
          checks.push({
            id: "model_running",
            title: "Модель на сервісі збігається з версією прогнозу",
            ok: info.model_version === last.modelVersion,
            expected: last.modelVersion,
            actual: info.model_version,
          });
        } catch {
          checks.push({ id: "model_running", title: "Модель на сервісі збігається з версією прогнозу", ok: false, note: "Сервіс моделі недоступний" });
        }
        if (model.modelCid) {
          checks.push(await hashCheck("model_file", "Файл моделі у сховищі = версія моделі в реєстрі", last.modelVersion, deps.files, model.modelCid));
        }
        if (model.cardCid) {
          checks.push(await hashCheck("model_card", "Картка моделі у сховищі", model.cardHash, deps.files, model.cardCid));
        }
      }
      return { tokenId, ok: checks.length > 0 && checks.every((c) => c.ok), checkedAt: new Date().toISOString(), checks };
    },
  );

  // --- моделі ---

  app.get("/api/models", { schema: { tags: ["models"], summary: "Версії моделей із реєстру" } }, async () => {
    const versions = await deps.chain.modelVersions();
    return Promise.all(versions.map((v) => deps.chain.model(v)));
  });

  app.get("/api/models/running", { schema: { tags: ["models"], summary: "Модель, що працює на сервісі зараз, і її статус у реєстрі" } }, async () => {
    const info = await deps.model.info();
    const registered = await deps.chain.model(info.model_version);
    return { ...info, registry: registered, inRegistry: registered.status === "Active" };
  });

  // --- оракул ---

  app.get(
    "/api/oracle/journal",
    { schema: { tags: ["oracle"], summary: "Журнал оракула (останні записи)", querystring: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 500, default: 50 } } } } },
    async (request) => {
      const { limit } = request.query as { limit: number };
      return deps.journal.entries().slice(-limit).reverse();
    },
  );

  app.get("/api/oracle/status", { schema: { tags: ["oracle"], summary: "Підсумок журналу оракула" } }, async () => {
    const latest = new Map<string, Record<string, unknown>>();
    for (const e of deps.journal.entries()) latest.set(String(e.key), e);
    const counts: Record<string, number> = {};
    for (const e of latest.values()) counts[String(e.status)] = (counts[String(e.status)] ?? 0) + 1;
    const all = deps.journal.entries();
    return { operations: latest.size, counts, lastActivity: all.length ? (all[all.length - 1].ts as string) : null };
  });

  // --- файли ---

  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: 5 * 1024 * 1024 }, (_request, body, done) => done(null, body));

  app.post(
    "/api/files",
    { schema: { tags: ["audit"], summary: "Завантажити файл (звіт підрядника) у сховище: повертає CID і SHA-256", consumes: ["application/octet-stream"] } },
    async (request) => {
      const body = request.body as Buffer | undefined;
      if (!body || body.length === 0) throw new HttpError(400, "empty_file", "Файл порожній");
      const bytes = new Uint8Array(body);
      return { cid: await deps.files.put(bytes), hash: sha256(bytes), size: bytes.length };
    },
  );

  app.get(
    "/api/files/:cid",
    { schema: { tags: ["audit"], summary: "Скачати файл зі сховища за CID", params: { type: "object", required: ["cid"], properties: { cid: { type: "string", minLength: 1, maxLength: 200 } } } } },
    async (request, reply) => {
      const { cid } = request.params as { cid: string };
      let bytes: Uint8Array;
      try {
        bytes = await deps.files.get(cid);
      } catch {
        throw new HttpError(404, "file_not_found", "Файлу немає у сховищі");
      }
      return reply.header("content-type", "application/octet-stream").header("content-disposition", `attachment; filename="${cid.slice(0, 40)}.json"`).send(Buffer.from(bytes));
    },
  );

  // --- демонстрація ---

  app.get("/api/simulator/engines", { schema: { tags: ["demo"], summary: "Двигуни імітатора й їхній поточний цикл" } }, async () => deps.simulator.engines());

  app.post(
    "/api/simulator/:unit/:action",
    {
      schema: {
        tags: ["demo"],
        summary: "Просунути двигун (advance), імітувати відмову (fail) або скинути (reset)",
        params: { type: "object", required: ["unit", "action"], properties: { unit: { type: "integer", minimum: 1, maximum: 100 }, action: { type: "string", enum: ["advance", "fail", "reset"] } } },
        body: { type: "object", nullable: true, properties: { cycles: { type: "integer", minimum: 1, maximum: 500 } } },
      },
    },
    async (request) => {
      const { unit, action } = request.params as { unit: number; action: "advance" | "fail" | "reset" };
      if (!deps.passports.some((p) => p.unit === unit)) throw new HttpError(404, "engine_not_in_system", `Двигун ${unit} не має паспорта в системі`);
      const body = (request.body ?? {}) as { cycles?: number };
      return deps.simulator.action(unit, action, body.cycles ?? 10);
    },
  );

  return app;
}

function latestEvent(events: PredictionEvent[], cycle: number): PredictionEvent | undefined {
  return [...events].reverse().find((e) => e.cycle === cycle);
}

async function hashCheck(id: string, title: string, expected: string, files: ApiDeps["files"], cid: string): Promise<VerificationCheck> {
  try {
    const actual = sha256(await files.get(cid));
    return { id, title, ok: actual === expected, expected, actual, note: actual === expected ? undefined : "Хеш файлу не збігається з ланцюгом" };
  } catch (error) {
    return { id, title, ok: false, expected, note: `Файл недоступний: ${(error as Error).message}` };
  }
}
