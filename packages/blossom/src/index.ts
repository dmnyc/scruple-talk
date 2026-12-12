import type { DatabaseSync } from 'node:sqlite';
import type { HttpHandler, WhitelistStore } from '@scruple-talk/shared';
import { BlossomStore } from './store.js';
import {
  createBlossomServer,
  type BlossomServer,
  type BlossomServerOptions,
} from './server.js';

export {
  parseBlossomAuthorization,
  validateBlossomAuthorization,
  type BlossomAuthFailure,
  type BlossomAuthResult,
  type BlossomAuthSuccess,
  type BlossomVerb,
  type ValidateBlossomAuthOptions,
} from './auth.js';

export {
  BlossomStore,
  toBlobDescriptor,
  type BlossomBlobDescriptor,
  type BlossomBlobRecord,
  type ListBlobsOptions,
} from './store.js';

export { createBlossomServer, type BlossomServer, type BlossomServerOptions };

export interface BlossomModuleConfig {
  db: DatabaseSync;
  whitelistStore: WhitelistStore;
  storageDir: string;
  mountPath?: string;
  publicBaseUrl?: string | null;
  requireWhitelist?: boolean;
  maxUploadBytes?: number;
  allowedMimeTypes?: readonly string[];
  adminPubkeys?: readonly string[];
  nowSec?: () => number;
}

export interface BlossomModule {
  server: BlossomServer;
  store: BlossomStore;
  handler: HttpHandler;
  mountPath: string;
  maxUploadBytes: number;
  allowedMimeTypes: readonly string[];
  close: () => void;
}

/**
 * Create the Scruple Talk Blossom media server (BUD-01/BUD-02/BUD-11/BUD-12).
 * Uploads are authorized by signed NIP-24242 tokens and, by default, restricted
 * to the same paid whitelist that gates the relay.
 */
export function createBlossomModule(config: BlossomModuleConfig): BlossomModule {
  const store = new BlossomStore(config.db, config.storageDir);
  const server = createBlossomServer({
    store,
    whitelistStore: config.whitelistStore,
    mountPath: config.mountPath,
    publicBaseUrl: config.publicBaseUrl,
    requireWhitelist: config.requireWhitelist,
    maxUploadBytes: config.maxUploadBytes,
    allowedMimeTypes: config.allowedMimeTypes,
    adminPubkeys: config.adminPubkeys,
    nowSec: config.nowSec,
  });

  return {
    server,
    store,
    handler: server.handler,
    mountPath: server.mountPath,
    maxUploadBytes: server.maxUploadBytes,
    allowedMimeTypes: server.allowedMimeTypes,
    close() {
      // The shared SQLite database is owned by the unified server; nothing to close.
    },
  };
}
