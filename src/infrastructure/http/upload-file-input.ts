import { FileValidationError, validateDeclaredType } from "@/domain/files/file-validation";

const DEFAULT_MAX_UPLOAD_SIZE_BYTES = 25 * 1024 * 1024;

type FileInput = { originalName?: unknown; contentType?: unknown; sizeBytes?: unknown; checksumSha256?: unknown };

export function validateUploadFile(
    value: unknown,
):
    | { file: { originalName: string; contentType: string; sizeBytes: number; checksumSha256: string | null } }
    | { error: { code: string; message: string } } {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return { error: { code: "invalid_file", message: "Each file must be a JSON object." } };
    }
    const configured = Number(process.env.MAX_UPLOAD_SIZE_BYTES ?? DEFAULT_MAX_UPLOAD_SIZE_BYTES);
    const maxSize = Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_UPLOAD_SIZE_BYTES;
    const input = value as FileInput;
    const originalName =
        typeof input.originalName === "string"
            ? input.originalName
                  .replace(/[\\/]/g, "_")
                  .replace(/[\u0000-\u001f\u007f]/g, "")
                  .trim()
            : "";
    const contentType = typeof input.contentType === "string" ? input.contentType.trim() : "";
    if (!originalName || originalName.length > 1024) {
        return { error: { code: "invalid_file_name", message: "originalName must contain 1 to 1024 characters." } };
    }
    if (!contentType || contentType.length > 255 || !/^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+$/.test(contentType)) {
        return { error: { code: "invalid_content_type", message: "contentType must be a valid media type." } };
    }
    if (typeof input.sizeBytes !== "number" || !Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 1) {
        return { error: { code: "invalid_size", message: "sizeBytes must be a positive integer." } };
    }
    if (input.sizeBytes > maxSize) {
        return { error: { code: "file_too_large", message: "File exceeds the configured upload size limit." } };
    }
    const checksum = input.checksumSha256;
    if (checksum !== undefined && checksum !== null && (typeof checksum !== "string" || !/^[a-f0-9]{64}$/i.test(checksum))) {
        return { error: { code: "invalid_checksum", message: "checksumSha256 must be a 64-character SHA-256 hex value." } };
    }
    try {
        validateDeclaredType(originalName, contentType);
    } catch (error) {
        if (error instanceof FileValidationError) return { error: { code: error.code, message: error.message } };
        throw error;
    }
    return {
        file: {
            originalName,
            contentType,
            sizeBytes: input.sizeBytes,
            checksumSha256: typeof checksum === "string" ? checksum.toLowerCase() : null,
        },
    };
}
