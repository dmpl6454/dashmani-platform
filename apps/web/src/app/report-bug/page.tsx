import type { Metadata } from "next";
import { Suspense } from "react";
import BugReportForm from "@/components/BugReportForm";

export const metadata: Metadata = {
  title: "Report a problem · Digital Sukoon",
  description: "Something not working on digitalsukoon.com or one of our portals? Tell us and our team will look at it.",
  alternates: { canonical: "/report-bug" },
};

export default function ReportBugPage() {
  return (
    <Suspense fallback={<main className="rb-page"><div className="rb-wrap"><h1 className="rb-h1">Report a problem.</h1></div></main>}>
      <BugReportForm />
    </Suspense>
  );
}
