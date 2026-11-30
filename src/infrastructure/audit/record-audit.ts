import { validateAuditDetails } from "@/infrastructure/security/logger.mjs";
import "server-only";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolClient } from "pg";
import type { AuthenticatedApplication } from "@/application/auth/authenticated-application";
import { getDatabasePool } from "@/infrastructure/database/pool";

export const auditRequestContext = new AsyncLocalStorage<string>();

export type AuditOutcome = "success" | "denied" | "failure";
export type AuditEvent = {
    action: string;
    outcome: AuditOutcome;
    resourceType?: string;
    resourceId?: string | null;
    requestId?: string;
    details?: Record<string, string | number | boolean | null>;
};

export function auditInsertValues(app: AuthenticatedApplication, event: AuditEvent) {
    return [
        app.tenantId,
        app.applicationId,
        app.userId ? "user" : "api_key",
        app.userId ?? app.keyId,
        event.action,
        event.outcome,
        event.resourceType ?? null,
        event.resourceId ?? null,
        event.requestId ?? auditRequestContext.getStore() ?? randomUUID(),
        JSON.stringify(validateAuditDetails(event.details ?? {})),
    ];
}

const insertAudit = `insert into filesvc.audit_log
    (tenant_id, application_id, actor_kind, actor_id, action, outcome, resource_type, resource_id, request_id, details)`;

export async function recordAudit(app: AuthenticatedApplication, event: AuditEvent, client?: PoolClient): Promise<void> {
    const sql = `${insertAudit} values ($1, $2, $3, $4, $5, $6, $7, $8::uuid, $9, $10::jsonb)`;
    const values = auditInsertValues(app, event);
    await (client ?? getDatabasePool()).query(sql, values);
}

export async function recordAuditEvents(app: AuthenticatedApplication, events: AuditEvent[], client: PoolClient): Promise<void> {
    const rows = events.map((event) => auditInsertValues(app, event));
    const tuples = rows.map((values, i) => `(${values.map((_, j) => `$${i * values.length + j + 1}`).join(", ")})`);
    const result = await client.query(`${insertAudit} values ${tuples.join(", ")}`, rows.flat());
    if (result.rowCount !== events.length) throw new Error("Upload intent audit was not fully recorded");
}

export async function recordUnidentifiedDenial(action: string, route: string, status: number, requestId: string = randomUUID()): Promise<void> {
    await getDatabasePool().query(
        `insert into filesvc.audit_security_events (action, outcome, request_id, route, status)
     values ($1, 'denied', $2, $3, $4)`,
        [action, requestId, route, status],
    );
}
