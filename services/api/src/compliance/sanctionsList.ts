/**
 * The US Treasury's OFAC "Specially Designated Nationals" list, parsed into something a party can
 * be screened against: every listed name (the primary name, the aliases in ALT.CSV and the
 * a.k.a./f.k.a. names in the remarks) and every digital-currency address the list publishes.
 *
 * This is a name-and-address screen, not an adjudication. A name match means "stop and have a
 * person look"; it is deliberately strict (same words, any order, legal-form suffixes ignored) so
 * it produces few false alarms, and it will miss spelling variants and transliterations. It is a
 * first control that is real and free, not a replacement for a commercial screening provider.
 */

export interface SanctionsMatch {
  type: "name" | "address";
  /** What on the list matched (the listed name, or the address). */
  listed: string;
  /** OFAC's id for the listing, for the human who reviews the hit. */
  entNum: string;
}

/** Why a listed name is not screened against; see [`skipReason`]. */
export type SkipReason = "no-name" | "too-short" | "generic";

/** A listed name that was left out of the name index, kept so a person can see what is not screened. */
export interface SkippedName {
  /** The name as the list gives it. */
  name: string;
  /** Its normalised key. */
  key: string;
  /** OFAC's id for the listing the name belongs to. */
  entNum: string;
  reason: SkipReason;
}

export interface ScreeningSubject {
  legalName?: string;
  stellarAccounts?: string[];
}

/** Minimal CSV parser: quoted fields, doubled quotes, commas and newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  // One field, then what ended it: a comma, a line break, or the end of the text.
  const token = /("(?:[^"]|"")*"|[^,\r\n]*)(,|\r\n|\n|\r|$)/y;
  let row: string[] = [];
  let pos = 0;
  while (pos <= text.length) {
    token.lastIndex = pos;
    const m = token.exec(text);
    if (!m) break;
    const raw = m[1];
    row.push(raw.startsWith('"') ? raw.slice(1, -1).replace(/""/g, '"') : raw);
    pos = token.lastIndex;
    if (m[2] !== ",") {
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
      if (m[2] === "") break; // end of text
    }
    if (m[0] === "") break; // no progress: avoid spinning
  }
  return rows;
}

/** Words that name the legal form, not the entity: "Acme Ltd" and "ACME LIMITED" are the same name. */
const LEGAL_FORMS = new Set([
  "LTD", "LIMITED", "LLC", "INC", "INCORPORATED", "CORP", "CORPORATION", "CO", "COMPANY", "PLC", "LLP", "LP",
  "SA", "SAS", "SARL", "SRL", "SPA", "AG", "GMBH", "BV", "NV", "OY", "AB", "AS", "FZE", "FZC", "FZCO", "PTE", "PVT",
]);

/** Order-insensitive, punctuation-insensitive key for a name; empty when there is nothing to match on. */
export function nameKey(name: string): string {
  const tokens = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const core = tokens.filter((t) => !LEGAL_FORMS.has(t));
  return (core.length > 0 ? core : tokens).sort().join(" ");
}

/**
 * Words that say what kind of thing something is, or that are only part of a personal name, and
 * so cannot identify a party on their own: a key that is nothing but one of them ("BANK",
 * "TRADING CO", "AL", "ABU") is left out. A phrase made of several of them ("NATIONAL BANK") is
 * still screened, as it always was. Matching is by the whole key, so "ABU" alone would match only
 * a party whose whole legal name is "Abu", but it would say nothing about which listing is meant.
 * On the 2026-12-17 SDN and ALT files the one-word generic keys that occur are "ABU" (10
 * listings), "AL" (4), "TRUST" and "TECHNOLOGY" (1 each).
 */
const GENERIC_WORDS = new Set([
  // name particles and titles
  "ABU", "AL", "EL", "BIN", "IBN", "BEN", "DE", "DA", "DI", "VAN", "VON", "MR", "MRS", "MS", "DR", "HAJI", "SHEIKH",
  // what an organisation is
  "BANK", "TRADING", "TRADE", "GROUP", "HOLDING", "HOLDINGS", "INTERNATIONAL", "GLOBAL", "SERVICES", "ENTERPRISES",
  "INDUSTRIES", "INVESTMENT", "INVESTMENTS", "CAPITAL", "FINANCE", "FINANCIAL", "TRUST", "FUND", "SHIPPING", "MARINE",
  "ENERGY", "COMMERCIAL", "GENERAL", "NATIONAL", "UNITED", "IMPORT", "EXPORT", "OIL", "GAS", "TRANSPORT", "LOGISTICS",
  "TECHNOLOGY", "TECHNOLOGIES", "SYSTEMS", "SOLUTIONS", "CONSTRUCTION", "DEVELOPMENT", "MANAGEMENT", "CONSULTING",
  "ENGINEERING", "ELECTRONICS", "FOUNDATION", "ASSOCIATION", "ORGANIZATION", "ORGANISATION", "SOCIETY", "CHARITY",
  "CHARITABLE", "ESTABLISHMENT", "THE", "AND", "OF",
]);

/** The shortest single-word key that is screened: "ETA", "BNC", "ZTE" and "M23" are listed names. */
export const MIN_SINGLE_WORD_KEY_LENGTH = 3;

/** The shortest key of two or more words that is screened ("EL M", "1 P" and "AQ S" are not names). */
export const MIN_MULTI_WORD_KEY_LENGTH = 5;

/**
 * Why a name with this key cannot be screened for, or `undefined` when it can. Matching needs the
 * same words in any order, so a short key is as exact as a long one; what is left out is a key with
 * nothing to match on: no letters or digits, a one- or two-character word, digits alone, or a
 * single generic word.
 */
export function skipReason(key: string): SkipReason | undefined {
  if (key === "") return "no-name";
  if (key.includes(" ")) return key.length < MIN_MULTI_WORD_KEY_LENGTH ? "too-short" : undefined;
  if (key.length < MIN_SINGLE_WORD_KEY_LENGTH || /^\d+$/.test(key)) return "too-short";
  return GENERIC_WORDS.has(key) ? "generic" : undefined;
}

const NULL_FIELD = "-0-";
const clean = (v: string | undefined) => (v && v.trim() !== NULL_FIELD ? v.trim() : "");

const AKA = /\b(?:a|f|n)\.k\.a\.\s*'([^']+)'/gi;
const DIGITAL_ADDRESS = /Digital Currency Address - ([A-Z0-9]+)\s+([A-Za-z0-9]+)/g;

export class SanctionsList {
  private readonly names = new Map<string, { listed: string; entNum: string }[]>();
  private readonly addresses = new Map<string, { listed: string; entNum: string }>();
  private readonly entriesWithAName = new Set<string>();
  private readonly entriesWithAScreenedName = new Set<string>();
  /** Every listed name left out of the name index, with the reason, so none disappears unseen. */
  readonly skipped: SkippedName[] = [];
  readonly entries: number;

  /** `altCsv` is optional: with it, the list's alias records are screened too. */
  constructor(sdnCsv: string, altCsv?: string) {
    const sdn = parseCsv(sdnCsv);
    for (const row of sdn) {
      const entNum = clean(row[0]);
      const name = clean(row[1]);
      if (!entNum || !name) continue;
      this.addName(name, name, entNum);

      const remarks = clean(row[11]);
      for (const m of remarks.matchAll(AKA)) this.addName(m[1], m[1], entNum);
      for (const m of remarks.matchAll(DIGITAL_ADDRESS)) {
        this.addresses.set(m[2].toUpperCase(), { listed: `${m[1]} ${m[2]}`, entNum });
      }
    }
    this.entries = sdn.length;

    if (altCsv) {
      for (const row of parseCsv(altCsv)) {
        const entNum = clean(row[0]);
        const alias = clean(row[3]);
        if (entNum && alias) this.addName(alias, alias, entNum);
      }
    }
  }

  private addName(name: string, listed: string, entNum: string): void {
    const key = nameKey(name);
    this.entriesWithAName.add(entNum);
    const reason = skipReason(key);
    if (reason) {
      this.skipped.push({ name, key, entNum, reason });
      return;
    }
    this.entriesWithAScreenedName.add(entNum);
    const hits = this.names.get(key) ?? [];
    hits.push({ listed, entNum });
    this.names.set(key, hits);
  }

  /** How many name keys the screen can match on. */
  get screenedKeys(): number {
    return this.names.size;
  }

  /** Listings none of whose names can be screened for, so only their addresses (if any) can match. */
  get entriesWithoutScreenedName(): string[] {
    return [...this.entriesWithAName].filter((entNum) => !this.entriesWithAScreenedName.has(entNum));
  }

  screen(subject: ScreeningSubject): SanctionsMatch[] {
    const matches: SanctionsMatch[] = [];
    if (subject.legalName) {
      const key = nameKey(subject.legalName);
      for (const hit of this.names.get(key) ?? []) matches.push({ type: "name", ...hit });
    }
    for (const account of subject.stellarAccounts ?? []) {
      const hit = this.addresses.get(account.toUpperCase());
      if (hit) matches.push({ type: "address", ...hit });
    }
    return matches;
  }
}
