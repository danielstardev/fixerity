/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // A second build directory can be chosen so a development server can run beside the built site.
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  // The shared domain package is TypeScript source (taxonomy, enums); Next compiles it.
  transpilePackages: ['@fixerity/domain'],
  eslint: { ignoreDuringBuilds: true },
  // Same-origin path to the API. When the site is built with NEXT_PUBLIC_API_URL=/backend the browser
  // talks to the API through the web server, so one public address (for example a tunnel) is enough
  // and no cross-origin setup is needed. Unused when NEXT_PUBLIC_API_URL is an absolute URL.
  async rewrites() {
    return [{ source: '/backend/:path*', destination: `${process.env.API_PROXY_TARGET ?? 'http://localhost:4000'}/:path*` }];
  },
  webpack: (config) => {
    // The workspace packages use ESM-style ".js" specifiers that point at ".ts" files.
    config.resolve.extensionAlias = { ...(config.resolve.extensionAlias ?? {}), '.js': ['.ts', '.tsx', '.js'] };
    return config;
  },
};

export default nextConfig;
