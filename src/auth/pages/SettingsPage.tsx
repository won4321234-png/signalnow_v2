import {
  Bell, ChevronRight, Globe, Info, LogOut, MapPin, Moon, Palette, Shield,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { useTheme } from "@/components/theme-provider";
import { cn } from "@/lib/utils";
import { LegalLinks } from "@/pages/LegalPages";
import { useAuth } from "@/auth/hooks/useAuth";

interface SettingsPageProps { onBack: () => void; }

export function SettingsPage({ onBack }: SettingsPageProps) {
  const { logout } = useAuth();
  const { theme, setTheme } = useTheme();
  return (
    <div className="mx-auto w-full max-w-2xl px-4 pb-24 pt-4 sm:px-6">
      <button type="button" onClick={onBack} className="mb-4 flex items-center gap-1 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"><ChevronRight className="size-4 rotate-180" />마이페이지</button>
      <h1 className="mb-6 text-xl font-bold tracking-tight">설정</h1>
      <SettingsSection title="알림" icon={Bell}>
        <SettingsRow label="신호 변경 알림" description="즐겨찾기 교차로의 신호가 변경되면 알림을 받습니다."><Switch defaultChecked /></SettingsRow>
        <Separator />
        <SettingsRow label="출발 알림" description="예약된 출발 시간 10분 전에 알림을 받습니다."><Switch /></SettingsRow>
      </SettingsSection>
      <SettingsSection title="언어" icon={Globe}>
        <SettingsRow label="표시 언어" description="한국어"><ChevronRight className="size-5 text-muted-foreground" /></SettingsRow>
        <Separator />
        <SettingsRow label="음성 안내 언어" description="한국어"><ChevronRight className="size-5 text-muted-foreground" /></SettingsRow>
      </SettingsSection>
      <SettingsSection title="기본 모드" icon={MapPin}>
        <SettingsRow label="기본 보기 모드" description="앱 시작 시 기본으로 표시되는 모드입니다."><div className="flex gap-2"><Button variant="outline" size="sm" className="rounded-full">운전자</Button><Button variant="ghost" size="sm" className="rounded-full">보행자</Button></div></SettingsRow>
      </SettingsSection>
      <SettingsSection title="테마" icon={Palette}>
        <SettingsRow label="화면 테마" description="주변 밝기에 맞춰 화면을 설정하세요."><div className="flex gap-2"><Button variant={theme === "light" ? "outline" : "ghost"} size="sm" className="rounded-full gap-1.5" onClick={() => setTheme("light")}>라이트</Button><Button variant={theme === "dark" ? "outline" : "ghost"} size="sm" className="rounded-full gap-1.5" onClick={() => setTheme("dark")}><Moon className="size-3.5" />다크</Button></div></SettingsRow>
      </SettingsSection>
      <SettingsSection title="개인정보" icon={Shield}>
        <SettingsRow label="위치 정보" description="현재 위치를 바탕으로 주변 교차로를 안내합니다."><Switch defaultChecked /></SettingsRow>
        <Separator />
        <SettingsRow label="검색 기록 저장" description="최근 확인한 교차로를 기기에 저장합니다."><Switch defaultChecked /></SettingsRow>
      </SettingsSection>
      <SettingsSection title="서비스 안내 & 안전 수칙" icon={Info}>
        <div className="space-y-3 text-sm leading-6 text-muted-foreground">
          <div><p className="font-semibold text-foreground">주요 기능</p><ol className="mt-1 list-decimal space-y-1 pl-5"><li>전방 1·2·3순위 교차로 실시간 신호 카운트다운</li><li>사고다발구역 자동 경고 및 음성 브리핑</li><li>횡단보도 보행 신호 안내</li></ol></div>
          <div><p className="font-semibold text-foreground">데이터 제공 범위</p><p>지자체 실시간 신호제어기 연동 지역(울산 등)에서 실시간 잔여시간을 제공하며, 미연동 지역에서는 속도·경로·사고다발구역 안전 안내를 지원합니다.</p></div>
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 text-foreground"><p className="font-semibold">안전 및 이용 고지</p><p className="mt-1">본 서비스는 공공데이터 기반 보조 안내 도구이며, 통신 지연이나 현장 제어에 따라 실제 신호와 차이가 있을 수 있습니다. 반드시 현장 신호등과 교통법규를 최우선으로 준수하세요.</p></div>
        </div>
      </SettingsSection>
      <SettingsSection title="서비스 정보" icon={Info}>
        <SettingsRow label="서비스" description="SignalNow · 실시간 교통신호" ><span className="text-xs text-muted-foreground">v1.0.0</span></SettingsRow>
        <Separator />
        <SettingsRow label="안전 안내" description="운전 중에는 화면을 조작하지 말고 음성 안내를 활용하세요." ><Shield className="size-5 text-muted-foreground" /></SettingsRow>
      </SettingsSection>
      <div className="mt-6"><LegalLinks className="mb-5" /><Button variant="outline" className="w-full gap-2 rounded-xl text-destructive hover:text-destructive" onClick={() => { void logout; onBack(); }}><LogOut className="size-4" />로그아웃</Button></div>
    </div>
  );
}
function SettingsSection({ title, icon: Icon, children }: { title: string; icon: typeof Bell; children: React.ReactNode }) {
  return <Card className="mb-4 overflow-hidden"><CardHeader className="flex flex-row items-center gap-2.5 pb-3"><Icon className="size-4 text-muted-foreground" /><CardTitle className="text-sm font-semibold">{title}</CardTitle></CardHeader><CardContent className="px-6 pb-4 pt-0">{children}</CardContent></Card>;
}
function SettingsRow({ label, description, children, destructive }: { label: string; description?: string; children: React.ReactNode; destructive?: boolean }) {
  return <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0"><div className="min-w-0 flex-1"><p className={cn("text-sm font-medium", destructive ? "text-destructive" : "text-foreground")}>{label}</p>{description && <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>}</div><div className="flex shrink-0 items-center">{children}</div></div>;
}
