"use client";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Notice } from "./common";
import { AuthFrame } from "./auth-frame";
import { LoadingSkeleton } from "./loading";

export function AuthScreen({
    checking,
    onLogin,
    error,
    onSignOut,
}: {
    checking?: boolean;
    onLogin?: (email: string, password: string) => Promise<void>;
    error?: string;
    onSignOut?: () => void;
}) {
    const [show, setShow] = useState(false),
        [busy, setBusy] = useState(false);
    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy) return;
        const form = new FormData(event.currentTarget);
        const email = form.get("username");
        const password = form.get("password");
        if (typeof email !== "string" || typeof password !== "string") return;
        setBusy(true);
        try {
            await onLogin?.(email.trim(), password);
        } finally {
            setBusy(false);
        }
    }
    return (
        <AuthFrame title={checking ? "กำลังตรวจสอบการเข้าสู่ระบบ" : "เข้าสู่ระบบ"}>
                {checking ? (
                    <LoadingSkeleton layout="form" rows={2} label="กำลังตรวจสอบการเข้าสู่ระบบ…" />
                ) : (
                    <form onSubmit={(event) => void submit(event)}>
                        <label htmlFor="login-email">อีเมล</label>
                        <Input
                            id="login-email"
                            name="username"
                            type="email"
                            autoComplete="username"
                            placeholder="กรอกอีเมล"
                            required
                            disabled={busy}
                        />
                        <label htmlFor="login-password">รหัสผ่าน</label>
                        <div className="password-control">
                            <Input
                                id="login-password"
                                name="password"
                                type={show ? "text" : "password"}
                                autoComplete="current-password"
                                placeholder="กรอกรหัสผ่าน"
                                required
                                disabled={busy}
                            />
                            <button type="button" className="icon-button" aria-label={show ? "ซ่อนรหัสผ่าน" : "แสดงรหัสผ่าน"}
                                aria-pressed={show} onClick={() => setShow(!show)}>
                                {show ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                            </button>
                        </div>
                        {error && <Notice tone="danger">{error}</Notice>}
                        <Button type="submit" className="auth-submit" disabled={busy}>
                            {busy ? "กำลังเข้าสู่ระบบ…" : "เข้าสู่ระบบ"}
                        </Button>
                        <Link className="quiet" href="/forgot-password">
                            ลืมรหัสผ่าน?
                        </Link>
                        {onSignOut && (
                            <button className="secondary" type="button" onClick={onSignOut}>
                                ออกจากระบบบัญชีนี้
                            </button>
                        )}
                    </form>
                )}
        </AuthFrame>
    );
}
