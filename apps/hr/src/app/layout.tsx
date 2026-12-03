import type { Metadata, Viewport } from "next";
import { HrAuthProvider } from "@/components/auth-provider";
import "./globals.css";
import { WebVitalsReporter } from "@/components/web-vitals";
import { WhatsAppSupport } from "@dashmani/shared/src/support/WhatsAppSupport";

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export const metadata: Metadata = {
  title: "Digital Sukoon - Employee Portal",
  description: "HR Employee Portal",
  icons: { icon: "/favicon.png", apple: "/apple-touch-icon.png" },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        {/* The body font, fetched alongside the CSS instead of after it (self-hosted, public/fonts). */}
        <link rel="preload" href="/fonts/plus-jakarta-sans-normal-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
      </head>
      <body className="font-sans antialiased">
        <WebVitalsReporter />
        <HrAuthProvider>
          {children}
        </HrAuthProvider>
        {/* WhatsApp support + Report a problem on every domain and subdomain (2026-12-03). */}
        <WhatsAppSupport site="the HR portal" />
      </body>
    </html>
  );
}
