import { StrictMode, useState } from "react"
import { createRoot } from "react-dom/client"

import "./index.css"
import App from "./App.tsx"
import { ThemeProvider } from "@/components/theme-provider.tsx"
import { IntersectionGroundTruthEditorV2WithPreview } from "@/pages/IntersectionGroundTruthEditorV2WithPreview"
import { SignalNavigationPage } from "@/pages/SignalNavigationPage"
import { LegalPages } from "@/pages/LegalPages"

function AdminEditorGate() {
  const [token, setToken] = useState(() => window.sessionStorage.getItem("signalnow-admin-token") ?? "");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const verify = async () => {
    const candidate = token.trim();
    if (!candidate || checking) return;
    setChecking(true); setError("");
    try {
      const response = await fetch("/api/admin/auth", { method: "POST", headers: { "X-Admin-Token": candidate }, cache: "no-store" });
      if (!response.ok) throw new Error(response.status === 503 ? "서버에 SIGNALNOW_ADMIN_TOKEN 환경 변수가 설정되지 않았습니다." : "관리자 토큰이 올바르지 않습니다.");
      window.sessionStorage.setItem("signalnow-admin-token", candidate);
      setToken(candidate);
      setError("");
      setAuthorized(true);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "관리자 인증에 실패했습니다."); }
    finally { setChecking(false); }
  };
  const [authorized, setAuthorized] = useState(false);
  if (authorized) return <IntersectionGroundTruthEditorV2WithPreview />;
  return <main className="flex min-h-svh items-center justify-center bg-slate-950 p-5 text-white"><form className="w-full max-w-sm space-y-4 rounded-2xl border border-slate-700 bg-slate-900 p-6 shadow-2xl" onSubmit={(event) => { event.preventDefault(); void verify(); }}><div><h1 className="text-xl font-black">SignalNow 관리자 인증</h1><p className="mt-2 text-sm leading-relaxed text-slate-400">Ground Truth 편집은 승인된 관리자 토큰이 필요합니다.</p></div><label className="block text-xs font-bold text-slate-300">관리자 토큰<input type="password" autoComplete="current-password" value={token} onChange={(event) => setToken(event.target.value)} className="mt-2 w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-3 text-sm text-white outline-none focus:border-blue-400" /></label>{error && <p role="alert" className="text-xs font-semibold text-rose-300">{error}</p>}<button type="submit" disabled={checking || !token.trim()} className="h-12 w-full rounded-xl bg-white text-sm font-black text-slate-950 disabled:opacity-50">{checking ? "인증 중…" : "관리자 페이지 접속"}</button></form></main>;
}

function Root() {
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  if (path === "/terms") return <LegalPages kind="terms" />;
  if (path === "/privacy") return <LegalPages kind="privacy" />;
  if (path === "/location-terms") return <LegalPages kind="location-terms" />;
  if (path === "/admin/intersections" || path === "/intersection-editor") return <AdminEditorGate />;
  if (path === "/navigation" || path === "/signal-navigation") return <SignalNavigationPage />;
  return <App />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider>
      <Root />
    </ThemeProvider>
  </StrictMode>
)
