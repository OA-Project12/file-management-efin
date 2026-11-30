export type FileStatus =
  | "pending_upload"
  | "pending_scan"
  | "available"
  | "quarantined"
  | "deleting"
  | "deleted"
  | "failed";

export type UploadAttemptStatus = "pending_upload" | "failed";
export type FileListStatus = "available" | UploadAttemptStatus;
export const fileStatusFilters = ["all", "available", "pending_upload", "failed"] as const;
export type FileStatusFilter = (typeof fileStatusFilters)[number];

export function isFileStatusFilter(value: unknown): value is FileStatusFilter {
  return fileStatusFilters.some((filter) => filter === value);
}

export interface FileRecord {
  id: string;
  tenantId: string;
  applicationId: string;
  ownerSubject: string;
  bucketId: string;
  objectKey: string;
  originalName: string;
  contentType: string;
  sizeBytes: string;
  status: FileStatus;
  createdAt: Date;
}
