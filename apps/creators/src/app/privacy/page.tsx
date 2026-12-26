"use client";
import Link from "next/link";
import { LegalPage } from "@/components/site-shell";

// Privacy policy for the creator portal. Linked from sign-up and listed as the Meta app's
// privacy policy URL for the creator connect flow, so it names exactly what we read from Meta.
// 27 December 2026 (written 17 December): typical views shown to brands (worked out partly from
// figures only the creator sees in their insights), the numbers of booked posts, bank / UPI details
// and payout records.

/** Bump whenever the policy's wording changes. */
const UPDATED = "27 December 2026";

export default function PrivacyPage() {
  return (
    <LegalPage kicker="Privacy" title="Privacy policy" updated={UPDATED}>
      <p>
        This policy explains what Digital Sukoon Private Limited (“Digital Sukoon”, “we”, “us”) collects when you use Digital Sukoon
        Creators at creators.digitalsukoon.com, why, how long we keep it, and how to delete it. Questions or requests:{" "}
        <a href="mailto:creators@digitalsukoon.com">creators@digitalsukoon.com</a>.
      </p>

      <h2>What we store</h2>
      <h3>Your account</h3>
      <ul>
        <li>Your name, email address, country and (if you give it) phone number.</li>
        <li>Your password, stored only as a one-way hash — we can&apos;t read it. If you sign in with Google, we receive your name and verified email from Google, nothing else.</li>
        <li>When you accepted the creator terms and confirmed you are 18 or older, and your account&apos;s review status and any note our team wrote about it.</li>
        <li>To pay you: your GSTIN or PAN and the name on it, and the bank account or UPI id you give us. These are <strong>stored encrypted</strong> and used only to pay you and for the tax filings on those payments. Only our team that makes payments can see them in full; our accountants also see your GSTIN or PAN (and the name on it) for our tax filings.</li>
        <li>A record of each payment we make to you: the posts it covers, the amounts, GST and TDS, the GSTIN or PAN it was paid against, and where we sent the money.</li>
      </ul>
      <h3>From Facebook and Instagram (Meta)</h3>
      <ul>
        <li>Your Facebook user ID and name, which permissions you granted, and when the access expires.</li>
        <li>The access tokens Meta issues for your account and your Pages. These are <strong>stored encrypted</strong> and are never shown to anyone, including our staff.</li>
        <li>For each Page and Instagram professional account you choose to share: its ID, name, username, profile picture, follower and post counts, your role on the Page, whether we can publish to it, and its recent insights (such as views and engagement over 28 days).</li>
        <li>How your recent posts perform — views, likes and the number of comments — including figures only you can see in your insights (for example views), and the same numbers for the posts brands book through us.</li>
      </ul>
      <p>
        We do <strong>not</strong> read your personal Facebook profile, friends list, private messages, comments, ad accounts or payment
        methods. We don&apos;t ask Meta for permission to do any of those things.
      </p>
      <h3>Pages you add by link (Instagram, YouTube, X)</h3>
      <ul>
        <li>The page&apos;s link and name, the code you put in its bio to show it&apos;s yours, and when we checked it.</li>
        <li>
          For Instagram and YouTube pages: the public numbers of the page and its recent posts (followers, views, likes and the number of
          comments), which we read from Instagram&apos;s and YouTube&apos;s public data while the page is on your account. The numbers of a
          YouTube video a brand booked are read for about two weeks after it went up, even if you remove the page.
        </li>
      </ul>
      <h3>Technical data</h3>
      <p>
        Our servers keep short-lived logs of requests (time, IP address, the page asked for) to keep the service secure and working.
        The portal stores your sign-in session in your browser&apos;s local storage; we don&apos;t use advertising cookies or trackers.
      </p>

      <h2>Why we use it</h2>
      <ul>
        <li>To run your account: signing in, confirming your email, password resets and messages about your account.</li>
        <li>To review your profile: checking that the pages are yours, active, and that we can publish to them, and how their recent posts perform.</li>
        <li>To offer your pages to brands: showing a page&apos;s name, picture, public statistics, its views and engagement rate over the last 28 days, and a typical-views figure (worked out from how your recent posts perform) to brands considering a booking.</li>
        <li>To publish the campaigns you accept, report how they performed, and pay you.</li>
        <li>To prevent fraud and keep the service secure, and to meet legal obligations such as tax and accounting records.</li>
      </ul>
      <p>We don&apos;t sell your data, and we don&apos;t use your Meta data to advertise to you.</p>

      <h2>Who sees it</h2>
      <p>
        Our team, to review and support your account. Brands see only what is needed to choose a booking (page name, picture, public
        statistics, your page&apos;s views and engagement rate over the last 28 days, a typical-views figure for your page, the languages
        you set for it, and the booking price our team agrees with them) — never your asking price. If you decline a booking, the brand
        sees the reason you give. We read how your page and posts perform, including figures only you
        can see in your insights (for example views), and show brands those 28-day figures, a typical-views figure for your page and the
        numbers of the posts they book. Your full bank or UPI details are seen only by our team that makes payments. Our accountants see
        your GSTIN or PAN and the payments we made to you, including a masked form of where each one went (such as the last four
        digits), for our tax filings. We use service providers to host the service and send email, under agreements that let them use the data
        only for us. We share data with authorities only when the law requires it.
      </p>

      <h2>How long we keep it</h2>
      <ul>
        <li><strong>While your account is open</strong>, we keep your account and page data so the service works.</li>
        <li>
          <strong>Meta access tokens</strong> are deleted straight away — and we stop reading the pages you connected through Facebook — when you disconnect Facebook in
          the portal, remove “Post Automation 2” on Facebook, close your account, or send us a data-deletion request through Meta.
        </li>
        <li>
          <strong>Page details and insights</strong> (page names, pictures, follower counts, 28-day figures and typical views) are deleted 30 days
          after a page is disconnected or removed on the Pages screen, your Facebook connection is removed (in the portal or by removing our
          app on Facebook), or your account is closed. A page that was added to a campaign keeps its details (name, picture, follower and
          post counts, last 28-day figures and your prices) with that campaign&apos;s record, and so does the Facebook account it came
          through (your Facebook user ID and name, never a token). Its typical views are still deleted, but a booking keeps the views
          figure the brand was shown when it booked. A data-deletion request through Meta deletes at once the details, insights and
          typical views of the pages you connected through Facebook, and the views figures kept with bookings; a campaign&apos;s record
          keeps the page&apos;s name and handle as the brand booked it, and our price list keeps the last price set for the page.
        </li>
        <li>
          <strong>When you close your account</strong>, we keep a basic record of it — your name, email address, country and the history of
          our reviews — so nobody can reuse your email address to sign up as you. We also keep any GSTIN or PAN you gave us. Email{" "}
          <a href="mailto:creators@digitalsukoon.com">creators@digitalsukoon.com</a> to have that record erased. If we still owe you for a
          post, or a post you accepted may still go live, we also keep the bank or UPI details you gave us until that is settled, then
          delete them. The record of each payment,
          including where we sent it, stays as described below.
        </li>
        <li>
          Records of any bookings and payments are kept for as long as tax and accounting law requires, then deleted. This includes the
          records of each payment we make to you and the numbers of the posts brands booked, which stay part of the campaign&apos;s record
          after a page is disconnected. A data-deletion request through Meta removes the numbers we read through your login.
        </li>
        <li>Email links (confirmation and password reset) expire after 7 days and 24 hours respectively, and work only once.</li>
      </ul>

      <h2>Deleting your data</h2>
      <p>You can delete your data in any of these ways:</p>
      <ul>
        <li>Disconnect Facebook, or remove a page you added by link, on the <Link href="/connect">Pages</Link> screen, or close your account in <Link href="/settings">Settings</Link>.</li>
        <li>
          Remove “Post Automation 2” from your Facebook account (Facebook → Settings → Business integrations). Meta tells us, and we
          delete the data we hold from that connection as described above — at once if you also ask Facebook to request deletion.
        </li>
        <li>Email <a href="mailto:creators@digitalsukoon.com">creators@digitalsukoon.com</a> from the address on your account — including to erase the record of a closed account.</li>
      </ul>
      <p>See <Link href="/data-deletion">data deletion</Link> for details and to check the status of a request.</p>

      <h2>Your rights</h2>
      <p>
        Depending on where you live, you may have the right to see the data we hold about you, correct it, delete it, object to how we
        use it, or take a copy with you. Write to us and we will reply within 30 days. You can also complain to your local data
        protection authority.
      </p>

      <h2>Security</h2>
      <p>
        Access tokens are encrypted at rest, passwords are hashed, all traffic is encrypted in transit, and staff access is limited to
        the people who need it.
      </p>

      <h2>Changes</h2>
      <p>If we change this policy we will update the date at the top and tell you by email about meaningful changes.</p>

      <h2>Contact</h2>
      <p>
        Digital Sukoon Private Limited, Mumbai, India — <a href="mailto:creators@digitalsukoon.com">creators@digitalsukoon.com</a>.
      </p>
    </LegalPage>
  );
}
