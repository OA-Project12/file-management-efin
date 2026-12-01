import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import type { QueryResultRow } from "pg";
import type { AuthenticatedApplication, DepartmentGrant } from "@/application/auth/authenticated-application";
import { getDatabasePool } from "@/infrastructure/database/pool";
import { boundedFetch } from "@/infrastructure/security/supabase-fetch.mjs";
import { createClient } from "@supabase/supabase-js";
import { SecurityError } from "@/infrastructure/security/request-body.mjs";

interface ApplicationKeyRow extends QueryResultRow {
    id: string;
    tenant_id: string;
    application_id: string;
    secret_hash: Buffer;
    scopes: string[];
}

const API_KEY_PATTERN = /^fsvc_([a-f0-9]{12})\.([A-Za-z0-9_-]{43})$/i;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
type UserSessionDenial = "session_expired" | "account_suspended" | "membership_denied";

const identities = new WeakMap<Request, Promise<AuthenticatedApplication | null>>();
const sessionDenials = new WeakMap<Request, UserSessionDenial>();
export const getUserSessionDenial = (request: Request) => sessionDenials.get(request);

export function authenticateApplicationKey(request: Request, refresh = false): Promise<AuthenticatedApplication | null> {
    if (refresh) {
        identities.delete(request);
        sessionDenials.delete(request);
    }
    let pending = identities.get(request);
    if (!pending) {
        pending = authenticate(request);
        identities.set(request, pending);
    }
    return pending;
}
async function authenticate(request: Request): Promise<AuthenticatedApplication | null> {
    const authorization = request.headers.get("authorization")?.trim() ?? "";
    const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authorization);
    if (!bearerMatch || bearerMatch[1].length > 8192) return null;

    if (!bearerMatch[1].startsWith("fsvc_")) {
        return authenticateUserToken(request, bearerMatch[1]);
    }
    if (bearerMatch[1].length > 96) return null;

    const keyMatch = API_KEY_PATTERN.exec(bearerMatch[1]);
    if (!keyMatch) return null;

    const keyPrefix = `fsvc_${keyMatch[1].toLowerCase()}`;
    const presentedSecret = keyMatch[2];
    const pool = getDatabasePool();

    const result = await pool.query<ApplicationKeyRow>(
        `
      select k.id, k.tenant_id, k.application_id, k.secret_hash, k.scopes
      from filesvc.application_keys k
      join filesvc.applications a
        on a.id = k.application_id and a.tenant_id = k.tenant_id
      join filesvc.tenants t on t.id = k.tenant_id
      where k.key_prefix = $1
        and k.revoked_at is null
        and (k.expires_at is null or k.expires_at > now())
        and a.status = 'active'
        and t.status = 'active'
      limit 1
    `,
        [keyPrefix],
    );

    const key = result.rows[0];
    if (!key || !Buffer.isBuffer(key.secret_hash)) return null;

    const presentedHash = createHash("sha256").update(presentedSecret, "utf8").digest();
    if (key.secret_hash.length !== presentedHash.length || !timingSafeEqual(key.secret_hash, presentedHash)) {
        return null;
    }

    // Re-check revocation, expiry, and parent status so a concurrent suspension
    // or revocation between lookup and use cannot validate a stale key.
    const touchResult = await pool.query(
        `
      update filesvc.application_keys k
      set last_used_at = now()
      where k.id = $1
        and k.revoked_at is null
        and (k.expires_at is null or k.expires_at > now())
        and exists (
          select 1
          from filesvc.applications a
          join filesvc.tenants t on t.id = a.tenant_id
          where a.id = k.application_id
            and a.tenant_id = k.tenant_id
            and a.status = 'active'
            and t.status = 'active'
        )
      returning k.id
    `,
        [key.id],
    );

    if (touchResult.rowCount !== 1) return null;

    const departmentResult = await pool.query<DepartmentGrant & QueryResultRow>(
        `
      select d.id, d.code, d.name,
             case when $2::boolean then 'admin' else kd.role end as role
      from filesvc.departments d
      left join filesvc.application_key_departments kd
        on kd.department_id = d.id and kd.application_key_id = $1
      where d.tenant_id = $3 and d.application_id = $4 and d.status = 'active'
        and ($2::boolean or kd.application_key_id is not null)
      order by lower(d.name), d.id
    `,
        [key.id, key.scopes.includes("departments:manage"), key.tenant_id, key.application_id],
    );

    return {
        keyId: key.id,
        tenantId: key.tenant_id,
        applicationId: key.application_id,
        scopes: key.scopes,
        departments: departmentResult.rows,
    };
}

async function authenticateUserToken(request: Request, token: string): Promise<AuthenticatedApplication | null> {
    const url = process.env.SUPABASE_URL;
    const secret = process.env.SUPABASE_SECRET_KEY;
    const applicationId = process.env.AUTH_APPLICATION_ID;
    if (!url || !secret || !applicationId) return null;
    const auth = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: boundedFetch } });
    const { data, error } = await auth.auth.getClaims(token);
    if (error) {
        if (error.name === "AuthRetryableFetchError" || (error.status ?? 0) >= 500) throw error;
        return null;
    }
    const userId = data?.claims?.sub;
    const sessionId = data?.claims?.session_id;
    if (typeof userId !== "string" || !UUID.test(userId)) return null;
    if (typeof sessionId !== "string" || !UUID.test(sessionId)) {
        sessionDenials.set(request, "session_expired");
        return null;
    }
    const path = new URL(request.url).pathname.replace(/\/$/, "");
    const countsAsActivity =
        request.method !== "HEAD" &&
        (path === "/api/v1/me" ? request.headers.get("X-DMS-Session-Activity") === "1" : !path.includes("/scan-jobs/"));

    const pool = getDatabasePool();
    const membership = await pool.query<{
        tenant_id: string;
        is_admin: boolean;
        status: string;
        session_valid: boolean | null;
        session_not_before: string | null;
    }>(
        `select tu.tenant_id, tu.is_admin, tu.status, tu.session_not_before,
            case when tu.status = 'active' then
              filesvc.check_dms_session($3, tu.user_id, a.id, tu.session_not_before, $4 and not tu.is_admin)
            end as session_valid
     from filesvc.tenant_users tu
     join filesvc.tenants t on t.id = tu.tenant_id and t.status = 'active'
     join filesvc.applications a on a.tenant_id = tu.tenant_id and a.id = $2 and a.status = 'active'
     where tu.user_id = $1`,
        [userId, applicationId, sessionId, countsAsActivity],
    );
    const member = membership.rows[0];
    if (member?.status !== "active" || !member.session_valid) {
        sessionDenials.set(
            request,
            member?.status === "suspended" ? "account_suspended" : member?.status === "active" ? "session_expired" : "membership_denied",
        );
        return null;
    }
    if (member.is_admin) {
        // Neither a decoded client claim nor a still-unexpired JWT is sufficient:
        // the live session must retain its verified TOTP factor after IT resets.
        let mfaValid: boolean;
        try {
            const result = await pool.query<{ valid: boolean }>("select filesvc.check_dms_mfa_session($1, $2, $3) as valid", [
                sessionId,
                userId,
                applicationId,
            ]);
            mfaValid = result.rows[0]?.valid === true;
        } catch {
            throw new SecurityError("mfa_verification_unavailable", 503);
        }
        if (data?.claims?.aal !== "aal2" || !mfaValid) throw new SecurityError("mfa_required", 403);
        if (countsAsActivity) {
            const result = await pool.query<{ valid: boolean }>("select filesvc.check_dms_session($1, $2, $3, $4, true) as valid", [
                sessionId,
                userId,
                applicationId,
                member.session_not_before,
            ]);
            if (!result.rows[0]?.valid) {
                sessionDenials.set(request, "session_expired");
                return null;
            }
        }
    }
    const grants = await pool.query<DepartmentGrant>(
        `select d.id, d.code, d.name,
            case when $4::boolean then 'admin' else ur.role end as role
     from filesvc.departments d
     left join filesvc.user_department_roles ur
       on ur.tenant_id = d.tenant_id and ur.application_id = d.application_id
      and ur.department_id = d.id and ur.user_id = $3
     where d.tenant_id = $1 and d.application_id = $2 and d.status = 'active'
       and ($4::boolean or ur.user_id is not null)
     order by lower(d.name), d.id`,
        [member.tenant_id, applicationId, userId, member.is_admin],
    );
    return {
        keyId: "",
        tenantId: member.tenant_id,
        applicationId,
        scopes: member.is_admin ? ["files:read", "files:write", "departments:manage"] : ["files:read", "files:write"],
        departments: grants.rows,
        userId,
        isTenantAdmin: member.is_admin,
    };
}
