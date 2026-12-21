import type { NextConfig } from 'next';

// 衛生のための設定 (守りの境界ではない)。
// - X-Powered-By を出さない (Vercel の本番ではもともと出ていないが、ほかの場所で動かす人のため)。
// - nosniff: 応答の content-type はすでに正しい (JSON と 1 枚の HTML) が、将来 content-type が欠けたときに、
//   ブラウザが中身を推測して別の種類 (HTML など) として読むのを止める。
const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{ source: '/:path*', headers: [{ key: 'X-Content-Type-Options', value: 'nosniff' }] }];
  },
};

export default nextConfig;
