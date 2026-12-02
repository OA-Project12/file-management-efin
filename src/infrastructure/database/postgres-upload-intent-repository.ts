import type { StoredObjectInfo } from "@/application/files/ports/object-storage";
import { enqueueInitialUploadScan, type ScanJob } from "@/infrastructure/database/malware-scan-jobs";
import "server-only";
import type { Pool, PoolClient } from "pg";
import type {
    CreatePendingUploadInput,
    PendingUpload,
    PendingUploadDestination,
    PendingUploadFile,
    PendingUploadResult,
    UploadIntentRepository,
    UploadRecord,
} from "@/application/files/ports/upload-intent-repository";
import { getDatabasePool } from "@/infrastructure/database/pool";
import { recordAudit, recordAuditEvents, type AuditEvent } from "@/infrastructure/audit/record-audit";
import { measureServerTiming } from "@/infrastructure/http/server-timing";
import type { AuthenticatedApplication } from "@/application/auth/authenticated-application";
import { lockQuota, reservationAudit, reserveStorage, settleStorage } from "./storage-quota-accounting";
import { quotaBytes, StorageQuotaError, type UploadQuotaRejection } from "@/domain/storage/department-quota";

interface UploadIntentRow {
    file_id: string;
    expires_at: Date;
}

type ManageableUpload = {
    department_id: string;
    folder_id: string | null;
    owner_subject: string;
    status: string;
    current_version_id: string | null;
    deleted_at: Date | null;
    trashed_at: Date | null;
    completed_at: Date | null;
    upload_dismissed_at: Date | null;
    upload_replacement_file_id: string | null;
    active_scan: boolean;
};

export class UploadAttemptError extends Error {
    constructor(readonly code: "file_not_found" | "upload_attempt_conflict") { super(code); }
}

async function findManageableUpload(db: Pool | PoolClient, actor: AuthenticatedApplication, fileId: string) {
    const result = await db.query<ManageableUpload>(`
        select f.department_id, f.folder_id, f.owner_subject, f.status, f.current_version_id,
               f.deleted_at, f.trashed_at, f.upload_dismissed_at, f.upload_replacement_file_id, ui.completed_at,
               exists (
                 select 1 from filesvc.malware_scan_jobs j where j.file_id = f.id and j.tenant_id = f.tenant_id
                   and j.application_id = f.application_id and j.status in ('pending_scan', 'scanning')
               ) as active_scan
          from filesvc.files f
          join filesvc.upload_intents ui on ui.file_id = f.id
          join filesvc.tenant_users member on member.tenant_id = f.tenant_id and member.user_id = $4::uuid
          join filesvc.departments d on d.tenant_id = f.tenant_id and d.application_id = f.application_id
            and d.id = f.department_id and d.status = 'active'
          left join filesvc.user_department_roles role on role.tenant_id = f.tenant_id and role.application_id = f.application_id
            and role.department_id = f.department_id and role.user_id = member.user_id
         where f.id = $1 and f.tenant_id = $2 and f.application_id = $3
           and member.status = 'active' and member.is_admin = $5::boolean
           and (member.is_admin or role.role = 'admin' or (role.role = 'editor' and f.owner_subject = $4::uuid::text))
           and (member.is_admin or filesvc.folder_visible(f.tenant_id, f.application_id, f.department_id, f.folder_id, $4::uuid))`,
        [fileId, actor.tenantId, actor.applicationId, actor.userId, !!actor.isTenantAdmin],
    );
    const row = result.rows[0];
    if (!row) throw new UploadAttemptError("file_not_found");
    if ((row.status !== "pending_upload" && row.status !== "failed") || row.current_version_id ||
        row.deleted_at || row.trashed_at || row.completed_at || row.active_scan) {
        throw new UploadAttemptError("upload_attempt_conflict");
    }
    return row;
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

function uploadIntentAudit(departmentId: string, file: PendingUploadFile): AuditEvent {
    return {
        action: "file.upload_intent",
        outcome: "success",
        resourceType: "file",
        resourceId: file.fileId,
        details: { departmentId, sizeBytes: file.sizeBytes, contentType: file.contentType },
    };
}

async function insertPendingUploads(client: PoolClient, destination: PendingUploadDestination, files: PendingUploadFile[]) {
    const data = files.map((file) => ({
        file_id: file.fileId, bucket_id: file.bucketId, object_key: file.objectKey,
        original_name: file.originalName, content_type: file.contentType, size_bytes: file.sizeBytes,
        checksum_sha256: file.checksumSha256, fingerprint: file.tokenFingerprint.toString("hex"),
        expires_in_seconds: file.expiresInSeconds,
    }));
    return client.query<UploadIntentRow>(`
        with inputs as (
            select * from jsonb_to_recordset($1::jsonb) as item(
                file_id uuid, bucket_id text, object_key text, original_name text, content_type text,
                size_bytes bigint, checksum_sha256 text, fingerprint text, expires_in_seconds int
            )
        ), inserted_files as (
            insert into filesvc.files (
                id, tenant_id, application_id, department_id, owner_subject, bucket_id, object_key,
                original_name, display_name, content_type, size_bytes, checksum_sha256, folder_id
            )
            select file_id, $2, $3, $4, $5, bucket_id, object_key,
                   original_name, original_name, content_type, size_bytes, checksum_sha256, $6
              from inputs
            returning id, bucket_id, object_key, size_bytes
        ), inserted_intents as (
            insert into filesvc.upload_intents (file_id, token_fingerprint, expires_at)
            select f.id, decode(i.fingerprint, 'hex'), now() + i.expires_in_seconds * interval '1 second'
              from inserted_files f join inputs i on i.file_id = f.id
            returning file_id, expires_at
        ), inserted_allocations as (
            insert into filesvc.storage_allocations (
                tenant_id, application_id, department_id, file_id, kind, bucket_id, object_key, reserved_bytes, expires_at
            )
            select $2, $3, $4, f.id, 'initial_upload', f.bucket_id, f.object_key, f.size_bytes, i.expires_at
              from inserted_files f join inserted_intents i on i.file_id = f.id
            returning file_id, reserved_bytes
        ), totals as (
            select sum(reserved_bytes)::bigint as bytes, count(*) as files from inserted_allocations having count(*) > 0
        ), updated_quota as (
            update filesvc.department_storage_quotas q
               set reserved_bytes = q.reserved_bytes + totals.bytes,
                   revision = q.revision + totals.files, updated_at = now()
              from totals
             where q.tenant_id = $2 and q.application_id = $3 and q.department_id = $4
            returning q.department_id
        )
        select i.file_id, i.expires_at
          from inserted_intents i join inserted_allocations a using (file_id) cross join updated_quota`,
        [JSON.stringify(data), destination.tenantId, destination.applicationId, destination.departmentId,
            destination.ownerSubject, destination.folderId ?? null],
    );
}

export class PostgresUploadIntentRepository implements UploadIntentRepository {
    constructor(private readonly pool: Pool = getDatabasePool()) {}

    async createPendingUpload(input: CreatePendingUploadInput): Promise<PendingUpload> {
        const client = await this.pool.connect();

        try {
            await client.query("begin");
            const pending = await this.insertPendingUpload(client, input);
            await client.query("commit");
            return pending;
        } catch (error) {
            await client.query("rollback").catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }
    }

    private async insertPendingUpload(client: PoolClient, input: CreatePendingUploadInput): Promise<PendingUpload> {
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
        await recordAudit(input.auditActor, uploadIntentAudit(input.departmentId, input), client);
        return {
            fileId: intentResult.rows[0].file_id,
            expiresAt: intentResult.rows[0].expires_at,
        };
    }

    async getRetryDestination(actor: AuthenticatedApplication, fileId: string): Promise<PendingUploadDestination> {
        const row = await findManageableUpload(this.pool, actor, fileId);
        if (row.upload_dismissed_at) throw new UploadAttemptError("upload_attempt_conflict");
        return {
            auditActor: actor, tenantId: actor.tenantId, applicationId: actor.applicationId,
            departmentId: row.department_id, folderId: row.folder_id, ownerSubject: row.owner_subject,
        };
    }

    async replaceUpload(fileId: string, input: CreatePendingUploadInput): Promise<PendingUpload> {
        return this.manageUpload(fileId, input.auditActor, input);
    }

    async discardUpload(fileId: string, actor: AuthenticatedApplication): Promise<void> {
        await this.manageUpload(fileId, actor);
    }

    private manageUpload(fileId: string, actor: AuthenticatedApplication, replacement: CreatePendingUploadInput): Promise<PendingUpload>;
    private manageUpload(fileId: string, actor: AuthenticatedApplication): Promise<undefined>;
    private async manageUpload(fileId: string, actor: AuthenticatedApplication, replacement?: CreatePendingUploadInput): Promise<PendingUpload | undefined> {
        const client = await this.pool.connect();
        let discardConnection = false;
        try {
            await client.query("begin");
            // Read authorization and state again after acquiring the lock shared with completion and cleanup.
            await client.query("select id from filesvc.files where id=$1 and tenant_id=$2 and application_id=$3 for update",
                [fileId, actor.tenantId, actor.applicationId]);
            const row = await findManageableUpload(client, actor, fileId);
            if (row.upload_dismissed_at) {
                if (replacement || row.upload_replacement_file_id) throw new UploadAttemptError("upload_attempt_conflict");
                await client.query("commit");
                return;
            }

            let pending: PendingUpload | undefined;
            if (replacement) {
                if (row.department_id !== replacement.departmentId || row.folder_id !== replacement.folderId ||
                    row.owner_subject !== replacement.ownerSubject) throw new UploadAttemptError("upload_attempt_conflict");
                pending = await this.insertPendingUpload(client, replacement);
            }
            const hidden = await client.query(`
                update filesvc.files set status = 'failed', updated_at = now(),
                  upload_dismissed_at = now(), upload_replacement_file_id = $4
                 where id = $1 and tenant_id = $2 and application_id = $3
                   and status in ('pending_upload', 'failed') and upload_dismissed_at is null`,
                [fileId, actor.tenantId, actor.applicationId, pending?.fileId ?? null],
            );
            if (hidden.rowCount !== 1) throw new UploadAttemptError("upload_attempt_conflict");
            await recordAuditEvents(actor, [{
                action: pending ? "file.upload_retried" : "file.upload_discarded",
                outcome: "success",
                resourceType: "file",
                resourceId: fileId,
                details: { beforeStatus: row.status, replacementFileId: pending?.fileId ?? null },
            }], client);
            await client.query("commit");
            return pending;
        } catch (error) {
            await client.query("rollback").catch(() => { discardConnection = true; });
            throw error;
        } finally {
            client.release(discardConnection);
        }
    }

    async createPendingUploads(destination: PendingUploadDestination, files: PendingUploadFile[]): Promise<Map<string, PendingUploadResult>> {
        const results = await this.writePendingUploads(destination, files);
        if (results) return results;

        // A confirmed rollback on a row error lets healthy files keep their individual outcomes.
        const individual = new Map<string, PendingUploadResult>();
        for (const file of files) {
            try {
                individual.set(file.fileId, { upload: await this.createPendingUpload({ ...destination, ...file }) });
            } catch (error) {
                individual.set(file.fileId, { error });
            }
        }
        return individual;
    }

    private async writePendingUploads(destination: PendingUploadDestination, files: PendingUploadFile[]): Promise<Map<string, PendingUploadResult> | null> {
        const results = new Map<string, PendingUploadResult>();
        if (!files.length) return results;

        const { auditActor, departmentId } = destination;
        const client = await measureServerTiming("db_connection", () => this.pool.connect());
        let rowError = false;
        let discardConnection = false;
        try {
            await measureServerTiming("db_begin", () => client.query("begin"));
            const quota = await measureServerTiming("db_quota_lock", () => lockQuota(client, auditActor, departmentId));
            let remaining = quota.limit_bytes === null
                ? null : BigInt(quota.limit_bytes) - BigInt(quota.used_bytes) - BigInt(quota.reserved_bytes);
            const accepted: PendingUploadFile[] = [];
            const audits: AuditEvent[] = [];
            for (const file of files) {
                const amount = quotaBytes(String(file.sizeBytes));
                if (amount === BigInt(0)) {
                    results.set(file.fileId, { error: new StorageQuotaError("invalid_quota_bytes") });
                    continue;
                }
                if (remaining !== null && amount > remaining) {
                    results.set(file.fileId, { error: new StorageQuotaError("department_quota_exceeded") });
                    continue;
                }
                if (remaining !== null) remaining -= amount;
                accepted.push(file);
                audits.push(reservationAudit(departmentId, { fileId: file.fileId, kind: "initial_upload" }, amount),
                    uploadIntentAudit(departmentId, file));
            }

            if (accepted.length) {
                const inserted = await measureServerTiming("db_batch_write", () => insertPendingUploads(client, destination, accepted))
                    .catch((error: unknown) => {
                        rowError = typeof error === "object" && error !== null && "code" in error &&
                            typeof error.code === "string" && /^(22|23)/.test(error.code);
                        throw error;
                    });
                if (inserted.rowCount !== accepted.length) throw new StorageQuotaError("quota_accounting_inconsistent");
                await measureServerTiming("db_batch_audit", () => recordAuditEvents(auditActor, audits, client));
                for (const row of inserted.rows) {
                    results.set(row.file_id, { upload: { fileId: row.file_id, expiresAt: row.expires_at } });
                }
            }
            await measureServerTiming("db_commit", () => client.query("commit"));
            return results;
        } catch (error) {
            try {
                await client.query("rollback");
            } catch {
                discardConnection = true;
                throw error;
            }
            if (rowError) return null;
            throw error;
        } finally {
            client.release(discardConnection);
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
          and f.upload_dismissed_at is null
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
            // Read this in a new statement after the file lock so a scan queued by a concurrent request is visible.
            const { rows: [source] } = await measureServerTiming("db_prepare", () => client.query<
                | { scan_job: ScanJob; expires_at: null }
                | { scan_job: null; bucket_id: string; object_key: string; size_bytes: string; expires_at: Date }
            >(
                `with previous_scan as (
                    select id,file_id,version_id,status,result_code from filesvc.malware_scan_jobs
                    where file_id=$1 and tenant_id=$2 and application_id=$3 and kind='initial_upload'
                 ), pending_upload as (
                    select f.bucket_id,f.object_key,f.size_bytes,ui.expires_at
                    from filesvc.upload_intents ui join filesvc.files f on f.id=ui.file_id
                    where f.id=$1 and f.tenant_id=$2 and f.application_id=$3 and f.department_id=any($4::uuid[])
                      and ui.completed_at is null and ui.expires_at>now() and f.status='pending_upload'
                      and not exists (select 1 from previous_scan)
                    for update of ui
                 )
                 select null::json as scan_job,pending_upload.* from pending_upload
                 union all
                 select row_to_json(previous_scan),null::text,null::text,null::bigint,null::timestamptz
                 from previous_scan`,
                [fileId, tenantId, applicationId, departmentIds],
            ));
            if (source?.scan_job) {
                await measureServerTiming("db_commit", () => client.query("commit"));
                return source.scan_job;
            }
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
