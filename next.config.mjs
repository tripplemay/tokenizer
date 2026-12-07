import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: process.env.NEXT_OUTPUT ?? undefined,
  async headers() {
    return [
      {
        // Disable upstream proxy buffering on HTML / RSC streaming responses
        // so Suspense boundaries flush progressively without waiting for the
        // slowest query. Static assets and images keep normal buffering.
        source: "/((?!_next/static|_next/image|favicon\\.ico|icon\\.svg|img/).*)",
        headers: [
          {
            key: "X-Accel-Buffering",
            value: "no"
          }
        ]
      }
    ];
  }
};

export default withNextIntl(nextConfig);
