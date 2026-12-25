// The example stands alone: Turbopack and file tracing start at this folder, not at a lockfile
// found in a folder above it.
export default {
  turbopack: { root: import.meta.dirname },
  outputFileTracingRoot: import.meta.dirname,
  poweredByHeader: false,
};
