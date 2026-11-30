export interface PendingUploadDestination {
    auditActor: import("@/application/auth/authenticated-application").AuthenticatedApplication;
    tenantId: string;
    applicationId: string;
    departmentId: string;
    folderId?: string | null;
    ownerSubject: string;
}

export interface PendingUploadFile {
    fileId: string;
    bucketId: string;
    objectKey: string;
    originalName: string;
    contentType: string;
    sizeBytes: number;
    checksumSha256: string | null;
    tokenFingerprint: Buffer;
    expiresInSeconds: number;
}

export type CreatePendingUploadInput = PendingUploadDestination & PendingUploadFile;

export interface PendingUpload {
    fileId: string;
    expiresAt: Date;
}

export interface UploadRecord {
    fileId: string;
    originalName: string;
    bucketId: string;
    objectKey: string;
    sizeBytes: number;
    contentType: string;
    departmentId: string;
    status: string;
    expiresAt: Date;
    completedAt: Date | null;
    scanJob: import("@/infrastructure/database/malware-scan-jobs").ScanJob | null;
}

export type PendingUploadResult = { upload: PendingUpload } | { error: unknown };

export interface PendingUploadRepository {
    createPendingUpload(input: CreatePendingUploadInput): Promise<PendingUpload>;
    createPendingUploads(destination: PendingUploadDestination, files: PendingUploadFile[]): Promise<Map<string, PendingUploadResult>>;
}

export interface UploadIntentRepository extends PendingUploadRepository {
    findUploadForCompletion(
        fileId: string,
        actor: import("@/application/auth/authenticated-application").AuthenticatedApplication,
    ): Promise<UploadRecord | null>;
    completeUpload(
        auditActor: import("@/application/auth/authenticated-application").AuthenticatedApplication,
        fileId: string,
        tenantId: string,
        applicationId: string,
        departmentIds: string[],
        actualSizeBytes: number,
        actualContentType: string,
        validationDetails: Record<string, string | null>,
        expected: import("./object-storage").StoredObjectInfo,
    ): Promise<false | import("@/infrastructure/database/malware-scan-jobs").ScanJob | import("@/domain/storage/department-quota").UploadQuotaRejection>;
    quarantineUpload(
        auditActor: import("@/application/auth/authenticated-application").AuthenticatedApplication,
        fileId: string,
        tenantId: string,
        applicationId: string,
        actualSizeBytes?: number,
        actualContentType?: string,
        reason?: string,
        validationDetails?: Record<string, string | null>,
    ): Promise<void>;
}
