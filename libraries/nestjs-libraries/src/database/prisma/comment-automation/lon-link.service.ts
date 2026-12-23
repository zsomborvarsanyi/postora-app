import { Injectable } from '@nestjs/common';

// Thin, server-side-only proxy to LON's own link-generation API
// (backend/postora-link-options.php / backend/postora-generate-link.php).
// Called from the authenticated rule-CRUD controller when someone is filling
// in a rule (the link is then plain text in a reply field), and from the live
// comment-reply pipeline for rules that use the {{lon_link}} placeholder -
// there always with a timeout and the rule's stored fallback, so a reply
// never depends on LON's uptime.
export type LonLinkOptions = {
  landingPages: { slug: string; label: string }[];
  products: { sku: string; name: string; brand: string }[];
  sponsors: { id: number; name: string; amway?: boolean; zinzino?: boolean }[];
};

export type GenerateLonLinkParams = {
  type: 'landing' | 'purchase' | 'message';
  landingSlug?: string;
  productSku?: string;
  distributorId?: number;
  source?: string;
  medium?: string;
  content?: string;
  campaign?: string;
  label?: string;
};

// One matched comment, reported to LON's CRM as an interested lead (backend/postora-komment-lead.php).
// LON dedups on platform + commentId, so sending the same comment twice is harmless.
export type LonCommentLeadParams = {
  platform: string;
  commentId: string;
  commenterId: string;
  commenterName?: string;
  commenterUsername?: string;
  commentText: string;
  keyword: string;
  ruleId: string;
  landingSlug?: string;
  productSku?: string;
  postId?: string;
  // the video-beadas submission the post belongs to (settings.beadas.csoport): one video across platforms
  csoport?: string;
  providerPostId?: string;
  postUrl?: string;
  dmStatus: 'sent' | 'failed' | 'none';
  happenedAt: string;
};

@Injectable()
export class LonLinkService {
  private get baseUrl() {
    return (process.env.LON_API_BASE_URL || '').replace(/\/+$/, '');
  }

  async getOptions(): Promise<LonLinkOptions> {
    const response = await fetch(`${this.baseUrl}/backend/postora-link-options.php`, {
      headers: { 'X-Api-Key': process.env.LON_API_KEY || '' },
    });
    const data = await response.json();

    if (!response.ok || !data?.ok) {
      throw new Error(data?.error || 'lon_options_request_failed');
    }

    return {
      landingPages: data.landingPages || [],
      products: data.products || [],
      sponsors: data.sponsors || [],
    };
  }

  // "message" returns the whole DM text (landing + purchase link + checkout steps)
  // next to shortUrl; the wording lives on LON (includes/link_uzenet.php).
  async generateLink(
    params: GenerateLonLinkParams,
    timeoutMs?: number
  ): Promise<{ shortUrl: string; message?: string }> {
    const response = await fetch(`${this.baseUrl}/backend/postora-generate-link.php`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': process.env.LON_API_KEY || '',
      },
      body: JSON.stringify(params),
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    const data = await response.json();

    if (!response.ok || !data?.ok) {
      throw new Error(data?.error || 'lon_generate_link_request_failed');
    }

    return { shortUrl: data.short_url, message: data.message };
  }

  async sendCommentLead(params: LonCommentLeadParams, timeoutMs?: number): Promise<void> {
    const response = await fetch(`${this.baseUrl}/backend/postora-komment-lead.php`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': process.env.LON_API_KEY || '',
      },
      body: JSON.stringify(params),
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    const data = await response.json();

    if (!response.ok || !data?.ok) {
      throw new Error(data?.error || 'lon_comment_lead_request_failed');
    }
  }
}
