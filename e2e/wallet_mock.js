// Підроблений гаманець (EIP-1193) для автоматичного e2e-тесту на локальній мережі Hardhat.
// Він не підписує сам: усі запити йдуть на вузол Hardhat, де тестові акаунти розблоковані.
// Параметри задає тест перед завантаженням сторінки: window.__E2E__ = { rpc, account, chainId }.
(() => {
  const cfg = window.__E2E__;
  let chainOverride = cfg.chainId || null;
  let nextId = 1;
  const key = "e2e-connected-" + cfg.account;

  async function rpc(method, params) {
    const response = await fetch(cfg.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: params || [] }) });
    const json = await response.json();
    if (json.error) {
      const error = new Error(json.error.message);
      error.code = json.error.code;
      error.data = json.error.data;
      throw error;
    }
    return json.result;
  }

  window.ethereum = {
    isMetaMask: true,
    async request({ method, params }) {
      if (method === "eth_requestAccounts") {
        localStorage.setItem(key, "1");
        return [cfg.account];
      }
      if (method === "eth_accounts") return localStorage.getItem(key) ? [cfg.account] : [];
      if (method === "eth_chainId" && chainOverride) return chainOverride;
      if (method === "net_version" && chainOverride) return String(parseInt(chainOverride, 16));
      if (method === "wallet_switchEthereumChain") {
        chainOverride = null;
        return null;
      }
      if (method === "eth_sendTransaction") {
        if (cfg.rejectNext) {
          cfg.rejectNext = false;
          const error = new Error("User rejected the request.");
          error.code = 4001;
          throw error;
        }
        params[0].from = cfg.account;
      }
      return rpc(method, params);
    },
    on() {},
    removeListener() {},
  };
})();
