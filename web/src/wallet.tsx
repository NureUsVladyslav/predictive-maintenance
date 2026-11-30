import { BrowserProvider, toBeHex, type JsonRpcSigner } from "ethers";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Config } from "./api";
import { contractsFor, explainError } from "./chain";

interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, handler: (...args: unknown[]) => void): void;
  removeListener?(event: string, handler: (...args: unknown[]) => void): void;
}
declare global {
  interface Window {
    ethereum?: Eip1193;
  }
}

export interface Roles {
  contractor: boolean;
  manufacturer: boolean;
  admin: boolean;
  oracle: boolean;
}

interface WalletValue {
  config: Config;
  hasWallet: boolean;
  address: string | null;
  chainId: number | null;
  correctNetwork: boolean;
  signer: JsonRpcSigner | null;
  roles: Roles;
  error: string | null;
  connect(): Promise<void>;
  switchNetwork(): Promise<void>;
}

const Ctx = createContext<WalletValue | null>(null);
export const useWallet = () => {
  const value = useContext(Ctx);
  if (!value) throw new Error("useWallet поза WalletProvider");
  return value;
};

const NO_ROLES: Roles = { contractor: false, manufacturer: false, admin: false, oracle: false };

export function WalletProvider({ config, children }: { config: Config; children: ReactNode }) {
  const [address, setAddress] = useState<string | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [signer, setSigner] = useState<JsonRpcSigner | null>(null);
  const [roles, setRoles] = useState<Roles>(NO_ROLES);
  const [error, setError] = useState<string | null>(null);
  const eth = typeof window !== "undefined" ? window.ethereum : undefined;
  const correctNetwork = chainId === config.chainId;

  const refresh = useCallback(async () => {
    if (!eth) return;
    try {
      const provider = new BrowserProvider(eth);
      const accounts = (await provider.send("eth_accounts", [])) as string[];
      const network = await provider.getNetwork();
      setChainId(Number(network.chainId));
      if (accounts.length === 0) {
        setAddress(null);
        setSigner(null);
        return;
      }
      const s = await provider.getSigner(accounts[0]);
      setSigner(s);
      setAddress(s.address);
    } catch (e) {
      setError(explainError(e));
    }
  }, [eth]);

  useEffect(() => {
    void refresh();
    if (!eth?.on) return;
    const handler = () => void refresh();
    eth.on("accountsChanged", handler);
    eth.on("chainChanged", handler);
    return () => {
      eth.removeListener?.("accountsChanged", handler);
      eth.removeListener?.("chainChanged", handler);
    };
  }, [eth, refresh]);

  // Ролі читаються з ланцюга, а не вгадуються: hasRole у контрактах
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!signer || !address || !correctNetwork) return setRoles(NO_ROLES);
      try {
        const c = contractsFor(config, signer);
        const [contractor, manufacturer, admin, oracle] = (await Promise.all([
          c.orders.hasRole(await c.orders.CONTRACTOR_ROLE(), address),
          c.passport.hasRole(await c.passport.MANUFACTURER_ROLE(), address),
          c.orders.hasRole(await c.orders.DEFAULT_ADMIN_ROLE(), address),
          c.orders.hasRole(await c.orders.ORACLE_ROLE(), address),
        ])) as boolean[];
        if (!cancelled) setRoles({ contractor, manufacturer, admin, oracle });
      } catch (e) {
        if (!cancelled) setError(explainError(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [signer, address, correctNetwork, config]);

  const connect = useCallback(async () => {
    setError(null);
    if (!eth) return setError("Гаманець не знайдено. Встановіть MetaMask і оновіть сторінку.");
    try {
      await new BrowserProvider(eth).send("eth_requestAccounts", []);
      await refresh();
    } catch (e) {
      setError(explainError(e));
    }
  }, [eth, refresh]);

  const switchNetwork = useCallback(async () => {
    if (!eth) return;
    setError(null);
    const hex = toBeHex(config.chainId);
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
    } catch (e) {
      // 4902: гаманець не знає цієї мережі — пропонуємо додати (корисно для локального вузла)
      if ((e as { code?: number }).code === 4902 && config.rpcUrl) {
        try {
          await eth.request({
            method: "wallet_addEthereumChain",
            params: [{ chainId: hex, chainName: `Predictive Maintenance (${config.network})`, rpcUrls: [config.rpcUrl], nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 } }],
          });
        } catch (addError) {
          setError(explainError(addError));
        }
      } else {
        setError(explainError(e));
      }
    }
    await refresh();
  }, [eth, config, refresh]);

  const value = useMemo<WalletValue>(
    () => ({ config, hasWallet: !!eth, address, chainId, correctNetwork, signer, roles, error, connect, switchNetwork }),
    [config, eth, address, chainId, correctNetwork, signer, roles, error, connect, switchNetwork],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
