// LOGIN-IN-APP-BROWSER-1 (D-329). Every user agent below is copied verbatim
// from a public source, looked up on 2026-12-19:
//   MATOMO_APPS = https://raw.githubusercontent.com/matomo-org/device-detector/master/Tests/Parser/Client/fixtures/mobile_app.yml
//   MATOMO_PHONE = https://raw.githubusercontent.com/matomo-org/device-detector/master/Tests/fixtures/smartphone-{,1,2,3}.yml
//   MATOMO_BROWSER = https://raw.githubusercontent.com/matomo-org/device-detector/master/Tests/Parser/Client/fixtures/browser.yml
//   MDN_UA = https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/user-agent
export const IN_APP_UAS = {
  // MATOMO_APPS, 2026-12-19
  facebookIos: 'Mozilla/5 (iPhone; CPU iPhone OS 27 like Mac OS X) AppleWebKit/605 (KHTML, like Gecko) Mobile/24A437 Safari/604 [FBAN/FBIOS]',
  // MATOMO_APPS, 2026-12-19
  messengerAndroid: 'Mozilla/5.0 (Linux; Android 8.1.0; DUB-LX1 Build/HUAWEIDUB-LX1; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/83.0.4103.83 Mobile Safari/537.36 [FB_IAB/Orca-Android;FBAV/267.0.0.15.119;]',
  // MATOMO_APPS, 2026-12-19
  messengerIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 12_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/MessengerForiOS;FBDV/iPhone11,2;FBMD/iPhone;FBSN/iOS;FBSV/12.4.1;FBSS/3;FBID/phone;FBLC/de_DE;FBOP/5]',
  // MATOMO_APPS, 2026-12-19
  facebookLiteAndroid: 'Mozilla/5.0 (Linux; Android 9; SM-J415F Build/PPR1.180610.011; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/83.0.4103.101 Mobile Safari/537.36[FBAN/EMA;FBLC/ar_AR;FBAV/201.0.0.7.119;]',
  // MATOMO_APPS, 2026-12-19
  instagramAndroid: 'Mozilla/5.0 (Linux; Android 6.0.1; ASUS_Z011D Build/MMB29P; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/67.0.3396.87 Mobile Safari/537.36 Instagram 53.0.0.13.84 Android (23/6.0.1; 480dpi; 1080x1920; asus; ASUS_Z011D; ASUS_Z011; qcom; fr_FR; 116756948)',
  // MATOMO_APPS, 2026-12-19
  zaloAndroid: 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/97.0.4668.2 Mobile Safari/537.36 Zalo android/12100580',
  // MATOMO_APPS, 2026-12-19
  zaloIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Zalo iOS/448 ZaloTheme/light ZaloLanguage/en',
  // MATOMO_PHONE, 2026-12-19
  lineAndroid: 'Mozilla/5.0 Linux; Android 5.1; BQ-5052 Build/LMY47D AppleWebKit/537.36 KHTML, like Gecko Version/4.0 Chrome/39.0.0.0 Mobile Safari/537.36 Line/7.1.3/IAB',
  // MATOMO_APPS, 2026-12-19
  tiktokIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 12_5_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 musical_ly_21.0.0 JsSdk/2.0 NetType/WIFI Channel/App Store ByteLocale/ru Region/UA ByteFullLocale/ru-RU isDarkMode/0 WKWebView/1',
  // MATOMO_APPS, 2026-12-19 (TikTok regional build: only BytedanceWebview identifies it)
  tiktokTrillIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 BytedanceWebview/d8a21c6 trill_34.9.0 JsSdk/2.0 NetType/4G Channel/App Store ByteLocale/en Region/MY FalconTag/31CFA6E0-CAE5-4ECF-A13A-ADFCAFC2428F',
};

export const NORMAL_UAS = {
  // MDN_UA, 2026-12-19
  safariIphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
  // MATOMO_BROWSER, 2026-12-19
  chromeAndroid: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36',
};
