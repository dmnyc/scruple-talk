import type { EcashConfigDTO, EcashPaymentDTO } from './ecash.js';
import type { ForumCategory } from './nostr.js';
import type { ChainHealthStatus, PaymentBackendMode, WhitelistGrantReason } from './payment.js';
import type { ScrupleNetwork } from './scruple-address.js';

export interface ApiError {
  error: string;
  message: string;
}

export interface AppConfigResponse {
  relayUrl: string;
  requiredGrains: number;
  grainsPerXsl: number;
  currencyName: string;
  ticker: string;
  symbol: string;
  unitName: string;
  network: ScrupleNetwork;
  paymentBackend: PaymentBackendMode;
  devSimulateEnabled: boolean;
  categories: ForumCategory[];
  profileRelays: string[];
  /**
   * Base URL of the Blossom media server (BUD-01/BUD-02), e.g.
   * `https://talk.scruple.money/media` or the relative path `/media`.
   * Empty string when the Blossom server is disabled.
   */
  blossomUrl: string;
  /** Maximum accepted Blossom upload size in bytes (0 when disabled). */
  blossomUploadMaxBytes: number;
  /** SIP-0002 Scruple eCash admission configuration (testnet & mainnet). */
  ecash?: EcashConfigDTO;
}

export type InvoiceStatus = 'pending' | 'mempool' | 'confirmed';

export interface InvoiceDTO {
  id: string;
  pubkey: string;
  npub: string;
  /** Canonical BIP-350 Bech32m deposit address (xsl1p... / txsl1p... / dxsl1p...) */
  depositAddress: string;
  legacyAddress: string;
  addrHash: string;
  network: ScrupleNetwork;
  requiredGrains: number;
  receivedGrains: number;
  confirmedGrains: number;
  remainingGrains: number;
  confirmations: number;
  doubleSpendDetected: boolean;
  status: InvoiceStatus;
  txid: string | null;
  createdAt: number;
  paidAt: number | null;
  confirmedAt: number | null;
}

export interface InvoiceStatusResponse {
  pubkey: string;
  npub: string;
  whitelisted: boolean;
  whitelistedAt: number | null;
  grantReason: WhitelistGrantReason | null;
  invoice: InvoiceDTO | null;
  /** Present when admission was paid via SIP-0002 Scruple eCash. */
  ecashPayment?: EcashPaymentDTO | null;
}

export interface CreateInvoiceRequest {
  pubkey: string;
}

export interface PayWithEcashRequest {
  pubkey: string;
  token: string;
}

export interface SimulatePaymentRequest {
  address: string;
  grains: number;
  confirmations?: number;
  txid?: string;
  doubleSpendDetected?: boolean;
}

export interface HealthResponse {
  ok: boolean;
  chain: ChainHealthStatus;
  whitelistedCount: number;
  pendingInvoices: number;
}

export interface LinkPreviewResponse {
  url: string;
  finalUrl: string;
  hostname: string;
  title: string | null;
  description: string | null;
  siteName: string | null;
  image: string | null;
  favicon: string | null;
  fetchedAt: number;
}
