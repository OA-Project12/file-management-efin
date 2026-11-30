import type { FileListStatus, FileRecord, FileStatusFilter } from "@/domain/files/file-record";

export interface FileScope {
  auditActor?: import("@/application/auth/authenticated-application").AuthenticatedApplication;
    tenantId: string;
    applicationId: string;
    ownerSubject: string | null;
    departmentIds: string[];
    userId?: string;
    isTenantAdmin?: boolean;
    uploadEditorDepartmentIds?: string[];
    uploadAdminDepartmentIds?: string[];
}

export interface FilePagePosition {
    createdAt: Date;
    fileId: string;
}

export interface TrashPagePosition {
    trashedAt: string;
    fileId: string;
}

export interface TrashedObject {
    originalName: string;
    contentType: string;
    bucketId: string;
    objectKey: string;
}

export interface FileListItem {
    id: string;
    originalName: string;
    displayName: string;
    contentType: string;
    sizeBytes: string;
    folderId: string | null;
    departmentId: string;
    department: string | null;
    tags: string[];
    createdAt: Date;
    trashedAt?: Date;
    status?: FileListStatus;
    trashedAtCursor?: string;
}

export interface FileSearchFilters {
    status?: FileStatusFilter;
    q?: string;
    folderId?: string;
    departmentId?: string;
    tag?: string;
    contentType?: string;
    createdFrom?: string;
    createdBefore?: string;
}

export type FileDeletionRequestResult = "trashed" | "already_deleted" | "not_found" | "not_deletable";

export interface FileRepository {
    findAvailableById(fileId: string, scope: FileScope): Promise<FileRecord | null>;
    listAvailable(scope: FileScope, limit: number, before?: FilePagePosition, filters?: FileSearchFilters): Promise<FileListItem[]>;
    requestDelete(fileId: string, scope: FileScope): Promise<FileDeletionRequestResult>;
    listTrash(scope: FileScope, limit: number, before?: TrashPagePosition, departmentId?: string): Promise<FileListItem[]>;
    findTrashedObject(fileId: string, scope: FileScope): Promise<TrashedObject | null>;
    restore(fileId: string, scope: FileScope, checked: TrashedObject, expected: import("./object-storage").StoredObjectInfo, validationDetails?: Record<string, string | null>): Promise<import("@/infrastructure/database/malware-scan-jobs").ScanJob | "not_found">;
    requestPurge(fileId: string, scope: FileScope): Promise<"queued" | "not_found" | "scan_in_progress">;
}
