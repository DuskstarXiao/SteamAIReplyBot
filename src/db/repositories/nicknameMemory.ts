import { AppDatabase } from '../database';

export type InferredNicknameStatus = 'none' | 'suggested' | 'accepted' | 'rejected';

export interface NicknameEvidenceSample {
  author: string;
  content: string;
  matched?: string;
}

export interface NicknameInferenceEvidence {
  method: 'ai' | 'local_wall' | 'hybrid';
  reason: string;
  samples: NicknameEvidenceSample[];
  scannedComments: number;
  distinctCommenters: number;
}

export interface NicknameMemoryRecord {
  steam_id: string;
  original_name: string;
  preferred_name: string;
  source: string;
  confidence: number;
  updated_at: string;
  inferred_name?: string | null;
  inferred_confidence?: number | null;
  inferred_evidence?: string | null;
  inferred_status?: InferredNicknameStatus | null;
  inferred_at?: string | null;
}

export function isManualNicknameSource(source?: string | null): boolean {
  return source === 'manual' || source === 'user' || source === 'user_override';
}

export function isWallInferredSource(source?: string | null): boolean {
  return source === 'wall_inferred' || source === 'wall_inferred_confirmed';
}

export class NicknameMemoryRepository {
  constructor(private db: AppDatabase) {}

  public findBySteamId(steamId: string): NicknameMemoryRecord | undefined {
    try {
      return this.db
        .prepare('SELECT * FROM nickname_memory WHERE steam_id = ?')
        .get(steamId) as NicknameMemoryRecord | undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Saves a resolved nickname (e.g. from local_rule) WITHOUT clobbering wall-inference metadata
   * and WITHOUT overwriting a manual user override or accepted wall-inferred nickname.
   */
  public save(data: {
    steamId: string;
    originalName: string;
    preferredName: string;
    source?: string;
    confidence?: number;
  }): void {
    const now = new Date().toISOString();
    const nextSource = data.source || 'local_rule';
    try {
      const existing = this.findBySteamId(data.steamId);
      if (existing && nextSource === 'local_rule') {
        if (isManualNicknameSource(existing.source)) {
          return;
        }
        if (isWallInferredSource(existing.source) && existing.inferred_status === 'accepted' && existing.preferred_name) {
          return;
        }
      }

      this.db
        .prepare(
          `INSERT INTO nickname_memory (
            steam_id, original_name, preferred_name, source, confidence, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(steam_id) DO UPDATE SET
            original_name = excluded.original_name,
            preferred_name = excluded.preferred_name,
            source = excluded.source,
            confidence = excluded.confidence,
            updated_at = excluded.updated_at`
        )
        .run(
          data.steamId,
          data.originalName || '',
          data.preferredName || '',
          nextSource,
          data.confidence ?? 1.0,
          now
        );
    } catch (e: any) {
      console.warn('[NicknameMemoryRepo] Failed to save nickname memory:', e.message);
    }
  }

  /**
   * Sets a manual user override (highest priority, never overwritten by automatic rules or wall inference).
   */
  public setManualNickname(steamId: string, preferredName: string, originalName?: string): void {
    const now = new Date().toISOString();
    const cleanName = preferredName.trim();
    const existing = this.findBySteamId(steamId);
    const effectiveOrig = originalName || existing?.original_name || '';

    this.db
      .prepare(
        `INSERT INTO nickname_memory (
          steam_id, original_name, preferred_name, source, confidence, updated_at
        ) VALUES (?, ?, ?, 'manual', 1.0, ?)
        ON CONFLICT(steam_id) DO UPDATE SET
          original_name = CASE WHEN excluded.original_name != '' THEN excluded.original_name ELSE nickname_memory.original_name END,
          preferred_name = excluded.preferred_name,
          source = 'manual',
          confidence = 1.0,
          updated_at = excluded.updated_at`
      )
      .run(steamId, effectiveOrig, cleanName, now);
  }

  public setPreferredName(steamId: string, preferredName: string): void {
    this.setManualNickname(steamId, preferredName);
  }

  /**
   * Saves a profile-wall nickname inference result.
   * Respects manual overrides (still saves inferred_name/evidence for inspection, never overwrites preferred_name).
   */
  public saveWallInference(data: {
    steamId: string;
    originalName: string;
    inferredName: string | null;
    confidence: number;
    evidence: NicknameInferenceEvidence | null;
    status: InferredNicknameStatus;
    applyToPreferred: boolean;
  }): void {
    const now = new Date().toISOString();
    const existing = this.findBySteamId(data.steamId);
    const hasManual = isManualNicknameSource(existing?.source);
    const shouldApply = Boolean(data.applyToPreferred && !hasManual && data.inferredName && data.status === 'accepted');

    const nextPreferred = shouldApply ? data.inferredName! : existing?.preferred_name || '';
    const nextSource = shouldApply ? 'wall_inferred' : existing?.source || 'wall_scan';
    const nextConfidence = shouldApply ? data.confidence : existing?.confidence ?? 0;
    const evidenceStr = data.evidence ? JSON.stringify(data.evidence) : null;

    this.db
      .prepare(
        `INSERT INTO nickname_memory (
          steam_id, original_name, preferred_name, source, confidence, updated_at,
          inferred_name, inferred_confidence, inferred_evidence, inferred_status, inferred_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(steam_id) DO UPDATE SET
          original_name = CASE WHEN excluded.original_name != '' THEN excluded.original_name ELSE nickname_memory.original_name END,
          preferred_name = CASE WHEN ? = 1 THEN excluded.preferred_name ELSE nickname_memory.preferred_name END,
          source = CASE WHEN ? = 1 THEN excluded.source ELSE nickname_memory.source END,
          confidence = CASE WHEN ? = 1 THEN excluded.confidence ELSE nickname_memory.confidence END,
          updated_at = excluded.updated_at,
          inferred_name = excluded.inferred_name,
          inferred_confidence = excluded.inferred_confidence,
          inferred_evidence = excluded.inferred_evidence,
          inferred_status = excluded.inferred_status,
          inferred_at = excluded.inferred_at`
      )
      .run(
        data.steamId,
        data.originalName || existing?.original_name || '',
        nextPreferred,
        nextSource,
        nextConfidence,
        now,
        data.inferredName,
        data.confidence,
        evidenceStr,
        data.status,
        now,
        shouldApply ? 1 : 0,
        shouldApply ? 1 : 0,
        shouldApply ? 1 : 0
      );
  }

  /**
   * User accepts the wall-inferred nickname (optionally editing it before accepting).
   */
  public acceptWallInference(steamId: string, customName?: string): boolean {
    const existing = this.findBySteamId(steamId);
    const finalName = (customName || existing?.inferred_name || '').trim();
    if (!finalName) return false;
    const now = new Date().toISOString();
    const nextSource = customName && customName.trim() !== (existing?.inferred_name || '').trim()
      ? 'manual'
      : 'wall_inferred_confirmed';

    this.db
      .prepare(
        `INSERT INTO nickname_memory (
          steam_id, original_name, preferred_name, source, confidence, updated_at,
          inferred_name, inferred_confidence, inferred_status, inferred_at
        ) VALUES (?, ?, ?, ?, 1.0, ?, ?, 1.0, 'accepted', ?)
        ON CONFLICT(steam_id) DO UPDATE SET
          preferred_name = excluded.preferred_name,
          source = excluded.source,
          confidence = 1.0,
          inferred_name = COALESCE(nickname_memory.inferred_name, excluded.inferred_name),
          inferred_status = 'accepted',
          updated_at = excluded.updated_at`
      )
      .run(steamId, existing?.original_name || '', finalName, nextSource, now, finalName, now);
    return true;
  }

  /**
   * User rejects the wall-inferred nickname; clears preferred_name only if it came from wall inference.
   */
  public rejectWallInference(steamId: string): boolean {
    const existing = this.findBySteamId(steamId);
    if (!existing) return false;
    const now = new Date().toISOString();
    const clearPreferred = isWallInferredSource(existing.source);

    this.db
      .prepare(
        `UPDATE nickname_memory
         SET inferred_status = 'rejected',
             preferred_name = CASE WHEN ? = 1 THEN '' ELSE preferred_name END,
             source = CASE WHEN ? = 1 THEN 'wall_rejected' ELSE source END,
             updated_at = ?
         WHERE steam_id = ?`
      )
      .run(clearPreferred ? 1 : 0, clearPreferred ? 1 : 0, now, steamId);
    return true;
  }

  /**
   * Clears manual / wall-inferred active nickname override so NicknameResolver reverts to default Steam name handling.
   */
  public clearPreferredNickname(steamId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE nickname_memory
         SET preferred_name = '',
             source = 'cleared',
             confidence = 0,
             inferred_status = CASE WHEN inferred_status = 'accepted' THEN 'suggested' ELSE inferred_status END,
             updated_at = ?
         WHERE steam_id = ?`
      )
      .run(now, steamId);
  }
}
