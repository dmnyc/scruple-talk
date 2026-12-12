import { existsSync, mkdirSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

export interface BlossomBlobRecord {
  sha256: string;
  pubkey: string;
  mimeType: string;
  size: number;
  extension: string;
  createdAt: number;
  uploadedAt: number;
}

export interface BlossomBlobDescriptor {
  url: string;
  sha256: string;
  size: number;
  type: string;
  uploaded: number;
}

interface BlossomBlobRow {
  sha256: string;
  pubkey: string;
  mime_type: string;
  size: number;
  extension: string;
  created_at: number;
  uploaded_at: number;
}

export interface ListBlobsOptions {
  cursor?: string | null;
  limit?: number;
  since?: number | null;
  until?: number | null;
}

const MAX_LIST_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 50;

function rowToRecord(row: BlossomBlobRow): BlossomBlobRecord {
  return {
    sha256: row.sha256,
    pubkey: row.pubkey,
    mimeType: row.mime_type,
    size: Number(row.size),
    extension: row.extension,
    createdAt: Number(row.created_at),
    uploadedAt: Number(row.uploaded_at),
  };
}

/**
 * Filesystem + SQLite backed Blossom blob store. Blob bytes are addressed by
 * their lowercase hex SHA-256 and stored under a two-character shard directory
 * so a single directory never accumulates every upload.
 */
export class BlossomStore {
  readonly storageDir: string;
  readonly tempDir: string;

  private readonly db: DatabaseSync;
  private readonly stmtGet: StatementSync;
  private readonly stmtUpsert: StatementSync;
  private readonly stmtDelete: StatementSync;
  private readonly stmtList: StatementSync;
  private readonly stmtListAfterCursor: StatementSync;

  constructor(db: DatabaseSync, storageDir: string) {
    const resolvedStorageDir = storageDir.trim() || './data/blossom';
    this.db = db;
    this.storageDir = resolvedStorageDir;
    this.tempDir = join(resolvedStorageDir, '.tmp');
    mkdirSync(this.storageDir, { recursive: true });
    mkdirSync(this.tempDir, { recursive: true });

    this.stmtGet = db.prepare(
      `SELECT sha256, pubkey, mime_type, size, extension, created_at, uploaded_at
       FROM blossom_blobs WHERE sha256 = ? LIMIT 1`,
    );
    this.stmtUpsert = db.prepare(
      `INSERT INTO blossom_blobs
         (sha256, pubkey, mime_type, size, extension, created_at, uploaded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sha256) DO UPDATE SET
         mime_type = excluded.mime_type,
         size = excluded.size,
         extension = excluded.extension,
         uploaded_at = excluded.uploaded_at`,
    );
    this.stmtDelete = db.prepare('DELETE FROM blossom_blobs WHERE sha256 = ?');
    this.stmtList = db.prepare(
      `SELECT sha256, pubkey, mime_type, size, extension, created_at, uploaded_at
       FROM blossom_blobs
       WHERE pubkey = ?
         AND (? IS NULL OR uploaded_at >= ?)
         AND (? IS NULL OR uploaded_at <= ?)
       ORDER BY uploaded_at DESC, sha256 ASC
       LIMIT ?`,
    );
    this.stmtListAfterCursor = db.prepare(
      `SELECT sha256, pubkey, mime_type, size, extension, created_at, uploaded_at
       FROM blossom_blobs
       WHERE pubkey = ?
         AND (uploaded_at < ? OR (uploaded_at = ? AND sha256 > ?))
         AND (? IS NULL OR uploaded_at >= ?)
         AND (? IS NULL OR uploaded_at <= ?)
       ORDER BY uploaded_at DESC, sha256 ASC
       LIMIT ?`,
    );
  }

  /** Deterministic on-disk path for a blob (never derived from user input beyond the hash). */
  blobPath(sha256: string): string {
    return join(this.storageDir, sha256.slice(0, 2), sha256);
  }

  get(sha256: string): BlossomBlobRecord | null {
    const row = this.stmtGet.get(sha256) as BlossomBlobRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  hasFile(sha256: string): boolean {
    return existsSync(this.blobPath(sha256));
  }

  /**
   * Move a fully written temporary upload into the blob store and persist its
   * metadata. Returns `created: false` when the exact blob already existed.
   */
  storeTempFile(
    tempPath: string,
    record: BlossomBlobRecord,
  ): { created: boolean; record: BlossomBlobRecord } {
    const existing = this.get(record.sha256);
    if (existing && this.hasFile(record.sha256)) {
      this.removeTemp(tempPath);
      return { created: false, record: existing };
    }

    const finalPath = this.blobPath(record.sha256);
    mkdirSync(dirname(finalPath), { recursive: true });
    renameSync(tempPath, finalPath);

    this.stmtUpsert.run(
      record.sha256,
      record.pubkey,
      record.mimeType,
      record.size,
      record.extension,
      record.createdAt,
      record.uploadedAt,
    );

    return { created: true, record: this.get(record.sha256) ?? record };
  }

  delete(sha256: string): boolean {
    const existing = this.get(sha256);
    if (!existing) return false;
    this.stmtDelete.run(sha256);
    try {
      unlinkSync(this.blobPath(sha256));
    } catch {
      // The file may already be missing; the DB row is the source of truth.
    }
    return true;
  }

  listByPubkey(pubkey: string, options: ListBlobsOptions = {}): BlossomBlobRecord[] {
    const limit = Math.min(
      MAX_LIST_LIMIT,
      Math.max(1, Math.trunc(options.limit ?? DEFAULT_LIST_LIMIT)),
    );
    const since = options.since ?? null;
    const until = options.until ?? null;

    if (options.cursor) {
      const cursor = this.get(options.cursor);
      if (!cursor || cursor.pubkey !== pubkey) return [];
      const rows = this.stmtListAfterCursor.all(
        pubkey,
        cursor.uploadedAt,
        cursor.uploadedAt,
        cursor.sha256,
        since,
        since,
        until,
        until,
        limit,
      ) as unknown as BlossomBlobRow[];
      return rows.map(rowToRecord);
    }

    const rows = this.stmtList.all(
      pubkey,
      since,
      since,
      until,
      until,
      limit,
    ) as unknown as BlossomBlobRow[];
    return rows.map(rowToRecord);
  }

  removeTemp(tempPath: string): void {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
  }
}

/** Build the BUD-02 blob descriptor served to clients. */
export function toBlobDescriptor(
  record: BlossomBlobRecord,
  publicBaseUrl: string,
): BlossomBlobDescriptor {
  const base = publicBaseUrl.replace(/\/+$/, '');
  return {
    url: `${base}/${record.sha256}.${record.extension}`,
    sha256: record.sha256,
    size: record.size,
    type: record.mimeType,
    uploaded: record.uploadedAt,
  };
}
