import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Turbopack dev server config (required by Next.js 16+)
  turbopack: {},

  // Webpack (production build) — alias canvas to false for pdfjs-dist
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve.alias.canvas = false;
    }
    return config;
  },

  // Enable gzip compression for all responses
  compress: true,

  // Tree-shake heavy client-side libraries
  experimental: {
    // Abstract/final paper uploads allow PDFs up to 20 MB. Keep proxy body cloning
    // above that limit so multipart boundaries are not truncated in dev/proxy.
    proxyClientMaxBodySize: "25mb",
    optimizePackageImports: [
      "lucide-react",
      "framer-motion",
      "recharts",
      "react-icons",
      "clsx",
      "tailwind-merge",
      "date-fns",
    ],
  },

  // Cache & Security headers for Best Practices, SEO & Performance
  async headers() {
    return [
      {
        source: "/_next/static/(.*)",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      {
        source: "/:all*(jpg|jpeg|png|gif|svg|webp|ico|woff|woff2|ttf|otf|eot)",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      {
        // Global Security & Best Practices headers for all routes
        source: "/:path*",
        headers: [
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "X-Frame-Options",
            value: "SAMEORIGIN",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000; includeSubDomains; preload",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
          {
            key: "Cross-Origin-Opener-Policy",
            value: "same-origin-allow-popups",
          },
        ],
      },
      {
        // ─── CRITICAL: Never cache any /api/* route ───────────────────────────
        // Without this, Cloudflare caches user-specific API responses and serves
        // one user's profile/feed/onboarding data to a completely different user.
        source: "/api/:path*",
        headers: [
          { key: "Cache-Control", value: "no-store, no-cache, must-revalidate, private" },
          { key: "CDN-Cache-Control", value: "no-store" },
          { key: "Cloudflare-CDN-Cache-Control", value: "no-store" },
          { key: "Surrogate-Control", value: "no-store" },
          { key: "Pragma", value: "no-cache" },
        ],
      },
      {
        // These pages render authenticated identity/profile data. This rule is
        // applies regardless of any edge cache configuration.
        source: "/dashboard/:path*",
        headers: [
          { key: "Cache-Control", value: "no-store, no-cache, must-revalidate, private" },
          { key: "CDN-Cache-Control", value: "no-store" },
          { key: "Cloudflare-CDN-Cache-Control", value: "no-store" },
          { key: "Surrogate-Control", value: "no-store" },
          { key: "Pragma", value: "no-cache" },
        ],
      },
      {
        source: "/energclub/dashboard/:path*",
        headers: [
          { key: "Cache-Control", value: "no-store, no-cache, must-revalidate, private" },
          { key: "CDN-Cache-Control", value: "no-store" },
          { key: "Cloudflare-CDN-Cache-Control", value: "no-store" },
          { key: "Surrogate-Control", value: "no-store" },
          { key: "Pragma", value: "no-cache" },
        ],
      },
      {
        source: "/onboarding/:path*",
        headers: [
          { key: "Cache-Control", value: "no-store, no-cache, must-revalidate, private" },
          { key: "CDN-Cache-Control", value: "no-store" },
          { key: "Cloudflare-CDN-Cache-Control", value: "no-store" },
          { key: "Surrogate-Control", value: "no-store" },
          { key: "Pragma", value: "no-cache" },
        ],
      },
      {
        source: "/:privatePage(auth|verify-access|membership-access)/:path*",
        headers: [
          { key: "Cache-Control", value: "private, no-store, no-cache, max-age=0, must-revalidate" },
          { key: "CDN-Cache-Control", value: "no-store" },
          { key: "Cloudflare-CDN-Cache-Control", value: "no-store" },
          { key: "Surrogate-Control", value: "no-store" },
        ],
      },
      {
        // Resource Hub ordering is calculated from live CMS records. Do not let
        // an intermediary cache keep serving an older rendered issue sequence.
        source: "/resource-hub",
        headers: [
          {
            key: "Cache-Control",
            value: "private, no-store, max-age=0, must-revalidate",
          },
        ],
      },
    ];
  },

  // PostHog & Tender API reverse proxies
  async rewrites() {
    return [
      {
        source: "/api/tender-backend/:path*",
        destination: `${process.env.TENDER_API_INTERNAL_URL || "http://127.0.0.1:8000"}/api/v1/:path*`,
      },
      {
        source: "/ingest/static/:path*",
        destination: "https://us-assets.i.posthog.com/static/:path*",
      },
      {
        source: "/ingest/array/:path*",
        destination: "https://us-assets.i.posthog.com/array/:path*",
      },
      {
        source: "/ingest/:path*",
        destination: "https://us.i.posthog.com/:path*",
      },
    ];
  },

  // This is required to support PostHog trailing slash API requests
  skipTrailingSlashRedirect: true,

  async redirects() {
    return [
      {
        source: "/news",
        destination: "/",
        permanent: false,
      },
      {
        source: "/:path*",
        has: [
          {
            type: "host",
            value: "energdive.com",
          },
        ],
        destination: "https://www.energdive.com/:path*",
        statusCode: 301,
      },
      {
        source: '/login',
        destination: '/auth',
        permanent: true,
      },
      {
        source: '/author',
        destination: '/authors',
        permanent: true,
      },
      {
        source: '/advertise',
        destination: '/advertise-with-us',
        permanent: true,
      },
      {
        source: '/news/delhi-announces-new-ev-policy-to-curb-pollution-expand-charging-network-1',
        destination: '/news/delhi-announces-new-ev-policy-to-curb-pollution-expand-charging-network',
        permanent: true,
      },
      {
        source: '/news/govt-steps-up-ev-charging-rollout-with-tighter-battery-standards-r-and-d-push-1',
        destination: '/news/govt-steps-up-ev-charging-rollout-with-tighter-battery-standards-r-and-d-push',
        permanent: true,
      },
      // Redirect old singular /interview routes to plural /interviews
      {
        source: '/interview',
        destination: '/interviews',
        permanent: true,
      },
      {
        source: '/interview/:slug',
        destination: '/interviews/:slug',
        permanent: true,
      },
      // Redirect old paper submission route to abstract submission route
      {
        source: '/knowledge-base/submit/paper',
        destination: '/knowledge-base/submit/abstract',
        permanent: true,
      },
      // Redirect non-hyphenated indias slug to correct india-s slug
      {
        source: '/opinion/from-megawatts-to-mindsets-indias-energy-transition-and-the-road-ahead',
        destination: '/opinion/from-megawatts-to-mindsets-india-s-energy-transition-and-the-road-ahead',
        permanent: true,
      },
      // Redirect old /energjob routes to new /energyjobs routes
      {
        source: '/energjob',
        destination: '/energyjobs',
        permanent: true,
      },
      {
        source: '/energjob/jobs',
        destination: '/energyjobs',
        permanent: true,
      },
      {
        source: '/energjob/jobs/:slug',
        destination: '/energyjobs/:slug',
        permanent: true,
      },
      {
        source: '/energjob/applications/:token',
        destination: '/energyjobs/applications/:token',
        permanent: true,
      },
    ];
  },

  images: {
    // SVG support
    dangerouslyAllowSVG: true,
    contentDispositionType: "attachment",
    contentSecurityPolicy:
      "default-src 'self'; script-src 'none'; sandbox;",

    formats: ["image/avif", "image/webp"],
    deviceSizes: [360, 414, 640, 768, 828, 1024, 1200, 1440],
    imageSizes: [16, 32, 48, 64, 96, 112, 128, 160, 192, 256, 320, 384, 512],

    // Allowed external image sources
    remotePatterns: [
      {
        protocol: "https",
        hostname: "images.unsplash.com",
        pathname: '/**',
      },
      {
        protocol: "https",
        hostname: "i.pravatar.cc",
        pathname: '/**',
      },
      {
        protocol: "https",
        hostname: "placehold.co",
        pathname: '/**',
      },

      // ✅ STRAPI IMAGES (IMPORTANT)
      {
        protocol: 'https',
        hostname: 'cms.energdive.com',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'cms-staging.energdive.com',
        pathname: '/**',
      },
      // ✅ CDN IMAGES
      {
        protocol: 'https',
        hostname: 'cdn.energdive.com',
        pathname: '/**',
      },
      {
        protocol: 'http',
        hostname: 'cms.energdive.com',
        pathname: '/**',
      },
      {
        protocol: 'http',
        hostname: '206.189.132.187',
        port: '1337',
        pathname: '/uploads/**',
      },
      {
        protocol: 'http',
        hostname: 'localhost',
        port: '1337',
        pathname: '/uploads/**',
      },
      {
        protocol: "https",
        hostname: "img.youtube.com",
        pathname: '/**',
      },

    ],
    qualities: [75, 80, 100],
    unoptimized: false,
  },
};

export default nextConfig;
