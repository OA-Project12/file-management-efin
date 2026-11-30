import { MalwareScanError, requireMalwareScan, scanResponse } from "@/infrastructure/database/malware-scan-jobs";
import { validateStoredFile, validationObjectInfo } from "@/application/files/validate-stored-file";
import { FileValidationError, validationAudit } from "@/domain/files/file-validation";
import { logger } from "@/infrastructure/security/logger.mjs";
import { auditRoute } from "@/infrastructure/audit/audit-route";
import { storageQuotaErrorResponse } from "@/infrastructure/http/storage-quota-errors";
import { measureServerTiming, withServerTiming } from "@/infrastructure/http/server-timing";
import { StorageQuotaError } from "@/domain/storage/department-quota";
import { authenticateApplicationKey } from "@/infrastructure/auth/application-key-authenticator";
import { SupabaseObjectStorage } from "@/infrastructure/storage/supabase-object-storage";
import { PostgresUploadIntentRepository } from "@/infrastructure/database/postgres-upload-intent-repository";
import { departmentIdsForRole, hasDepartmentRole } from "@/application/auth/department-authorization";

const DEFAULT_MAX_UPLOAD_SIZE_BYTES = 25 * 1024 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function errorResponse(code: string, message: string, status: number): Response {
    return Response.json({ error: { code, message } }, { status, headers: { "Cache-Control": "no-store" } });
}

function getMaxUploadSizeBytes(): number {
    const configured = Number(process.env.MAX_UPLOAD_SIZE_BYTES ?? DEFAULT_MAX_UPLOAD_SIZE_BYTES);
    return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_UPLOAD_SIZE_BYTES;
}

async function handlePOST(request: Request, context: { params: Promise<{ fileId: string }> }): Promise<Response> {
    try {
        const application = await authenticateApplicationKey(request);
        if (!application) return errorResponse("unauthorized", "A valid API key is required.", 401);
        if (!application.scopes.includes("files:write")) {
            return errorResponse("forbidden", "The API key does not have files:write scope.", 403);
        }

        const { fileId } = await context.params;
        if (!UUID_PATTERN.test(fileId)) return errorResponse("invalid_file_id", "fileId must be a UUID.", 400);

        const repository = new PostgresUploadIntentRepository();
        const upload = await measureServerTiming("db_lookup", () => repository.findUploadForCompletion(fileId, application));
        if (!upload) return errorResponse("file_not_found", "Upload intent was not found.", 404);
        if (!hasDepartmentRole(application, upload.departmentId, "editor"))
            return errorResponse("department_forbidden", "Editor access to this department is required.", 403);
        if (upload.scanJob) return scanResponse(upload.scanJob, true);
        if (upload.status === "available" && upload.completedAt) {
            return Response.json({ data: { fileId, status: "available" } }, { headers: { "Cache-Control": "no-store" } });
        }
        requireMalwareScan();
        if (upload.status !== "pending_upload" || upload.completedAt) {
            return errorResponse("upload_not_pending", "This upload cannot be completed.", 409);
        }
        if (upload.expiresAt.getTime() <= Date.now()) {
            return errorResponse("upload_intent_expired", "The upload intent has expired.", 410);
        }

        const objectStorage = new SupabaseObjectStorage();
        const objectInfo = await measureServerTiming("storage_metadata_before", () => validationObjectInfo(objectStorage, upload.bucketId, upload.objectKey));
        if (!objectInfo) return errorResponse("object_not_found", "The uploaded object was not found.", 409);

        let actualContentType = objectInfo.contentType ?? upload.contentType;
        if (objectInfo.sizeBytes > getMaxUploadSizeBytes()) {
            await measureServerTiming("db_quarantine", () => repository.quarantineUpload(application, fileId, application.tenantId,
                application.applicationId, objectInfo.sizeBytes, actualContentType));
            return errorResponse("file_too_large", "Uploaded object exceeds the configured size limit.", 413);
        }

        try {
            actualContentType = await validateStoredFile(objectStorage, upload.bucketId, upload.objectKey, upload.originalName,
                upload.contentType, objectInfo, measureServerTiming);
        } catch (error) {
            if (error instanceof FileValidationError && error.status === 415) {
                await measureServerTiming("db_quarantine", () => repository.quarantineUpload(application, fileId, application.tenantId,
                    application.applicationId, objectInfo.sizeBytes, actualContentType, error.code, validationAudit(upload.contentType, error.detectedMime)));
            }
            throw error;
        }
        const completed = await measureServerTiming("db_queue", () => repository.completeUpload(
            application,
            fileId,
            application.tenantId,
            application.applicationId,
            departmentIdsForRole(application, "editor"),
            objectInfo.sizeBytes,
            actualContentType,
            validationAudit(upload.contentType, actualContentType),
            objectInfo,
        ));
        if (!completed) return errorResponse("upload_not_pending", "This upload is no longer pending.", 409);
        if(typeof completed==="string") {
            throw new StorageQuotaError(completed);
        }

        return scanResponse(completed,true);
    } catch (error) {
        if (error instanceof MalwareScanError || error instanceof FileValidationError) return errorResponse(error.code, error.message, error.status);
        const quota=storageQuotaErrorResponse(error);
        if(quota) return quota;
        const serviceError = error as { code?: string; message?: string };
        logger.error("Could not complete upload", {
            code: serviceError.code,
            message: serviceError.message ?? "Unknown upload completion error",
        });
        return errorResponse("service_unavailable", "Could not complete the upload.", 503);
    }
}

export const POST = withServerTiming(auditRoute("file.upload_complete", "file", handlePOST, { recordSuccess: false, signedUrl: false }));
