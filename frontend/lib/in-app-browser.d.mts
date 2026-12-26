export function isInAppBrowser(ua: unknown): boolean;
export function inAppPlatform(ua: unknown): 'ios' | 'android' | 'other';
export function loginShareUrl(href: string): string;
export function androidChromeIntent(shareUrl: string): string;
