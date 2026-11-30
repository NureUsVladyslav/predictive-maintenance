import { formatEther } from "ethers";

export const short = (value: string | null | undefined, head = 6, tail = 4) => (value && value.length > head + tail + 1 ? `${value.slice(0, head)}…${value.slice(-tail)}` : (value ?? "—"));
export const eth = (wei: string | bigint) => `${Number(formatEther(wei)).toLocaleString("uk-UA", { maximumFractionDigits: 6 })} ETH`;
export const dateTime = (unix: number) => (unix ? new Date(unix * 1000).toLocaleString("uk-UA") : "—");
export const sameAddress = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return "0x" + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function txUrl(network: string, hash: string): string | null {
  return network === "sepolia" ? `https://sepolia.etherscan.io/tx/${hash}` : null;
}
