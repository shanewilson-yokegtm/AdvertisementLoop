/** @type {import('next').NextConfig} */
export default {
  poweredByHeader: false,
  serverExternalPackages: ['@ffprobe-installer/ffprobe'],
  outputFileTracingIncludes: {
    '/api/**': ['node_modules/@ffprobe-installer/ffprobe/**', 'node_modules/@ffprobe-installer/linux-x64/**'],
  },
};
