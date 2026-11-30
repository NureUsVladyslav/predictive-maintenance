import { useCallback, useEffect, useState } from "react";
import { AuditView } from "./Audit";
import { DemoView } from "./Demo";
import { Overview } from "./Overview";
import { api, markFresh, type Config } from "./api";
import { RefreshContext } from "./hooks";
import { ContractorView, ManufacturerView, OwnerView } from "./roles";
import { TxProvider } from "./tx";
import { Chip, TxLog } from "./ui";
import { short } from "./format";
import { WalletProvider, useWallet } from "./wallet";

type Tab = "overview" | "owner" | "contractor" | "manufacturer" | "audit" | "demo";

export default function App() {
  const [config, setConfig] = useState<Config | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const bump = useCallback(() => {
    markFresh(); // після транзакції просимо API не віддавати кеш
    setTick((t) => t + 1);
  }, []);

  useEffect(() => {
    api.config().then(setConfig).catch((e: Error) => setError(e.message));
  }, []);

  if (error) return <main className="shell"><div className="banner banner-bad" role="alert">API недоступний: {error}. Перевірте, що сервіс запущено (docker compose up).</div></main>;
  if (!config) return <main className="shell"><p className="muted">Завантаження…</p></main>;

  return (
    <RefreshContext.Provider value={{ tick, bump }}>
      <WalletProvider config={config}>
        <TxProvider onConfirmed={bump}>
          <Shell />
        </TxProvider>
      </WalletProvider>
    </RefreshContext.Provider>
  );
}

function Shell() {
  const { config, address, correctNetwork, chainId, roles, hasWallet, error, connect, switchNetwork } = useWallet();
  const [tab, setTab] = useState<Tab>("overview");
  const threshold = config.maintenanceThreshold;

  const roleChips = [
    roles.contractor && "підрядник",
    roles.manufacturer && "виробник",
    roles.oracle && "оракул",
    roles.admin && "адміністратор",
  ].filter(Boolean) as string[];

  const tabs: { id: Tab; label: string; visible: boolean }[] = [
    { id: "overview", label: "Огляд і рішення", visible: true },
    { id: "owner", label: "Власник", visible: !!address && correctNetwork },
    { id: "contractor", label: "Підрядник", visible: roles.contractor },
    { id: "manufacturer", label: "Виробник", visible: roles.manufacturer },
    { id: "audit", label: "Аудит", visible: true },
    { id: "demo", label: "Демо", visible: true },
  ];
  const active = tabs.find((t) => t.id === tab && t.visible) ? tab : "overview";

  return (
    <main className="shell">
      <header className="top">
        <div>
          <h1>Паспорт обладнання</h1>
          <p className="muted">Предиктивне обслуговування авіадвигунів · NASA C-MAPSS FD001 · мережа {config.network}</p>
        </div>
        <div className="wallet" data-testid="wallet">
          {address ? (
            <>
              <span className="addr" data-testid="address">{short(address, 6, 4)}</span>
              {roleChips.map((r) => <Chip key={r} tone="info">{r}</Chip>)}
            </>
          ) : (
            <button className="btn btn-primary" onClick={connect} data-testid="connect">Підключити гаманець</button>
          )}
        </div>
      </header>

      {!hasWallet && <div className="banner banner-warn" role="status">Гаманець не знайдено: можна переглядати дані й аудит, але діяти не можна. Для дій встановіть MetaMask.</div>}
      {address && !correctNetwork && (
        <div className="banner banner-bad" role="alert" data-testid="wrong-network">
          Гаманець у мережі {chainId}, а система працює в мережі {config.network} (id {config.chainId}). Транзакції вимкнено.
          <button className="btn btn-secondary" onClick={switchNetwork} data-testid="switch-network">Перемкнути мережу</button>
        </div>
      )}
      {error && <div className="banner banner-warn" role="alert">{error}</div>}

      <nav className="tabs" aria-label="Розділи">
        {tabs.filter((t) => t.visible).map((t) => (
          <button key={t.id} className={`tab ${active === t.id ? "active" : ""}`} onClick={() => setTab(t.id)} data-testid={`tab-${t.id}`}>{t.label}</button>
        ))}
      </nav>

      {active === "overview" && <Overview threshold={threshold} />}
      {active === "owner" && <OwnerView />}
      {active === "contractor" && <ContractorView />}
      {active === "manufacturer" && <ManufacturerView />}
      {active === "audit" && <AuditView threshold={threshold} />}
      {active === "demo" && <DemoView />}

      <TxLog />
    </main>
  );
}
