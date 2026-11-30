import "server-only";
import { RequestFileUpload } from "@/application/files/request-file-upload";
import { FileValidationError } from "@/domain/files/file-validation";
import { auditRoute } from "@/infrastructure/audit/audit-route";
import { authenticateApplicationKey } from "@/infrastructure/auth/application-key-authenticator";
import { MalwareScanError, requireMalwareScan } from "@/infrastructure/database/malware-scan-jobs";
import { PostgresUploadIntentRepository, UploadAttemptError } from "@/infrastructure/database/postgres-upload-intent-repository";
import { storageQuotaErrorResponse } from "@/infrastructure/http/storage-quota-errors";
import { validateUploadFile } from "@/infrastructure/http/upload-file-input";
import { logger } from "@/infrastructure/security/logger.mjs";
import { SupabaseObjectStorage } from "@/infrastructure/storage/supabase-object-storage";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const responseHeaders = { "Cache-Control": "no-store" };

function fail(code: string, message: string, status: number) {
    return Response.json({ error: { code, message } }, { status, headers: responseHeaders });
}

export function uploadAttemptRoute(action: "retry" | "discard") {
    return auditRoute(
        action === "retry" ? "file.upload_retried" : "file.upload_discarded",
        "file",
        async (request, context: { params: Promise<{ fileId: string }> }) => {
            try {
                const actor = await authenticateApplicationKey(request);
                if (!actor) return fail("unauthorized", "Sign in to manage an upload.", 401);
                if (!actor.userId || !actor.scopes.includes("files:write") || !actor.scopes.includes("files:read")) {
                    return fail("forbidden", "This operation requires a signed-in user with upload access.", 403);
                }
                const { fileId } = await context.params;
                if (!UUID_PATTERN.test(fileId)) return fail("invalid_file_id", "fileId must be a UUID.", 400);
                const repo = new PostgresUploadIntentRepository();
                if (action === "discard") {
                    await repo.discardUpload(fileId, actor);
                    return Response.json({ data: { fileId, discarded: true } }, { headers: responseHeaders });
                }

                let body: unknown;
                try {
                    body = await request.json();
                } catch {
                    return fail("invalid_json", "Request body must be a JSON object.", 400);
                }
                const parsed = validateUploadFile(body);
                if ("error" in parsed) return fail(parsed.error.code, parsed.error.message, 400);
                const destination = await repo.getRetryDestination(actor, fileId);
                requireMalwareScan();
                const useCase = new RequestFileUpload(repo, new SupabaseObjectStorage());
                const upload = await useCase.executeReplacement({ ...destination, ...parsed.file }, (input) =>
                    repo.replaceUpload(fileId, input),
                );
                return Response.json({ data: upload }, { status: 201, headers: responseHeaders });
            } catch (error) {
                if (error instanceof UploadAttemptError) {
                    return error.code === "file_not_found"
                        ? fail(error.code, "Upload attempt was not found.", 404)
                        : fail(error.code, "This upload attempt has changed. Reload the file list.", 409);
                }
                if (error instanceof MalwareScanError || error instanceof FileValidationError) {
                    return fail(error.code, error.message, error.status);
                }
                const quotaError = storageQuotaErrorResponse(error);
                if (quotaError) return quotaError;
                logger.error("upload_attempt_operation_failed", { stage: action });
                return fail("service_unavailable", "Could not manage this upload attempt.", 503);
            }
        },
        { recordSuccess: false, signedUrl: false },
    );
}
