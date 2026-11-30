import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLogScanner } from "../src/logScanner.ts";

/** Цепь із подіями в заданих блоках; запам'ятовує, які діапазони в неї питали. */
function fakeChain(events: number[], head: { value: number }) {
  const calls: Array<[number, number]> = [];
  const scanner = createLogScanner<number>({
    fromBlock: 100,
    chunk: 50,
    confirmations: 5,
    latestBlock: async () => head.value,
    fetchRange: async (_key, from, to) => {
      calls.push([from, to]);
      return events.filter((b) => b >= from && b <= to);
    },
  });
  return { scanner, calls };
}

describe("logScanner", () => {
  it("ділить діапазон на шматки не більше заданого розміру", async () => {
    const head = { value: 400 };
    const { scanner, calls } = fakeChain([120, 260, 399], head);
    const result = await scanner("k");
    assert.deepEqual(result, [120, 260, 399]);
    for (const [from, to] of calls) assert.ok(to - from + 1 <= 50, `діапазон ${from}-${to} завеликий`);
    assert.equal(calls[0][0], 100);
  });

  it("повторний виклик читає лише нові блоки, а не весь діапазон", async () => {
    const head = { value: 400 };
    const { scanner, calls } = fakeChain([120, 260], head);
    await scanner("k");
    const before = calls.length;
    head.value = 420;
    await scanner("k");
    const fresh = calls.slice(before);
    assert.ok(fresh.every(([from]) => from >= 390), "старі блоки не перечитуються");
  });

  it("не втрачає й не дублює подію в останніх блоках, які ще не вважаються стабільними", async () => {
    const head = { value: 400 };
    const { scanner } = fakeChain([398], head);
    assert.deepEqual(await scanner("k"), [398]);
    assert.deepEqual(await scanner("k"), [398]);
    head.value = 450;
    assert.deepEqual(await scanner("k"), [398]);
  });

  it("одночасні виклики не додають події двічі", async () => {
    const head = { value: 300 };
    const { scanner } = fakeChain([150, 250], head);
    const [a, b] = await Promise.all([scanner("k"), scanner("k")]);
    assert.deepEqual(a, [150, 250]);
    assert.deepEqual(b, [150, 250]);
  });

  it("після збою вузла не втрачає прогрес і дочитує решту", async () => {
    const head = { value: 400 };
    let fail = true;
    const scanner = createLogScanner<number>({
      fromBlock: 100,
      chunk: 50,
      confirmations: 5,
      latestBlock: async () => head.value,
      fetchRange: async (_k, from, to) => {
        if (fail && from >= 200) throw new Error("вузол недоступний");
        return [120, 260].filter((b) => b >= from && b <= to);
      },
    });
    await assert.rejects(scanner("k"));
    fail = false;
    assert.deepEqual(await scanner("k"), [120, 260]);
  });
});

describe("logScanner: обмеження одночасних запитів", () => {
  it("не виконує одночасно більше запитів, ніж дозволено", async () => {
    let active = 0;
    let peak = 0;
    const scanner = createLogScanner<number>({
      fromBlock: 0,
      chunk: 10,
      confirmations: 0,
      maxConcurrent: 2,
      latestBlock: async () => 99,
      fetchRange: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return [];
      },
    });
    await Promise.all(["a", "b", "c", "d", "e"].map((k) => scanner(k)));
    assert.ok(peak <= 2, `одночасно виконувалось ${peak} запитів`);
  });
});

describe("logScanner: разові події", () => {
  it("зупиняється на першому знайденому записі й більше нічого не читає", async () => {
    const calls: Array<[number, number]> = [];
    let latestCalls = 0;
    const scanner = createLogScanner<number>({
      fromBlock: 100,
      chunk: 50,
      confirmations: 5,
      latestBlock: async () => {
        latestCalls++;
        return 400;
      },
      fetchRange: async (_k, from, to) => {
        calls.push([from, to]);
        return [120].filter((b) => b >= from && b <= to);
      },
    });
    assert.deepEqual(await scanner("k", true), [120]);
    assert.equal(calls.length, 1, "після знахідки в першому шматку далі не читаємо");
    assert.deepEqual(await scanner("k", true), [120]);
    assert.equal(calls.length, 1, "повторний виклик не звертається до вузла");
    assert.equal(latestCalls, 1);
  });

  it("якщо запису ще немає, шукає далі й перевіряє хвіст", async () => {
    const scanner = createLogScanner<number>({
      fromBlock: 100,
      chunk: 50,
      confirmations: 5,
      latestBlock: async () => 400,
      fetchRange: async (_k, from, to) => [398].filter((b) => b >= from && b <= to),
    });
    assert.deepEqual(await scanner("k", true), [398]);
  });
});
