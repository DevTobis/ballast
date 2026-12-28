import type { IssuerAdapter, IssuerRequestOptions } from "../adapter.js";
import { issuerApiRequest, requestSep8ApprovalHttp, requireLiveConfig, type Sep8ApprovalResult } from "./liveShared.js";

/**
 * LIVE adapter for Spiko (PRD §5 Phase 1 asset #1 — an EU/US T-bill MMF, the largest RWA issuer on
 * Stellar at ~$1.55B). Talks to Spiko's actual back-office API (bespoke, no public spec — see the
 * per-method TODOs) and its real SEP-8 "Regulated Assets" approval server (a documented protocol).
 *
 * Only the SEP-8 leg follows a published protocol; the back-office endpoints are unverified, and
 * nothing has run against a real issuer (no Spiko credentials were available). See "Known limits" in
 * [the README](../../README.md#known-limits).
 */
export class SpikoAdapter implements IssuerAdapter {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly sep8ApprovalServerUrl: string;

  constructor(baseUrl: string, apiKey: string, sep8ApprovalServerUrl?: string) {
    const config = requireLiveConfig("Spiko", baseUrl, apiKey);
    this.baseUrl = config.baseUrl;
    this.apiKey = config.apiKey;
    this.sep8ApprovalServerUrl = sep8ApprovalServerUrl || `${this.baseUrl}/sep8`;
  }

  // TODO: confirm against Spiko's real API docs once live credentials are available
  async requestAuthorization(assetCode: string, holderAddress: string): Promise<{ approved: boolean; ref: string }> {
    return issuerApiRequest(
      "SpikoAdapter.requestAuthorization",
      "POST",
      `${this.baseUrl}/v1/authorizations`,
      this.apiKey,
      { assetCode, holderAddress },
    );
  }

  async requestSep8Approval(assetCode: string, txXdr: string): Promise<Sep8ApprovalResult> {
    void assetCode;
    return requestSep8ApprovalHttp("SpikoAdapter.requestSep8Approval", this.sep8ApprovalServerUrl, txXdr);
  }

  // TODO: confirm against Spiko's real API docs once live credentials are available
  async requestLienFreeze(
    assetCode: string,
    holderAddress: string,
    units: bigint,
    options?: IssuerRequestOptions,
  ): Promise<{ lienRef: string }> {
    return issuerApiRequest("SpikoAdapter.requestLienFreeze", "POST", `${this.baseUrl}/v1/liens`, this.apiKey, {
      assetCode,
      holderAddress,
      units: units.toString(),
    }, options?.idempotencyKey);
  }

  // TODO: confirm against Spiko's real API docs once live credentials are available
  async requestLienRelease(assetCode: string, lienRef: string): Promise<void> {
    await issuerApiRequest<void>(
      "SpikoAdapter.requestLienRelease",
      "DELETE",
      `${this.baseUrl}/v1/liens/${encodeURIComponent(lienRef)}?assetCode=${encodeURIComponent(assetCode)}`,
      this.apiKey,
    );
  }

  // TODO: confirm against Spiko's real API docs once live credentials are available
  async requestRedemption(
    assetCode: string,
    units: bigint,
    destination: string,
    options?: IssuerRequestOptions,
  ): Promise<{ redemptionRef: string; expectedSettlementAt: number }> {
    return issuerApiRequest("SpikoAdapter.requestRedemption", "POST", `${this.baseUrl}/v1/redemptions`, this.apiKey, {
      assetCode,
      units: units.toString(),
      destination,
    }, options?.idempotencyKey);
  }
}
