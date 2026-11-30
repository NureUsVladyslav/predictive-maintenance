import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { appendRuntimePassport, mergePassports, readRuntimePassports } from "../../scripts/lib/runtimePassports.ts";

const file = () => path.join(mkdtempSync(path.join(tmpdir(), "passports-")), "runtime", "passports.json");
const a = { tokenId: 4, unit: 7, serial: "ENG-FD001-007-a" };
const b = { tokenId: 5, unit: 8, serial: "ENG-FD001-008-b" };

describe("Список паспортів, доданих під час роботи", () => {
  it("немає файлу — порожній список", () => {
    assert.deepEqual(readRuntimePassports(file()), []);
  });

  it("записаний паспорт читається назад; каталог створюється сам", () => {
    const f = file();
    appendRuntimePassport(f, a);
    appendRuntimePassport(f, b);
    assert.deepEqual(readRuntimePassports(f), [a, b]);
  });

  it("повторний запис того самого токена нічого не дублює", () => {
    const f = file();
    appendRuntimePassport(f, a);
    appendRuntimePassport(f, a);
    assert.equal(readRuntimePassports(f).length, 1);
  });

  it("пошкоджений файл не валить службу: читається як порожній", () => {
    const f = file();
    appendRuntimePassport(f, a);
    writeFileSync(f, "{не json");
    assert.deepEqual(readRuntimePassports(f), []);
  });

  it("записи неправильної форми відкидаються", () => {
    const f = file();
    appendRuntimePassport(f, a);
    writeFileSync(f, JSON.stringify([a, { tokenId: "1" }, null, 5]));
    assert.deepEqual(readRuntimePassports(f), [a]);
  });

  it("об'єднання: початкові паспорти першими, дублі за токеном відкидаються", () => {
    assert.deepEqual(mergePassports([a], [a, b]), [a, b]);
    assert.deepEqual(mergePassports([], [b]), [b]);
  });
});
