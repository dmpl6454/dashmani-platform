import useSWR from "swr";
import { apiFetch } from "@/lib/api";

export interface SocialAccountSummary {
  id: string;
  handle: string;
  displayName: string;
  status: string;
  profileUrl: string | null;
  followerCount: number | null;
  lastSyncedAt: string | null;
  platform: { name: string; slug: string };
}

export type Num = number | null;

export interface SocialAccountDetail {
  account: SocialAccountSummary & {
    followersRounded: boolean;
    syncSource: string | null;
    totalViews: Num;
    videoCount: Num;
    recentViews: Num;
    recentViewsCovered: Num;
    recentPostsSeen: Num;
    metricsFetchedAt: string | null;
    connectedSince: string;
  };
  projects: { id: string; name: string; status: string }[];
  growth: {
    days: number;
    followerChange: Num;
    snapshots: { date: string; followerCount: Num; followingCount: Num; postCount: Num; engagementRate: Num; totalViews: Num }[];
  };
  channels: {
    id: string;
    kind: string;
    name: string;
    username: string | null;
    followerCount: Num;
    postCount: Num;
    last28d: { views: Num; engagements: Num; profileViews: Num; reach: Num; reactions: Num };
    windows: Record<string, Record<string, Num>>;
    metricsFetchedAt: string | null;
    lastPostSyncAt: string | null;
    daily: { date: string; views: Num; reach: Num; engagements: Num; profileViews: Num; reactions: Num; follows: Num; unfollows: Num; saves: Num; shares: Num }[];
    demographics: {
      fetchedAt: string | null;
      country: { bucket: string; value: number }[];
      city: { bucket: string; value: number }[];
      age: { bucket: string; value: number }[];
      gender: { bucket: string; value: number }[];
    };
  }[];
  recentPosts: {
    id: string;
    permalink: string | null;
    caption: string | null;
    mediaType: string | null;
    postedAt: string | null;
    thumbnailUrl: string | null;
    views: Num; likes: Num; comments: Num; shares: Num; saves: Num; reach: Num;
    metricsStatus: string;
    metricsFetchedAt: string | null;
  }[];
  content: {
    total: number;
    byStatus: Record<string, number>;
    posts: {
      id: string; title: string; status: string; format: string | null;
      scheduledAt: string | null; publishedAt: string | null; createdAt: string;
      thumbnailUrl: string | null; project: { id: string; name: string };
    }[];
  };
  campaignPosts: {
    id: string; status: string; format: string; permalink: string | null; postedAt: string | null; pricePaise: number;
    campaign: { id: string; name: string; brand: string; status: string; launchFrom: string | null; launchTo: string | null };
  }[];
  links: {
    total: number;
    items: {
      id: string; url: string | null; platform: string; description: string | null;
      postedOn: string; postedAt: string; scheduledFor: string | null;
      views: Num; likes: Num; comments: Num; shares: Num; metricsAt: string | null;
    }[];
  };
}

export function useClientSocialAccounts() {
  return useSWR<SocialAccountSummary[]>(
    "/client/social-accounts",
    async (url: string) => (await apiFetch<SocialAccountSummary[]>(url)).data,
    { revalidateOnFocus: false, dedupingInterval: 120_000 }
  );
}

export function useClientSocialAccount(id: string | undefined) {
  return useSWR<SocialAccountDetail>(
    id ? `/client/social-accounts/${id}` : null,
    async (url: string) => (await apiFetch<SocialAccountDetail>(url)).data,
    { revalidateOnFocus: false }
  );
}
