import recorded from "../../../proofs/attack-replay.json";

export type Lane = "market" | "open" | "guarded" | "ballast" | "guard";
export type Outcome = "paid" | "refused" | "traded" | "noted";
export type GuardStatus = "Ok" | "Degraded" | "Halted";

/** What the chain said right after a step, in 7-decimal units. */
export interface Readings {
  marketPrice: string;
  guardPrice: string;
  guardStatus: GuardStatus;
  openUsdc: string;
  guardedUsdc: string;
  ballastUsdc: string;
}

export interface Step {
  id: string;
  lane: Lane;
  outcome: Outcome;
  text: string;
  hash: string;
  ledger: number;
  at: number;
  after: Readings;
}

export interface ReplayRecord {
  startedAt: string;
  transactions: number;
  contracts: Record<"priceGuard" | "creditLine" | "pledgeVault" | "thinMarket" | "openPool" | "guardedPool", string>;
  amounts: Record<"pool" | "pledgedShares" | "honestPrice" | "pump", string>;
  steps: Step[];
  final: Record<"attackerUsdc" | "attackerDebtToBallast" | "attackerDebtToOpenPool" | "attackerDebtToGuardedPool", string>;
}

/** Written by scripts/attack-replay.mjs. Every figure on the page comes from here. */
export const record = recorded as unknown as ReplayRecord;

const SCALE = 10_000_000;

export const toNumber = (units: string): number => Number(units) / SCALE;

export function whole(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

export function price(units: string): string {
  return `$${toNumber(units).toFixed(2)}`;
}

export const txUrl = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const contractUrl = (id: string) => `https://stellar.expert/explorer/testnet/contract/${id}`;
export const short = (id: string) => `${id.slice(0, 4)}...${id.slice(-4)}`;
