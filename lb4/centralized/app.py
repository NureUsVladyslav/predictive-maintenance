"""Централізований варіант того самого сценарію (для порівняння з блокчейном у ЛР 4): FastAPI + SQLite.

Ті самі правила, що в контрактах MaintenanceOrders / WarrantyAgreement / EquipmentPassport:
  * цикл прогнозу лише зростає; прогноз ≤ порогу створює наряд, якщо відкритого наряду немає;
  * наряд: Created → Funded → Accepted → Done → Confirmed; кошти підряднику зараховуються при підтвердженні;
  * гарантія: виплата власнику, якщо відмова раніше за прогноз на понад допуск або версія моделі інша; інакше повернення виробнику;
  * схема «зарахування й виведення» (pending-баланс + withdraw).
Різниця, заради якої це порівняння: тут довіра до адміністратора БД. Автентифікація — лише заголовок X-User (спрощено навмисно:
  у блокчейні її замінює підпис транзакції, і порівнюється саме вартість/затримка/захист від підміни, а не повнота IAM).
"""
import hashlib, json, os, sqlite3, time
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel

DB = os.environ.get("CENTRAL_DB", "central.db")
THRESHOLD = 20
app = FastAPI(title="Централізований варіант (SQLite)")


def conn():
    c = sqlite3.connect(DB, timeout=30, isolation_level=None)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("PRAGMA synchronous=FULL")  # як справжня БД: коміт чекає запису на диск
    return c


def init():
    c = conn()
    c.executescript("""
    CREATE TABLE IF NOT EXISTS passports(token INTEGER PRIMARY KEY, issuer TEXT, owner TEXT, serial TEXT, doc_hash TEXT, doc_ref TEXT);
    CREATE TABLE IF NOT EXISTS predictions(id INTEGER PRIMARY KEY AUTOINCREMENT, token INTEGER, cycle INTEGER, remaining INTEGER, model TEXT, input_hash TEXT, input_ref TEXT, ts REAL);
    CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY AUTOINCREMENT, token INTEGER, status TEXT, cost INTEGER, contractor TEXT, report_hash TEXT, report_ref TEXT);
    CREATE TABLE IF NOT EXISTS agreements(token INTEGER PRIMARY KEY, manufacturer TEXT, payout INTEGER, tolerance INTEGER, model TEXT, status TEXT);
    CREATE TABLE IF NOT EXISTS failures(token INTEGER PRIMARY KEY, cycle INTEGER);
    CREATE TABLE IF NOT EXISTS pending(account TEXT PRIMARY KEY, amount INTEGER NOT NULL DEFAULT 0);
    """)
    c.close()


def add_pending(c, account, amount):
    c.execute("INSERT INTO pending(account, amount) VALUES(?,?) ON CONFLICT(account) DO UPDATE SET amount = amount + ?", (account, amount, amount))


class Mint(BaseModel):
    token: int; owner: str; serial: str; doc_hash: str; doc_ref: str
class Pred(BaseModel):
    token: int; cycle: int; remaining: int; model: str; input_hash: str; input_ref: str
class Agree(BaseModel):
    token: int; payout: int; tolerance: int; model: str
class Fund(BaseModel):
    order: int; amount: int
class Done(BaseModel):
    order: int; report_hash: str; report_ref: str
class OrderRef(BaseModel):
    order: int
class Fail(BaseModel):
    token: int; cycle: int


def tx(fn):
    """Одна транзакція БД на виклик: або всі зміни, або жодної."""
    def run(*a, **kw):
        c = conn()
        try:
            c.execute("BEGIN IMMEDIATE")
            r = fn(c, *a, **kw)
            c.execute("COMMIT")
            return r
        except HTTPException:
            c.execute("ROLLBACK"); raise
        finally:
            c.close()
    return run


def need(cond, code, msg):
    if not cond:
        raise HTTPException(409, {"code": code, "message": msg})


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/passports")
def mint(b: Mint, x_user: str = Header(...)):
    @tx
    def f(c):
        need(c.execute("SELECT 1 FROM passports WHERE token=?", (b.token,)).fetchone() is None, "exists", "паспорт існує")
        c.execute("INSERT INTO passports VALUES(?,?,?,?,?,?)", (b.token, x_user, b.owner, b.serial, b.doc_hash, b.doc_ref))
        return {"token": b.token}
    return f()


@app.post("/agreements")
def agreement(b: Agree, x_user: str = Header(...)):
    @tx
    def f(c):
        p = c.execute("SELECT issuer FROM passports WHERE token=?", (b.token,)).fetchone()
        need(p is not None and p["issuer"] == x_user, "not_issuer", "лише виробник паспорта")
        need(c.execute("SELECT 1 FROM agreements WHERE token=?", (b.token,)).fetchone() is None, "exists", "угода існує")
        c.execute("INSERT INTO agreements VALUES(?,?,?,?,?,?)", (b.token, x_user, b.payout, b.tolerance, b.model, "Active"))
        return {"ok": True}
    return f()


@app.post("/predictions")
def prediction(b: Pred, x_user: str = Header(...)):
    @tx
    def f(c):
        need(x_user == "oracle", "not_oracle", "лише оракул")
        need(c.execute("SELECT 1 FROM passports WHERE token=?", (b.token,)).fetchone() is not None, "no_passport", "паспорта немає")
        need(c.execute("SELECT 1 FROM failures WHERE token=?", (b.token,)).fetchone() is None, "failed", "відмову вже зафіксовано")
        last = c.execute("SELECT cycle FROM predictions WHERE token=? ORDER BY id DESC LIMIT 1", (b.token,)).fetchone()
        need(last is None or b.cycle > last["cycle"], "cycle_not_increasing", "цикл не зростає")
        c.execute("INSERT INTO predictions(token,cycle,remaining,model,input_hash,input_ref,ts) VALUES(?,?,?,?,?,?,?)", (b.token, b.cycle, b.remaining, b.model, b.input_hash, b.input_ref, time.time()))
        created = None
        if b.remaining <= THRESHOLD:
            open_o = c.execute("SELECT 1 FROM orders WHERE token=? AND status IN ('Created','Funded','Accepted','Done')", (b.token,)).fetchone()
            if not open_o:
                created = c.execute("INSERT INTO orders(token,status,cost) VALUES(?,?,0)", (b.token, "Created")).lastrowid
        return {"order": created}
    return f()


@app.post("/orders/fund")
def fund(b: Fund, x_user: str = Header(...)):
    @tx
    def f(c):
        o = c.execute("SELECT o.*, p.owner FROM orders o JOIN passports p ON p.token=o.token WHERE o.id=?", (b.order,)).fetchone()
        need(o is not None and o["status"] == "Created" and o["owner"] == x_user, "bad_state", "наряд не в стані Created або не власник")
        c.execute("UPDATE orders SET status='Funded', cost=? WHERE id=?", (b.amount, b.order)); return {"ok": True}
    return f()


@app.post("/orders/accept")
def accept(b: OrderRef, x_user: str = Header(...)):
    @tx
    def f(c):
        o = c.execute("SELECT * FROM orders WHERE id=?", (b.order,)).fetchone()
        need(o is not None and o["status"] == "Funded", "bad_state", "наряд не в стані Funded")
        c.execute("UPDATE orders SET status='Accepted', contractor=? WHERE id=?", (x_user, b.order)); return {"ok": True}
    return f()


@app.post("/orders/done")
def done(b: Done, x_user: str = Header(...)):
    @tx
    def f(c):
        o = c.execute("SELECT * FROM orders WHERE id=?", (b.order,)).fetchone()
        need(o is not None and o["status"] == "Accepted" and o["contractor"] == x_user, "bad_state", "лише підрядник наряду")
        c.execute("UPDATE orders SET status='Done', report_hash=?, report_ref=? WHERE id=?", (b.report_hash, b.report_ref, b.order)); return {"ok": True}
    return f()


@app.post("/orders/confirm")
def confirm(b: OrderRef, x_user: str = Header(...)):
    @tx
    def f(c):
        o = c.execute("SELECT o.*, p.owner FROM orders o JOIN passports p ON p.token=o.token WHERE o.id=?", (b.order,)).fetchone()
        need(o is not None and o["status"] == "Done" and o["owner"] == x_user, "bad_state", "лише власник підтверджує виконане")
        c.execute("UPDATE orders SET status='Confirmed' WHERE id=?", (b.order,)); add_pending(c, o["contractor"], o["cost"]); return {"ok": True}
    return f()


@app.post("/failures")
def failure(b: Fail, x_user: str = Header(...)):
    @tx
    def f(c):
        need(x_user == "oracle", "not_oracle", "лише оракул")
        p = c.execute("SELECT * FROM passports WHERE token=?", (b.token,)).fetchone()
        need(p is not None and c.execute("SELECT 1 FROM failures WHERE token=?", (b.token,)).fetchone() is None, "bad_state", "паспорта немає або відмову вже зафіксовано")
        last = c.execute("SELECT * FROM predictions WHERE token=? ORDER BY id DESC LIMIT 1", (b.token,)).fetchone()
        need(last is None or b.cycle >= last["cycle"], "failure_before_prediction", "відмова раніше за останній прогноз")
        c.execute("INSERT INTO failures VALUES(?,?)", (b.token, b.cycle))
        a = c.execute("SELECT * FROM agreements WHERE token=?", (b.token,)).fetchone()
        reason = None
        if a and a["status"] == "Active":
            ignored = c.execute("SELECT 1 FROM orders WHERE token=? AND status IN ('Created','Funded','Accepted','Done')", (b.token,)).fetchone()
            if last is None: paid, reason = False, "NoPrediction"
            elif ignored: paid, reason = False, "OwnerIgnoredMaintenance"
            elif last["model"] != a["model"]: paid, reason = True, "ModelMismatch"
            elif b.cycle + a["tolerance"] < last["cycle"] + last["remaining"]: paid, reason = True, "EarlierThanPrediction"
            else: paid, reason = False, "WithinTolerance"
            add_pending(c, p["owner"] if paid else a["manufacturer"], a["payout"])
            c.execute("UPDATE agreements SET status=? WHERE token=?", ("Paid" if paid else "ClosedNoPayout", b.token))
        return {"reason": reason}
    return f()


@app.post("/withdraw")
def withdraw(x_user: str = Header(...)):
    @tx
    def f(c):
        r = c.execute("SELECT amount FROM pending WHERE account=?", (x_user,)).fetchone()
        need(r is not None and r["amount"] > 0, "nothing", "нічого виводити")
        c.execute("UPDATE pending SET amount=0 WHERE account=?", (x_user,)); return {"amount": r["amount"]}
    return f()


@app.get("/passports/{token}/state")
def state(token: int):
    c = conn()
    r = {"predictions": [dict(x) for x in c.execute("SELECT * FROM predictions WHERE token=?", (token,))],
         "orders": [dict(x) for x in c.execute("SELECT * FROM orders WHERE token=?", (token,))],
         "agreement": (lambda a: dict(a) if a else None)(c.execute("SELECT * FROM agreements WHERE token=?", (token,)).fetchone()),
         "pending": {x["account"]: x["amount"] for x in c.execute("SELECT * FROM pending")}}
    c.close(); return r


init()
