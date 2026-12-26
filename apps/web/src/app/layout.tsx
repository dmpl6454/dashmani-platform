import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";
import { WhatsAppSupport } from "@dashmani/shared/src/support/WhatsAppSupport";

// Self-hosted from ./fonts (next/font/local), not next/font/google, so the build never
// fetches from fonts.googleapis.com (a flaky fetch failed the 2026-11-02 deploy). Latin +
// latin-ext variable cut, same axes as Google serves — see apps/jobs/src/app/fonts/README.md.
const manrope = localFont({ src: "./fonts/manrope.woff2", variable: "--font-manrope", display: "swap", weight: "200 800" });

const SITE_URL = "https://digitalsukoon.com";
const DESCRIPTION =
  "Digital Sukoon is a media network and amplification company connecting brands, entertainment and culture with 400M+ audiences across Facebook, Instagram, YouTube and Snapchat.";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: "Digital Sukoon · We distribute attention",
  description: DESCRIPTION,
  alternates: { canonical: "/" },
  icons: { icon: [{ url: "/favicon.ico", sizes: "any" }, { url: "/icon.png", type: "image/png" }], apple: "/apple-touch-icon.png" },
  openGraph: {
    type: "website",
    url: SITE_URL,
    siteName: "Digital Sukoon",
    title: "Digital Sukoon · We distribute attention",
    description: DESCRIPTION,
    images: [{ url: "/logo.png", width: 512, height: 512, alt: "Digital Sukoon" }],
  },
  twitter: { card: "summary", title: "Digital Sukoon · We distribute attention", description: DESCRIPTION, images: ["/logo.png"] },
};

export const viewport: Viewport = { themeColor: "#000000", width: "device-width", initialScale: 1, viewportFit: "cover" };

const orgJsonLd = {
  "@context": "https://schema.org",
  "@type": "Organization",
  name: "Digital Sukoon",
  legalName: "Digital Sukoon Private Limited",
  url: SITE_URL,
  logo: `${SITE_URL}/logo.png`,
  email: "biz@digitalsukoon.com",
  telephone: "+91 60001 89766",
  address: {
    "@type": "PostalAddress",
    streetAddress: "701/702 Parinee I, Shah Industrial Estate, Off Veera Desai Rd, Andheri West",
    addressLocality: "Mumbai",
    postalCode: "400053",
    addressCountry: "IN",
  },
};

// OpenAI ads pixel (owner, 2026-11-26), pasted as OpenAI's setup code gives it. It loads
// bzrcdn.openai.com/sdk/oaiq.min.js asynchronously, so it never blocks the page.
const OPENAI_PIXEL_ID = "QMm1ECG8iPYXd3kaWcbEod";
const openAiPixel = `!function(w,d,s,u){if(w.oaiq)return;var q=function(){q.q.push(arguments)};q.q=[];w.oaiq=q;var j=d.createElement(s);j.async=1;j.src=u;var f=d.getElementsByTagName(s)[0];f.parentNode.insertBefore(j,f);}(window,document,"script","https://bzrcdn.openai.com/sdk/oaiq.min.js");oaiq("init",{pixelId:"${OPENAI_PIXEL_ID}",debug:false});`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={manrope.variable}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: openAiPixel }} />
      </head>
      <body>
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(orgJsonLd).replace(/</g, "\\u003c") }} />
        {children}
        {/* WhatsApp support + Report a problem on every domain and subdomain (2026-12-03). */}
        <WhatsAppSupport site="digitalsukoon.com" reportHref="/report-bug" offsetBottom={72} />
      </body>
    </html>
  );
}
