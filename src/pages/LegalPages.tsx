import { ArrowLeft, FileText, ShieldCheck, MapPin } from "lucide-react";

type LegalKind = "terms" | "privacy" | "location-terms";
const LEGAL = {
  terms: {
    title: "서비스 이용약관", icon: FileText, updated: "2026년 12월 17일",
    sections: [
      ["제1조 (목적)", "이 약관은 SignalNow(이하 “서비스”)가 제공하는 공공데이터 기반 교통신호·교차로·사고다발구역 및 보행 안전 보조 안내 서비스의 이용 조건과 운영자 및 이용자의 권리·의무를 정합니다."],
      ["제2조 (서비스의 내용)", "서비스는 이용자의 위치와 이동 방향을 바탕으로 전방 교차로 탐색, 제공 가능한 교통신호 잔여시간 표시, 경로·속도 기반 안내, 사고다발구역 알림 및 보행 관련 정보를 제공합니다. 제공 범위와 정확도는 지역별 데이터 연동 상태, 관계 기관 및 외부 제공자의 운영 상황에 따라 다를 수 있습니다."],
      ["제3조 (이용자의 의무)", "이용자는 서비스를 교통법규 준수와 안전 운전을 대체하는 수단으로 사용해서는 안 됩니다. 운전 중 화면을 조작하거나 서비스 표시만을 근거로 교차로에 진입해서는 안 되며, 현장 신호등·표지·경찰관의 지시와 교통법규를 항상 최우선으로 따라야 합니다."],
      ["제4조 (정확성 및 책임 제한)", "서비스는 공공데이터와 외부 통신망을 이용하는 보조 안내 도구입니다. 통신 지연·장애, 데이터 갱신 주기, 센서 오차, 현장 신호제어 변경 또는 외부 제공자 사정으로 표시 정보가 실제 상황과 다를 수 있습니다. 운영자는 법령상 허용되는 범위에서 이러한 사유로 발생한 안내의 지연·누락·오류에 대한 책임을 제한받을 수 있으며, 고의 또는 중대한 과실 등 강행법규상 책임은 제한되지 않습니다."],
      ["제5조 (서비스 변경 및 중단)", "운영자는 기능 개선, 점검, 보안, 관계 기관 데이터 제공 중단, 외부 서비스 장애 또는 불가항력 사유로 서비스의 전부 또는 일부를 변경·제한·중단할 수 있습니다. 가능한 경우 서비스 화면 또는 공지 등 합리적인 방법으로 안내합니다."],
      ["제6조 (지식재산권)", "서비스의 화면 구성, 소프트웨어 및 운영 콘텐츠에 관한 권리는 정당한 권리자에게 귀속됩니다. 공공데이터 및 외부 제공 데이터는 각 제공자의 이용 조건을 따릅니다."],
      ["제7조 (약관의 변경 및 준거법)", "운영자는 관련 법령을 위반하지 않는 범위에서 약관을 개정할 수 있으며, 변경 내용과 시행일을 서비스 내에 게시합니다. 이 약관은 대한민국 법령에 따라 해석·적용됩니다."],
      ["운영자 정보 및 문의", "운영자(사업자) 명칭, 대표자, 사업장 주소, 사업자등록번호 및 이용자 문의처는 정식 출시 전 운영 주체의 확정된 정보를 기재해야 합니다. 현재 저장소에서 확인 가능한 공식 운영자 정보가 없어 본 화면에는 미확정 상태로 표시합니다."]
    ]
  },
  privacy: {
    title: "개인정보처리방침", icon: ShieldCheck, updated: "2026년 12월 17일",
    sections: [
      ["1. 처리 원칙 및 운영자", "SignalNow는 서비스 제공에 필요한 정보만 처리하는 것을 원칙으로 합니다. 현재 구현에서 회원가입 없이 브라우저 위치 권한을 받아 주변 교차로 조회에 활용하며, 지역·화면 설정 일부는 이용자 기기의 localStorage에 저장됩니다. 개인정보처리자(운영자)의 법적 명칭과 연락처는 운영 주체 확정 후 반드시 이곳에 공개해야 합니다."],
      ["2. 처리하는 정보와 목적", "위치정보: 이용자가 브라우저에서 위치 권한을 허용한 경우 위도·경도, 정확도, 이동 방향 및 속도 정보를 전방 교차로 탐색과 지역 판별에 이용합니다. 서비스 이용 정보: 선택 지역·화면 모드 등 설정값을 기기에 저장할 수 있습니다. 접속·보안 정보: 호스팅, 네트워크 및 외부 데이터 제공 과정에서 IP 주소, 요청 시각, 접속 기록 등이 처리될 수 있으며 구체적인 로그 항목·보유기간은 각 인프라 제공자의 설정과 계약 확인이 필요합니다."],
      ["3. 위치정보 전송 및 외부 제공자", "교차로 탐색을 위해 위치 좌표가 SignalNow 서버의 위치 조회 기능으로 전송됩니다. 지역 판별 기능은 좌표를 카카오 로컬 좌표-행정구역 변환 서비스에 전달합니다. 교통정보 조회 과정에서는 관련 공공데이터 제공기관의 API가 호출됩니다. 외부 제공자에게 전달되는 항목, 처리 지역, 보유기간 및 국외 이전 여부는 각 제공자의 최신 약관·처리방침과 운영 설정에 따릅니다. 운영자가 이를 확인하고 고지하기 전에는 ‘비식별’ 또는 ‘제3자 제공 없음’으로 단정하지 않습니다."],
      ["4. 보유기간 및 파기", "브라우저 위치정보는 현재 화면의 위치 추적 및 조회에 사용되고, 위치 조회 요청에는 좌표가 포함됩니다. 지역 판별 서버는 좌표 기반 결과를 메모리 캐시에 최대 30분 동안 보관하는 구현이 확인됩니다. 따라서 서버에 위치정보가 전혀 저장되지 않거나 즉시 파기된다고 안내하지 않습니다. 접속 로그 및 외부 제공자 측 보유기간은 배포·계약 설정 확인 후 확정해 공개해야 합니다. 처리 목적이 달성되고 법령상 보존 의무가 없는 정보는 복구할 수 없는 방법으로 지체 없이 파기하도록 운영합니다."],
      ["5. 정보주체의 권리", "이용자는 관련 법령에 따라 개인정보 열람, 정정, 삭제, 처리정지 및 동의 철회 등을 요청할 수 있습니다. 브라우저 설정에서 위치 권한을 언제든 변경하거나 철회할 수 있으며, 기기 설정에서 서비스가 저장한 사이트 데이터를 삭제할 수 있습니다. 권리 행사를 위한 공식 접수처는 운영자 정보 확정 후 공개해야 합니다."],
      ["6. 안전성 확보조치", "운영자는 접근 통제, 인증정보 보호, 전송구간 암호화, 취약점 점검 및 접근기록 관리 등 개인정보 보호를 위한 조치를 적용·점검해야 합니다. 실제 적용 범위와 위탁 현황은 출시 전 운영 설정 및 계약을 기준으로 확정합니다."],
      ["7. 개인정보 보호 문의", "개인정보 보호책임자 성명·직책, 이메일, 전화번호 및 주소는 운영 주체의 공식 정보가 확인되지 않아 현재 미확정입니다. 정식 출시 전 실제 연락 가능한 개인정보 보호책임자와 민원 접수처를 반드시 기재해야 합니다."]
    ]
  },
  "location-terms": {
    title: "위치기반서비스 이용약관", icon: MapPin, updated: "2026년 12월 17일",
    sections: [
      ["제1조 (목적)", "이 약관은 SignalNow가 제공하는 위치기반서비스의 이용 조건과 위치정보의 처리에 관한 사항을 정합니다."],
      ["제2조 (서비스 및 위치정보 이용 목적)", "이용자가 위치정보 제공에 동의하고 기기 권한을 허용한 경우, 현재 위치·이동 방향·속도 등을 이용하여 전방 교차로를 탐색하고 해당 교차로의 교통신호 잔여시간 및 안전 안내 정보를 매칭하는 데 사용합니다. 행정구역 판별과 인근 교차로 조회에도 이용될 수 있습니다."],
      ["제3조 (위치정보의 수집 방법)", "웹 브라우저의 위치정보 기능을 통해 위치정보를 수집합니다. 위치정보는 이용자의 권한 허용이 있는 경우에만 수집되며, 브라우저 또는 운영체제 설정에서 권한을 철회할 수 있습니다."],
      ["제4조 (이용·제공 및 보유)", "위치정보는 교차로 탐색 요청을 위해 서비스 서버로 전송될 수 있습니다. 지역 판별 기능의 서버 메모리 캐시는 좌표 기반 조회 결과를 최대 30분 보관하는 구현이 확인됩니다. 따라서 모든 위치정보가 실시간 메모리 처리 직후 즉시 파기되거나 서버에 일절 저장되지 않는다고 보장하지 않습니다. 그 밖의 서버·호스팅·외부 제공자 로그 보유기간은 운영 설정 확인 후 공개해야 합니다."],
      ["제5조 (이용자의 권리)", "이용자는 위치정보 수집·이용에 관한 동의를 철회하거나 브라우저 위치 권한을 변경할 수 있습니다. 법령에 따른 열람·정정·삭제 및 이의제기 요청은 위치정보사업자 또는 위치기반서비스사업자의 공식 접수처를 통해 처리합니다."],
      ["제6조 (서비스의 제한)", "GPS 오차, 통신 장애, 실내·지하 환경, 외부 지도 및 공공데이터 제공 상태에 따라 위치 기반 결과가 부정확하거나 제공되지 않을 수 있습니다. 위치 안내는 보조 수단이며 현장 교통 신호와 교통법규를 대체하지 않습니다."],
      ["위치정보관리책임자 및 사업자 정보", "위치정보관리책임자의 성명·직책·연락처, 위치기반서비스사업자의 법적 명칭 및 신고·등록 관련 정보는 현재 저장소에서 확인되지 않았습니다. 대한민국 위치정보법상 해당 사업자에게 적용되는 신고·등록, 약관 신고 및 책임자 지정 의무를 확인하고 실제 운영자 정보로 채운 뒤 서비스를 정식 출시해야 합니다."]
    ]
  }
} satisfies Record<LegalKind, { title: string; icon: typeof FileText; updated: string; sections: [string, string][] }>;

const LINKS = [
  { href: "/terms", label: "이용약관" },
  { href: "/privacy", label: "개인정보처리방침" },
  { href: "/location-terms", label: "위치기반서비스 약관" }
];

export function LegalLinks({ className = "" }: { className?: string }) {
  return <nav aria-label="법적 고지" className={`flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground ${className}`}>
    {LINKS.map((link, index) => <span key={link.href} className="inline-flex items-center gap-2"><a className="underline-offset-2 hover:text-foreground hover:underline" href={link.href}>{link.label}</a>{index < LINKS.length - 1 && <span aria-hidden="true">·</span>}</span>)}
  </nav>;
}

export function LegalPages({ kind }: { kind: LegalKind }) {
  const page = LEGAL[kind];
  const Icon = page.icon;
  return <main className="min-h-[100dvh] bg-background px-4 pb-12 pt-[max(24px,env(safe-area-inset-top))] text-foreground">
    <article className="mx-auto w-full max-w-3xl">
      <a href="/" className="mb-7 inline-flex min-h-11 items-center gap-2 rounded-full px-3 text-sm font-semibold text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"><ArrowLeft className="size-4" />SignalNow로 돌아가기</a>
      <header className="mb-7 border-b border-border pb-6">
        <div className="mb-3 flex size-11 items-center justify-center rounded-2xl bg-primary/10 text-primary"><Icon className="size-5" /></div>
        <p className="text-xs font-semibold text-muted-foreground">SignalNow · 법적 고지</p>
        <h1 className="mt-2 text-2xl font-black tracking-tight sm:text-3xl">{page.title}</h1>
        <p className="mt-2 text-xs text-muted-foreground">시행·개정 기준일: {page.updated}</p>
      </header>
      <div className="space-y-7">
        {page.sections.map(([heading, body]) => <section key={heading}><h2 className="mb-2 text-base font-bold">{heading}</h2><p className="whitespace-pre-line text-sm leading-7 text-muted-foreground">{body}</p></section>)}
      </div>
      <div className="mt-10 rounded-2xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm leading-6 text-foreground">
        <strong>정식 출시 전 확인 필요</strong>
        <p className="mt-1 text-muted-foreground">운영자 법인·사업자 정보, 개인정보 및 위치정보 책임자 연락처, 위탁·제3자 제공 현황과 실제 보유기간을 확정해 이 문서에 반영해야 합니다. 법률 검토 없이 임의의 사업자 정보나 처리 사실을 기재하지 않았습니다.</p>
      </div>
      <footer className="mt-8 border-t border-border pt-5"><LegalLinks /></footer>
    </article>
  </main>;
}
