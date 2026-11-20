export type SourceTable =
  | "characters"
  | "lorebooks"
  | "character_lorebooks"
  | "export_skipped"
  | "export_meta"
  | "artwork";

export type IssueSeverity = "WARNING" | "ERROR";

export interface ValidationIssue {
  table: SourceTable;
  sourceId: string | null;
  code: string;
  field: string | null;
  severity: IssueSeverity;
}

export interface NormalizedTagRecord {
  origin: "SOURCE" | "CUSTOM";
  externalId: string | null;
  name: string;
  slug: string;
}

export interface NormalizedGreetingRecord {
  externalId: string;
  position: number;
  content: string;
}

export interface NormalizedArtworkRecord {
  sourceAvatar: string | null;
  sourceRawAvatar: string | null;
  relativePath: string | null;
  state: "NOT_CHECKED" | "VALID" | "MISSING" | "INVALID_PATH" | "INVALID_IMAGE";
  sourceSha256: string | null;
  detectedMediaType: "image/png" | "image/webp" | "image/jpeg" | null;
  canonicalExtension: "png" | "webp" | "jpg" | null;
  byteLength: number | null;
  width: number | null;
  height: number | null;
  errorCode: string | null;
  warningCode: string | null;
}

export interface NormalizedCharacterOutput {
  contractVersion: 1;
  source: {
    platform: "JANITOR_AI";
    externalId: string;
    sourceUrl: string;
    payloadSha256: string;
    sourceCreatedAt: string | null;
    sourceUpdatedAt: string | null;
    sourceFirstPublishedAt: string | null;
    exportVersion: number;
    exportedAt: string | null;
    flags: {
      isPublic: boolean | null;
      isDeleted: boolean | null;
      isForceRemoved: boolean | null;
      isNsfw: boolean | null;
      showDefinition: boolean | null;
    };
  };
  creator: {
    externalId: string | null;
    name: string | null;
    verified: boolean | null;
    plusBadge: boolean | null;
    displayPreferences: Record<string, unknown> | null;
  };
  creativeContent: null | {
    name: string;
    chatName: string | null;
    description: string | null;
    personality: string;
    scenario: string | null;
    exampleDialogs: string | null;
    greetings: NormalizedGreetingRecord[];
    tags: NormalizedTagRecord[];
    sourceTokenCounts: Record<string, unknown> | null;
    lorebookExternalIds: string[];
  };
  artwork: NormalizedArtworkRecord;
  disposition: {
    unpublished: true;
    creativeTextEmitted: boolean;
    rights: "STAGED" | "RIGHTS_HOLD";
    reasons: string[];
    moderationReviewRequired: boolean;
  };
}

export interface NormalizedLorebookOutput {
  contractVersion: 1;
  source: {
    platform: "JANITOR_AI";
    externalId: string;
    exportVersion: number;
    exportedAt: string | null;
    sourceCreatedAt: string | null;
    sourceUpdatedAt: string | null;
    flags: {
      isPublic: boolean | null;
      isCodePublic: boolean | null;
      isCommentAllowed: boolean | null;
    };
  };
  creator: {
    externalId: string | null;
    name: string | null;
    verified: boolean | null;
    plusBadge: boolean | null;
    displayPreferences: Record<string, unknown> | null;
  };
  metadata: {
    type: string | null;
    title: string | null;
    description: string | null;
    theme: string | null;
    imageUrl: string | null;
    messageCount: number | null;
    originalScript: Record<string, unknown> | null;
  };
  script: string | null;
  scriptKind: "JSON" | "TEXT" | null;
  settings: unknown | null;
  disposition: {
    unpublished: true;
    creativeTextEmitted: boolean;
    rights: "STAGED" | "RIGHTS_HOLD";
    reasons: string[];
  };
}

export interface CharacterLorebookLinkOutput {
  contractVersion: 1;
  character: { platform: "JANITOR_AI"; externalId: string };
  lorebook: { platform: "JANITOR_AI"; externalId: string };
}

export interface ContractRunOptions {
  databasePath: string;
  outputDirectory: string;
  avatarsDirectory?: string;
  batchSize?: number;
}

export interface ContractRunResult {
  outputDirectory: string;
  validationReport: ValidationReport;
  reconciliationReport: ReconciliationReport;
}

export interface ValidationReport {
  contractVersion: 1;
  sourceFormatVersion: number;
  batchSize: number;
  maximumBatchRowsObserved: number;
  issueCounts: Record<string, number>;
  severityCounts: Record<IssueSeverity, number>;
  sampledIssues: ValidationIssue[];
}

export interface ReconciliationReport {
  contractVersion: 1;
  sourceFormatVersion: number;
  sourceCounts: Record<"characters" | "lorebooks" | "characterLorebooks" | "exportSkipped", number>;
  outputCounts: Record<"characters" | "lorebooks" | "characterLorebookLinks", number>;
  invalidCounts: Record<"characters" | "lorebooks" | "characterLorebookLinks", number>;
  rightsDispositions: Record<string, number>;
  artworkStates: Record<string, number>;
  exportSkipped: {
    byKind: Record<string, number>;
    byReason: Record<string, number>;
  };
  relationshipCounts: {
    resolved: number;
    missingCharacter: number;
    missingLorebook: number;
  };
  sourceMeta: Record<string, string>;
}

export type SqlitePrimitive = string | number | bigint | Uint8Array | null;
export type SqliteRow = Record<string, SqlitePrimitive>;
