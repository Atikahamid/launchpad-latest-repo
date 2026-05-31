import { fetchApi } from "@/lib/apiClient";

export interface ReferralStats {
  totalEarned: number;
  activeReferrals: number;
  commissionPaid: number;
  referralCode: string;
}

export const referralService = {
  async getStats(userId: string) {
    return fetchApi<{ success: boolean; data: ReferralStats }>(`/referral/stats/${userId}`);
  },

  async getLeaderboard() {
    return fetchApi<{ success: boolean; data: any[] }>(`/referral/leaderboard`);
  },

  async getEarningConfig() {
    return fetchApi<{ success: boolean; data: { commissionRate: number, tiers: any[] } }>('/referral/config');
  },

  async getReferralsList(userId: string) {
    return fetchApi<{ success: boolean; data: any[] }>(`/referral/list/${userId}`);
  },

  async acceptReferral(userId: string, referralCode: string) {
    return fetchApi<{ success: boolean; message: string }>('/referral/accept', {
      method: 'POST',
      body: JSON.stringify({ userId, referralCode })
    });
  }
};
