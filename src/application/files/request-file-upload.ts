import "server-only";
import { validateDeclaredType } from "@/domain/files/file-validation";
import { createHash, randomUUID } from "node:crypto";
import type { ObjectStorage } from "@/application/files/ports/object-storage";
import type {
    CreatePendingUploadInput,
    PendingUpload,
    PendingUploadDestination,
    PendingUploadFile,
    PendingUploadRepository,
    PendingUploadResult,
} from "@/application/files/ports/upload-intent-repository";

const SIGNED_UPLOAD_TTL_SECONDS = 2 * 60 * 60;
const SIGNING_CONCURRENCY = 4;

type UploadFile = Pick<PendingUploadFile, "originalName" | "contentType" | "sizeBytes" | "checksumSha256">;
export type RequestFileUploadInput = PendingUploadDestination & UploadFile;

type PreparedUpload = { file: PendingUploadFile; signedUrl: string; uploadToken: string };

interface UploadTicket {
    fileId: string;
    bucketId: string;
    objectKey: string;
    signedUrl: string;
    uploadToken: string;
    expiresAt: Date;
}

type UploadResult = { upload: UploadTicket } | { error: unknown };

export type MeasureUploadStep = <T>(name: "storage_sign" | "db_batch", work: () => Promise<T>) => Promise<T>;

function uploadTicket(prepared: PreparedUpload, pending: PendingUpload): UploadTicket {
    return {
        fileId: prepared.file.fileId,
        bucketId: prepared.file.bucketId,
        objectKey: prepared.file.objectKey,
        signedUrl: prepared.signedUrl,
        uploadToken: prepared.uploadToken,
        expiresAt: pending.expiresAt,
    };
}

export class RequestFileUpload {
    constructor(
        private readonly repository: PendingUploadRepository,
        private readonly storage: ObjectStorage,
    ) {}

    async execute(input: RequestFileUploadInput) {
        const prepared = await this.prepare(input, input);
        const pending = await this.repository.createPendingUpload({ ...input, ...prepared.file });
        return uploadTicket(prepared, pending);
    }

    async executeReplacement(input: RequestFileUploadInput, persist: (input: CreatePendingUploadInput) => Promise<PendingUpload>) {
        const prepared = await this.prepare(input, input);
        const pending = await persist({ ...input, ...prepared.file });
        return uploadTicket(prepared, pending);
    }

    async executeBatch(destination: PendingUploadDestination, files: UploadFile[], measure: MeasureUploadStep): Promise<UploadResult[]> {
        const preparations: (PreparedUpload | { error: unknown })[] = new Array(files.length);
        let nextIndex = 0;
        await measure("storage_sign", () => Promise.all(Array.from({ length: Math.min(SIGNING_CONCURRENCY, files.length) }, async () => {
            while (nextIndex < files.length) {
                const index = nextIndex++;
                try {
                    preparations[index] = await this.prepare(destination, files[index]);
                } catch (error) {
                    preparations[index] = { error };
                }
            }
        })));

        const pending = preparations.flatMap((result) => "file" in result ? [result.file] : []);
        try {
            const results = pending.length
                ? await measure("db_batch", () => this.repository.createPendingUploads(destination, pending))
                : new Map<string, PendingUploadResult>();
            return preparations.map((result) => {
                if ("error" in result) return result;
                const match = results.get(result.file.fileId);
                if (!match) return { error: new Error("Missing batch upload result") };
                return "error" in match ? match : { upload: uploadTicket(result, match.upload) };
            });
        } catch (error) {
            return preparations.map((result) => "error" in result ? result : { error });
        }
    }

    private async prepare(destination: PendingUploadDestination, file: UploadFile): Promise<PreparedUpload> {
        const contentType = validateDeclaredType(file.originalName, file.contentType);
        const fileId = randomUUID();
        const objectKey = `${destination.tenantId}/${destination.applicationId}/${fileId}`;
        const grant = await this.storage.createUploadGrant(objectKey);

        return {
            file: {
                originalName: file.originalName,
                contentType,
                sizeBytes: file.sizeBytes,
                checksumSha256: file.checksumSha256,
                fileId,
                bucketId: grant.bucket,
                objectKey,
                tokenFingerprint: createHash("sha256").update(grant.token, "utf8").digest(),
                expiresInSeconds: SIGNED_UPLOAD_TTL_SECONDS,
            },
            signedUrl: grant.signedUrl,
            uploadToken: grant.token,
        };
    }
}
