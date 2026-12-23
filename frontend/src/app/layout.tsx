import type { Metadata } from "next";
import localFont from "next/font/local";
import { GlobalNav } from "@/components/GlobalNav";
import { ScoreIconSprite } from "@/components/ScoreBadges";
import { ImageFallbackHandler } from "@/src/app/image-fallback-handler";
import { readFrontendFeatures } from "@/lib/features";
import "@/src/styles/globals.css";

// Be Vietnam Pro: dấu thanh tiếng Việt được vẽ chủ đích thay vì chắp thêm, quan
// trọng với giao diện toàn tiếng Việt có nhiều tiêu đề nén chặt. Không phải
// variable font nên mỗi weight là một file — 900 là bắt buộc, thiếu nó thì
// numeral Top-10 và H1 hero bị trình duyệt tổng hợp faux-bold.
// Tự subset (scripts/subset-fonts.sh): mỗi weight một file chứa Latin, Latin
// Extended-A và đủ chữ Việt. Bản Google chia 3 file/weight và đặt đ ă ơ ư ĩ ũ
// trong latin-ext — file next/font không preload, nên các chữ này tới muộn và
// nháy font; 12 file ~100 KB thành 4 file ~75 KB, cả 4 đều preload.
const bodyFont = localFont({
  src: [
    { path: "../styles/fonts/BeVietnamPro-Regular.woff2", weight: "400", style: "normal" },
    { path: "../styles/fonts/BeVietnamPro-Medium.woff2", weight: "500", style: "normal" },
    { path: "../styles/fonts/BeVietnamPro-Bold.woff2", weight: "700", style: "normal" },
    { path: "../styles/fonts/BeVietnamPro-Black.woff2", weight: "900", style: "normal" }
  ],
  variable: "--font-bf",
  display: "swap"
});

// GlobalNav reads usePathname() to render the active tab correctly on first
// paint (no client-only flash). Every route already forces per-request
// rendering via connection(), so there's no static shell here for instant
// navigation to protect — this just opts the layout out of that validation.
export const instant = false;

export const viewport = { themeColor: "#000000" };

export const metadata: Metadata = {
  metadataBase: new URL("https://phim.bluesia.net"),
  title: "Blueflare",
  description: "Góc nhỏ của người đam mê phim",
  applicationName: "Blueflare",
  icons: {
    icon: "/favicon.ico",
    apple: "/apple-touch-icon.png"
  },
  manifest: "/manifest.webmanifest",
  // TMDB's notice, machine-readable only (no visible text). A page that sets `other` itself must repeat it.
  other: { attribution: "This website uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB." }
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const features = readFrontendFeatures();
  return (
    <html lang="vi" data-scroll-behavior="smooth" className={bodyFont.variable}>
      <body className="min-h-screen bg-deep-space text-chalk-white antialiased">
        <GlobalNav featureSearch={features.searchSuggest} featureLocalLibrary={features.localLibrary} />
        <ImageFallbackHandler />
        <main>{children}</main>
        <ScoreIconSprite />
      </body>
    </html>
  );
}
