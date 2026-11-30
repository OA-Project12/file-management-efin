import type { StoredObjectInfo } from "@/application/files/ports/object-storage";
import { enqueueInitialUploadScan, type ScanJob } from "@/infrastructure/database/malware-scan-jobs";
import "server-only";
import type { Pool } from "pg";
import type {
    CreatePendingUploadInput,
    PendingUpload,
    UploadIntentRepository,
    UploadRecord,
} from "@/application/files/ports/upload-intent-repository";
import { getDatabasePool } from "@/infrastructure/database/pool";
import { recordAudit } from "@/infrastructure/audit/record-audit";
import { measureServerTiming } from "@/infrastructure/http/server-timing";
import type { AuthenticatedApplication } from "@/application/auth/authenticated-application";
import { reserveStorage,settleStorage } from "./storage-quota-accounting";
import type { UploadQuotaRejection } from "@/domain/storage/department-quota";

interface UploadIntentRow {
    file_id: string;
    expires_at: Date;
}

interface UploadRecordRow {
    file_id: string;
    original_name: string;
    bucket_id: string;
    object_key: string;
    size_bytes: string;
    content_type: string;
    department_id: string;
    status: string;
    expires_at: Date;
    completed_at: Date | null;
    scan_job: ScanJob | null;
}

export class PostgresUploadIntentRepository implements UploadIntentRepository {
    constructor(private readonly pool: Pool = getDatabasePool()) {}

    async createPendingUpload(input: CreatePendingUploadInput): Promise<PendingUpload> {
        const client = await this.pool.connect();

        try {
            await client.query("begin");
            await client.query(
                `
          insert into filesvc.files (
            id, tenant_id, application_id, department_id, owner_subject, bucket_id, object_key,
            original_name, display_name, content_type, size_bytes, checksum_sha256, folder_id
          ) values ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10, $11, $12)
        `,
                [
                    input.fileId,
                    input.tenantId,
                    input.applicationId,
                    input.departmentId,
                    input.ownerSubject,
                    input.bucketId,
                    input.objectKey,
                    input.originalName,
                    input.contentType,
                    input.sizeBytes,
                    input.checksumSha256,
                    input.folderId ?? null,
                ],
            );

            const intentResult = await client.query<UploadIntentRow>(
                `
          insert into filesvc.upload_intents (file_id, token_fingerprint, expires_at)
          values ($1, $2, now() + ($3::int * interval '1 second'))
          returning file_id, expires_at
        `,
                [input.fileId, input.tokenFingerprint, input.expiresInSeconds],
            );

            await reserveStorage(client,input.auditActor,{fileId:input.fileId,bucketId:input.bucketId,objectKey:input.objectKey,
                kind:"initial_upload",expectedBytes:input.sizeBytes,expiresAt:intentResult.rows[0].expires_at});
            await recordAudit(
                input.auditActor,
                {
                    action: "file.upload_intent",
                    outcome: "success",
                    resourceType: "file",
                    resourceId: input.fileId,
                    details: { departmentId: input.departmentId, sizeBytes: input.sizeBytes, contentType: input.contentType },
                },
                client,
            );
            await client.query("commit");
            return {
                fileId: intentResult.rows[0].file_id,
                expiresAt: intentResult.rows[0].expires_at,
            };
        } catch (error) {
            await client.query("rollback").catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }
    }

    async findUploadForCompletion(fileId: string, actor: AuthenticatedApplication): Promise<UploadRecord | null> {
        const { rows: [row] } = await this.pool.query<UploadRecordRow>(`
        select f.id as file_id, f.original_name, f.bucket_id, f.object_key, f.size_bytes,
               f.content_type, f.department_id, f.status, ui.expires_at, ui.completed_at,
               case when j.id is not null then json_build_object(
                   'id', j.id, 'file_id', j.file_id, 'version_id', j.version_id,
                   'status', j.status, 'result_code', j.result_code
               ) end as scan_job
        from filesvc.files f
        join filesvc.upload_intents ui on ui.file_id = f.id
        left join filesvc.malware_scan_jobs j
          on j.file_id = f.id and j.tenant_id = f.tenant_id and j.application_id = f.application_id
         and j.kind = 'initial_upload' and j.version_id is null
        where f.id = $1 and f.tenant_id = $2 and f.application_id = $3
          and case when $4::uuid is null or $5::boolean then true
                   else filesvc.folder_visible(f.tenant_id, f.application_id, f.department_id, f.folder_id, $4)
              end`,
            [fileId, actor.tenantId, actor.applicationId, actor.userId ?? null, !!actor.isTenantAdmin],
        );

        if (!row) return null;
        return {
            fileId: row.file_id,
            originalName: row.original_name,
            bucketId: row.bucket_id,
            objectKey: row.object_key,
            sizeBytes: Number(row.size_bytes),
            contentType: row.content_type,
            departmentId: row.department_id,
            status: row.status,
            expiresAt: row.expires_at,
            completedAt: row.completed_at,
            scanJob: row.scan_job,
        };
    }

    async completeUpload(
        auditActor: AuthenticatedApplication,
        fileId: string,
        tenantId: string,
        applicationId: string,
        departmentIds: string[],
        actualSizeBytes: number,
        actualContentType: string,
        validationDetails: Record<string, string | null>,
        expected: StoredObjectInfo,
    ): Promise<false | ScanJob | UploadQuotaRejection> {
        const client = await measureServerTiming("db_connection", () => this.pool.connect());
        try {
            await measureServerTiming("db_prepare", () => client.query("begin"));
            // Match the cleanup/version paths: lock the document before its intent.
            await measureServerTiming("db_prepare", () => client.query(
                `select id from filesvc.files where id=$1 and tenant_id=$2 and application_id=$3 for update`,
                [fileId, tenantId, applicationId],
            ));
            const previous = await measureServerTiming("db_prepare", () => client.query<ScanJob>(
                "select id,file_id,version_id,status,result_code from filesvc.malware_scan_jobs where file_id=$1 and tenant_id=$2 and application_id=$3 and kind='initial_upload'",
                [fileId, tenantId, applicationId],
            ));
            if (previous.rows[0]) {
                await measureServerTiming("db_commit", () => client.query("commit"));
                return previous.rows[0];
            }
            const { rows: [source] } = await measureServerTiming("db_prepare", () => client.query<{
                bucket_id: string; object_key: string; size_bytes: string; expires_at: Date;
            }>(
                `select f.bucket_id,f.object_key,f.size_bytes,ui.expires_at
                 from filesvc.upload_intents ui join filesvc.files f on f.id=ui.file_id
                 where f.id=$1 and f.tenant_id=$2 and f.application_id=$3 and f.department_id=any($4::uuid[])
                   and ui.completed_at is null and ui.expires_at>now() and f.status='pending_upload'
                 for update of ui`,
                [fileId, tenantId, applicationId, departmentIds],
            ));
            if (!source) {
                await measureServerTiming("db_rollback", () => client.query("rollback"));
                return false;
            }

            const rejected = await measureServerTiming("db_quota", () => settleStorage(client, auditActor, {
                fileId,
                bucketId: source.bucket_id,
                objectKey: source.object_key,
                kind: "initial_upload",
                expectedBytes: Number(source.size_bytes),
                expiresAt: source.expires_at,
            }, actualSizeBytes));
            if (rejected) {
                await measureServerTiming("db_quarantine", async () => {
                    await client.query(
                        "update filesvc.files set status='quarantined',size_bytes=$2,content_type=$3,updated_at=now() where id=$1",
                        [fileId, actualSizeBytes, actualContentType],
                    );
                    await recordAudit(auditActor, {
                        action: "file.quarantined", outcome: "failure", resourceType: "file", resourceId: fileId,
                        details: { reason: rejected },
                    }, client);
                });
                await measureServerTiming("db_commit", () => client.query("commit"));
                return rejected;
            }

            const job = await measureServerTiming("db_enqueue", () => enqueueInitialUploadScan(client, auditActor, {
                fileId, sizeBytes: actualSizeBytes, contentType: actualContentType, expected, audit: validationDetails,
            }));
            await measureServerTiming("db_commit", () => client.query("commit"));
            return job;
        } catch (error) {
            await measureServerTiming("db_rollback", () => client.query("rollback")).catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }
    }

    async quarantineUpload(auditActor: AuthenticatedApplication, fileId: string, tenantId: string, applicationId: string, actualSizeBytes?:number, actualContentType?:string, reason = "file_too_large", validationDetails: Record<string, string | null> = {}): Promise<void> {
        const client = await this.pool.connect();
        try {
            await client.query("begin");
            const source=(await client.query<{bucket_id:string;object_key:string;size_bytes:string;expires_at:Date}>(
                `select f.bucket_id,f.object_key,f.size_bytes,ui.expires_at from filesvc.files f
                 join filesvc.upload_intents ui on ui.file_id=f.id where f.id=$1 and f.tenant_id=$2 and f.application_id=$3
                   and f.status='pending_upload' for update of f`,[fileId,tenantId,applicationId],
            )).rows[0];
            if(source && actualSizeBytes!==undefined) await settleStorage(client,auditActor,{fileId,bucketId:source.bucket_id,
                objectKey:source.object_key,kind:"initial_upload",expectedBytes:Number(source.size_bytes),expiresAt:source.expires_at},actualSizeBytes,true);
            const result = await client.query(
                `
        update filesvc.files
        set status = 'quarantined', size_bytes=coalesce($4::bigint,size_bytes),content_type=coalesce($5::text,content_type),updated_at = now()
        where id = $1 and tenant_id = $2 and application_id = $3
          and status = 'pending_upload'
      `,
                [fileId, tenantId, applicationId,actualSizeBytes??null,actualContentType??null],
            );
            if (result.rowCount)
                await recordAudit(
                    auditActor,
                    {
                        action: "file.quarantined",
                        outcome: "failure",
                        resourceType: "file",
                        resourceId: fileId,
                        details: { reason, ...validationDetails },
                    },
                    client,
                );
            await client.query("commit");
        } catch (error) {
            await client.query("rollback").catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }
    }
}
